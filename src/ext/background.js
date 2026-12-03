/**
 * Background entry (Chrome service worker, Firefox event page): alarms,
 * size-aware debounce, idle-locked poll skip, top-level listeners, and the
 * message API for the popup and options page.
 * @module ext/background
 */

import { deleteSnapshots, forgetDevice, listDevices, readHead } from '../core/protocol.js';
import { createRedisClient } from '../core/redis-rest.js';
import { createEngine } from './engine.js';
import { createExtStore, loadSettings, saveSettings, scopeId } from './store.js';

/** @import { RunResult, RunOptions } from '../core/session.js' */
/** @import { RemovalSummary } from '../core/guard.js' */
/** @import { Conflict } from '../core/merge3.js' */
/** @import { DeviceEntry } from '../core/codec.js' */
/** @import { ProfileContext } from '../core/protocol.js' */
/** @import { Settings } from './store.js' */
/** @import { Trigger } from './engine.js' */

export const ALARM_POLL = 'poll';
export const ALARM_DEBOUNCE = 'debounce';

/**
 * Messages from the UI (`runtime.sendMessage`).
 * @typedef {{type: 'status'}
 *   | {type: 'sync-now'}
 *   | {type: 'approve'}
 *   | {type: 'replace-local'}
 *   | {type: 'replace-remote'}
 *   | {type: 'settings-changed'}
 *   | {type: 'list-devices'}
 *   | {type: 'forget-device', deviceId: string}
 *   | {type: 'backup'}
 *   | {type: 'first-sync-backup'}
 *   | {type: 'pick-roots', rootSet: 'local' | 'account'}
 *   | {type: 'epoch-change', enc: 'none' | 'aes-gcm', passphrase?: string, reseed?: boolean, allowWeaken?: boolean}
 *   | {type: 'set-passphrase', passphrase: string}
 *   | {type: 'confirm-weaken'}
 *   | {type: 'delete-foreign-slot'}
 *   | {type: 'delete-stale'}} UiMessage
 */

/**
 * Reply to `set-passphrase`: the run's result, and whether the profile is encrypted,
 * so the page can say when a passphrase was not used.
 * @typedef {RunResult & {encrypted: boolean}} PassphraseReply
 */

/**
 * Reply to `status`.
 * @typedef {object} StatusReply
 * @property {boolean} configured
 * @property {RunResult | null} last Result of the last run.
 * @property {number} lastV
 * @property {RemovalSummary[] | null} needsConfirm
 * @property {Conflict[]} conflicts
 * @property {number | null} backoffUntil
 * @property {boolean} started True once this scope has joined its profile. Until then
 *   automatic triggers wait for an explicit first sync (Sync now, or Unlock to start encrypted).
 * @property {boolean | null} encrypted Whether the joined profile is encrypted; null before joining.
 * @property {number[] | null} staleVersions Old-epoch versions waiting for confirmed deletion.
 */

/** Sizes are binary: 1 KB = 1024 bytes. */
const KB = 1024;

/** Unscoped key with the last {@link RunResult} and the scope it ran under, for the popup after a worker restart. */
const LAST_RESULT_KEY = 'lastResult';

/** Unscoped key with the stop reason last notified, so a reason is notified once. */
const NOTIFIED_KEY = 'notifiedStop';

/** Unscoped key written by the engine with the backup taken before a first sync or a replace. */
const BACKUP_KEY = 'backup';

/** Seconds of inactivity `idle.queryState` uses; the poll checks only for `locked`. */
const IDLE_SECONDS = 60;

/** 1×1 transparent PNG: Chrome requires an `iconUrl` for a basic notification. */
const NOTIFICATION_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/**
 * Debounce delay by compressed snapshot size: 30 s under 250 KB, 2 min up to
 * 1 MB, 5 min above.
 * @param {number} compressedBytes
 * @returns {number} Minutes.
 */
export function debounceMinutes(compressedBytes) {
  if (compressedBytes < 250 * KB) return 0.5;
  if (compressedBytes <= 1024 * KB) return 2;
  return 5;
}

/**
 * Backoff delay: exponential in failures, capped at 16 × the poll interval.
 * The first failure waits one poll interval, then 2×, 4×, 8× and 16×.
 * @param {number} failures
 * @param {number} pollMinutes
 * @returns {number} Minutes.
 */
export function backoffMinutes(failures, pollMinutes) {
  if (failures <= 0) return 0;
  return pollMinutes * Math.min(2 ** (failures - 1), 16);
}

/**
 * Poll interval from the settings, clamped to 1–15 minutes.
 * @param {Settings} settings
 * @returns {number}
 */
function pollMinutesOf(settings) {
  const n = Number(settings.pollMinutes);
  return Number.isFinite(n) ? Math.min(15, Math.max(1, n)) : 5;
}

/**
 * Registers every listener synchronously at top level: alarms, runtime
 * startup/installed/message, bookmark events (and Chrome import events).
 * @param {typeof chrome} api
 * @returns {void}
 */
export function registerListeners(api) {
  const storage = api.storage.local;
  const bookmarks = /** @type {import('./roots.js').BookmarksApi & typeof chrome.bookmarks} */ (/** @type {unknown} */ (api.bookmarks));
  const engine = createEngine({
    bookmarks,
    storage: /** @type {import('./store.js').StorageArea} */ (/** @type {unknown} */ (storage)),
    fetch: (input, init) => fetch(input, init),
    ...(api.permissions?.contains ? { hasAccess: (origin) => api.permissions.contains({ origins: [origin] }) } : {}),
  });
  let importing = false;
  // A bookmark event arrived during an apply (ours or the user's); checked after the run.
  let eventDuringApply = false;

  /**
   * Logs a failed background task instead of leaving an unhandled rejection.
   * @param {Promise<unknown>} task
   * @returns {Promise<unknown>}
   */
  const guard = (task) => task.catch((error) => console.error('bookmark-sync:', error));

  /**
   * Settings and the scoped store, or null when not configured.
   * @returns {Promise<{settings: Settings, store: import('./store.js').ExtStore} | null>}
   */
  async function context() {
    const settings = await loadSettings(/** @type {never} */ (storage));
    if (!settings.endpoint || !settings.token) return null;
    return { settings, store: createExtStore(/** @type {never} */ (storage), settings.endpoint, settings.prefix) };
  }

  /**
   * The last result, only when it ran under the current scope: a result from
   * another endpoint or prefix must not drive actions on this one.
   * @returns {Promise<RunResult | null>}
   */
  async function lastResult() {
    const stored = /** @type {{scope: string, result: RunResult} | undefined} */ ((await storage.get(LAST_RESULT_KEY))[LAST_RESULT_KEY]);
    const settings = await loadSettings(/** @type {never} */ (storage));
    return stored && stored.scope === scopeId(settings.endpoint, settings.prefix) ? stored.result : null;
  }

  /**
   * True when an automatic trigger may run: the scope is configured and has
   * joined its profile. The first sync is always explicit, so the user can
   * choose encryption before anything is uploaded.
   * @returns {Promise<boolean>}
   */
  async function mayRunAutomatically() {
    const ctx = await context();
    return !!ctx && (await ctx.store.get('meta')) !== null;
  }

  /**
   * Creates or re-creates the poll alarm when its period changed.
   * @returns {Promise<void>}
   */
  async function ensurePollAlarm() {
    const settings = await loadSettings(/** @type {never} */ (storage));
    const minutes = pollMinutesOf(settings);
    const existing = await api.alarms.get(ALARM_POLL);
    if (!existing || existing.periodInMinutes !== minutes) {
      await api.alarms.create(ALARM_POLL, { periodInMinutes: minutes, delayInMinutes: minutes });
    }
  }

  /**
   * Arms (or re-arms) the one-shot debounce, sized by the last snapshot.
   * @param {import('./store.js').ExtStore} store
   * @returns {Promise<void>}
   */
  async function armDebounce(store) {
    const bytes = await store.getExt('lastSnapshotBytes');
    await api.alarms.create(ALARM_DEBOUNCE, { delayInMinutes: debounceMinutes(bytes) });
  }

  /**
   * True while a backoff holds.
   * @param {import('./store.js').ExtStore} store
   * @returns {Promise<boolean>}
   */
  async function inBackoff(store) {
    const backoff = await store.getExt('backoff');
    return !!backoff && backoff.until > Date.now();
  }

  /**
   * Runs the engine and records the result: backoff, badge, notification.
   * @param {Trigger} trigger
   * @param {RunOptions} [opts]
   * @returns {Promise<RunResult>}
   */
  async function runAndRecord(trigger, opts) {
    const before = await loadSettings(/** @type {never} */ (storage));
    const scope = scopeId(before.endpoint, before.prefix);
    /** @type {RunResult} */
    let result;
    try {
      result = await engine.run(trigger, opts);
    } catch (error) {
      result = { status: 'stopped', message: error instanceof Error ? error.message : String(error), commands: 0 };
    }
    const ctx = await context();
    // An edit made during the apply is not in base: sync it after the debounce.
    if (eventDuringApply) {
      eventDuringApply = false;
      if (ctx && (await ctx.store.get('dirty'))) await armDebounce(ctx.store);
    }
    if (ctx) {
      if (result.stop === 'backoff') {
        const failures = ((await ctx.store.getExt('backoff'))?.failures ?? 0) + 1;
        const until = Date.now() + backoffMinutes(failures, pollMinutesOf(ctx.settings)) * 60_000;
        await ctx.store.setExt('backoff', { failures, until });
      } else {
        await ctx.store.setExt('backoff', null);
      }
    }
    await storage.set({ [LAST_RESULT_KEY]: { scope, result } });
    await showResult(result);
    return result;
  }

  /**
   * Badge for every result; a notification once per new stop reason that needs the user.
   * @param {RunResult} result
   * @returns {Promise<void>}
   */
  async function showResult(result) {
    const waiting = result.stop === 'backoff' || (result.stop === 'pending-rekey' && result.detail?.waiting === true);
    let text = '';
    if (result.status === 'stopped') text = waiting ? '…' : result.stop === 'needs-confirm' ? '?' : '!';
    await api.action.setBadgeText({ text });
    if (text) await api.action.setBadgeBackgroundColor({ color: waiting ? '#777777' : '#d93025' });

    // Only a stop with a reason needs the user; others (an aborted apply) show the badge only.
    const reason = result.status === 'stopped' && !waiting ? result.stop ?? null : null;
    const notified = (await storage.get(NOTIFIED_KEY))[NOTIFIED_KEY] ?? null;
    if (reason === notified) return;
    await storage.set({ [NOTIFIED_KEY]: reason });
    if (reason) {
      await api.notifications.create('bookmark-sync', {
        type: 'basic',
        iconUrl: NOTIFICATION_ICON,
        title: 'Bookmark sync needs attention',
        message: result.message ?? reason,
      });
    }
  }

  /**
   * Protocol context for the device-registry and slot messages.
   * @returns {Promise<ProfileContext>}
   */
  async function profileContext() {
    const ctx = await context();
    if (!ctx) throw new Error('not configured: set the endpoint and token');
    const { settings, store } = ctx;
    return {
      redis: createRedisClient({ endpoint: settings.endpoint, token: settings.token }),
      prefix: settings.prefix,
      deviceId: (await store.get('deviceId')) ?? '',
      commitMode: settings.commitMode,
    };
  }

  /**
   * Answers one UI message.
   * @param {UiMessage} msg
   * @returns {Promise<unknown>}
   */
  async function handleMessage(msg) {
    switch (msg?.type) {
      case 'status': {
        const ctx = await context();
        const last = await lastResult();
        if (!ctx) {
          return {
            configured: false, last, lastV: 0, needsConfirm: null, conflicts: [], backoffUntil: null,
            started: false, encrypted: null, staleVersions: null,
          };
        }
        const { store } = ctx;
        const meta = await store.get('meta');
        /** @type {StatusReply} */
        const reply = {
          configured: true,
          last,
          lastV: await store.get('lastV'),
          needsConfirm: (await store.get('needsConfirm'))?.summary ?? null,
          conflicts: await store.getExt('conflictLog'),
          backoffUntil: (await store.getExt('backoff'))?.until ?? null,
          started: meta !== null,
          encrypted: meta ? meta.enc === 'aes-gcm' : null,
          staleVersions: await store.getExt('staleVersions'),
        };
        return reply;
      }
      case 'sync-now':
        return runAndRecord('manual');
      case 'approve':
      case 'replace-local':
      case 'replace-remote':
        return runAndRecord(msg.type);
      case 'settings-changed': {
        await ensurePollAlarm();
        // A result, badge or notice from another endpoint or prefix no longer applies.
        if ((await storage.get(LAST_RESULT_KEY))[LAST_RESULT_KEY] && !(await lastResult())) {
          await storage.remove([LAST_RESULT_KEY, NOTIFIED_KEY]);
          await api.action.setBadgeText({ text: '' });
        }
        return { ok: true };
      }
      case 'list-devices': {
        const ctx = await profileContext();
        /** @type {Map<string, DeviceEntry>} */
        const devices = await listDevices(ctx);
        // A plain object: a Map does not survive runtime.sendMessage.
        return { self: ctx.deviceId || null, devices: Object.fromEntries(devices) };
      }
      case 'forget-device':
        await forgetDevice(await profileContext(), msg.deviceId);
        return { ok: true };
      case 'backup':
        // Always the bookmarks as they are now.
        return { json: JSON.stringify(await bookmarks.getTree(), null, 2) };
      case 'first-sync-backup': {
        const stored = /** @type {{json: string, ts: number} | undefined} */ ((await storage.get(BACKUP_KEY))[BACKUP_KEY]);
        if (!stored) return { error: 'No backup was taken yet: one is taken before the first sync and before every replace.' };
        return { json: stored.json, ts: stored.ts };
      }
      case 'pick-roots': {
        const ctx = await context();
        const settings = await loadSettings(/** @type {never} */ (storage));
        await saveSettings(/** @type {never} */ (storage), { ...settings, rootSet: msg.rootSet });
        if (ctx) await ctx.store.setExt('pinned', null);
        // Before the first sync, changing the set only saves it: the first sync stays explicit.
        if (!(await mayRunAutomatically())) return { ok: true };
        return runAndRecord('manual');
      }
      case 'epoch-change':
        return runAndRecord('epoch-change', {
          epochChange: {
            enc: msg.enc,
            ...(msg.passphrase ? { passphrase: msg.passphrase } : {}),
            ...(msg.reseed ? { reseed: true } : {}),
            ...(msg.allowWeaken ? { allowWeaken: true } : {}),
          },
        });
      case 'set-passphrase': {
        // On a new profile the passphrase creates it encrypted; on an existing one it unlocks it.
        const result = await runAndRecord('manual', { passphrase: msg.passphrase, enc: 'aes-gcm' });
        const ctx = await context();
        const meta = ctx ? await ctx.store.get('meta') : null;
        /** @type {PassphraseReply} */
        const reply = { ...result, encrypted: meta?.enc === 'aes-gcm' };
        return reply;
      }
      case 'confirm-weaken': {
        // The user accepts another device's epoch change that weakened or removed encryption.
        if ((await lastResult())?.stop !== 'epoch-confirm') return { error: 'no encryption change waits for confirmation' };
        return runAndRecord('manual', { confirmWeaken: true });
      }
      case 'delete-foreign-slot': {
        const last = await lastResult();
        const v = last?.stop === 'foreign-slot' ? last.detail?.v : undefined;
        if (typeof v !== 'number') return { error: 'no foreign snapshot to delete' };
        await deleteSnapshots(await profileContext(), [v]);
        return runAndRecord('manual');
      }
      case 'delete-stale': {
        const ctx = await context();
        const versions = ctx ? await ctx.store.getExt('staleVersions') : null;
        if (!ctx || !versions?.length) return { error: 'no old snapshots to delete' };
        // Only versions below the one this device holds, on a server still at or past it:
        // after a flush or a new profile the same numbers may name live snapshots.
        const lastV = await ctx.store.get('lastV');
        const pctx = await profileContext();
        const head = await readHead(pctx);
        if (lastV === 0 || head === null || head < lastV || versions.some((v) => v >= lastV)) {
          await ctx.store.setExt('staleVersions', null);
          return { error: 'the server changed since the encryption change, so the old snapshots were not deleted' };
        }
        await deleteSnapshots(pctx, versions);
        await ctx.store.setExt('staleVersions', null);
        return { ok: true, deleted: versions.length };
      }
      default:
        return { error: 'unknown message' };
    }
  }

  /**
   * A bookmark event: mark dirty and re-arm the debounce, except during an
   * import, or during an apply, which checks the result itself; an event
   * during an apply arms the debounce once after the run if `dirty` stays set.
   * @returns {Promise<void>}
   */
  async function onBookmarkEvent() {
    if (importing) return;
    if (engine.isApplying()) {
      eventDuringApply = true;
      return;
    }
    const ctx = await context();
    if (!ctx) return;
    await ctx.store.set('dirty', true);
    await armDebounce(ctx.store);
  }

  /**
   * @param {string} name
   * @returns {Promise<void>}
   */
  async function onAlarm(name) {
    if (name !== ALARM_POLL && name !== ALARM_DEBOUNCE) return;
    const ctx = await context();
    if (!ctx || !(await mayRunAutomatically()) || (await inBackoff(ctx.store))) return;
    if (name === ALARM_POLL) {
      // Skip polls while the screen is locked; a pending debounce still fires.
      if ((await api.idle.queryState(IDLE_SECONDS)) === 'locked') return;
      await runAndRecord('poll');
    } else {
      await runAndRecord('debounce');
    }
  }

  /**
   * @param {'startup' | 'installed'} trigger
   * @returns {Promise<void>}
   */
  async function start(trigger) {
    await ensurePollAlarm();
    if (await mayRunAutomatically()) await runAndRecord(trigger);
  }

  // Every background start (also a re-enabled add-on, which fires neither
  // onStartup nor onInstalled) checks that the poll alarm exists.
  guard(ensurePollAlarm());
  // Listeners return their task (browsers ignore it) so tests can await it.
  api.alarms.onAlarm.addListener((alarm) => guard(onAlarm(alarm.name)));
  api.runtime.onStartup.addListener(() => guard(start('startup')));
  api.runtime.onInstalled.addListener(() => guard(start('installed')));
  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    handleMessage(/** @type {UiMessage} */ (msg)).then(sendResponse, (error) => {
      sendResponse({ error: error instanceof Error ? error.message : String(error) });
    });
    return true; // the reply is sent asynchronously
  });
  for (const event of [bookmarks.onCreated, bookmarks.onRemoved, bookmarks.onChanged, bookmarks.onMoved, bookmarks.onChildrenReordered]) {
    event?.addListener(() => guard(onBookmarkEvent()));
  }
  // Chrome only: hold the debounce during an import, then sync once.
  bookmarks.onImportBegan?.addListener(() => {
    importing = true;
    return guard(api.alarms.clear(ALARM_DEBOUNCE));
  });
  bookmarks.onImportEnded?.addListener(() => {
    importing = false;
    return guard(onBookmarkEvent());
  });
}

// Listeners must be registered at top level so an event wakes the worker.
// Guarded so the module can be imported outside an extension (tests).
const api = globalThis.browser ?? globalThis.chrome;
if (api?.runtime?.id) registerListeners(api);
