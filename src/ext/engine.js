/**
 * Thin adapter: wires `core/session.js` to the browser tree (`readLocal` with
 * matching, `apply` with `pendingApply`), the Web Lock and the first-sync
 * choices. Restart order: scope check, settle, resume apply, then run.
 * @module ext/engine
 */

import { canonicalJson, indexTree } from '../core/codec.js';
import { loadKey, saveKey } from '../core/crypto.js';
import { ProtocolStop } from '../core/protocol.js';
import { createRedisClient } from '../core/redis-rest.js';
import { approveRemovals, resetProfileState, runSession } from '../core/session.js';
import { planApply, runApply } from './apply.js';
import { assignGids, collectUnmapped, readLocalTree, toCanonical } from './local-tree.js';
import { buildPools, matchFirstSync, matchUnmapped } from './match.js';
import { checkPinned, detectBrowser, ensureMenuPlaceholder, pickRoots, project } from './roots.js';
import { createExtStore, loadSettings, saveSettings, scopeId } from './store.js';

/** @import { Tree } from '../core/codec.js' */
/** @import { RunResult, RunOptions, SessionClient, ReadLocalContext, ApplyInfo, ApplyReport } from '../core/session.js' */
/** @import { BookmarksApi, BrowserNode, BrowserKind, PinnedRoots } from './roots.js' */
/** @import { IdMap } from './local-tree.js' */
/** @import { StorageArea, Settings, ExtStore } from './store.js' */

/** Web Lock name held by every run. */
export const LOCK_NAME = 'bookmark-sync';

/** Unscoped key naming the (endpoint, prefix) the scoped state belongs to. */
const ACTIVE_SCOPE_KEY = 'activeScope';

/** Unscoped key holding the `getTree()` backup taken before a first sync. */
const BACKUP_KEY = 'backup';

/** Conflict-log entries kept for the options page. */
const CONFLICT_LOG_MAX = 200;

/**
 * What started a run.
 * @typedef {'poll' | 'debounce' | 'startup' | 'installed' | 'manual' | 'approve' | 'replace-local' | 'replace-remote' | 'epoch-change'} Trigger
 */

/**
 * @typedef {object} EngineDeps
 * @property {BookmarksApi} bookmarks
 * @property {StorageArea} storage
 * @property {typeof fetch} [fetch]
 * @property {<T>(name: string, fn: () => Promise<T>) => Promise<T>} [lock] Defaults to `navigator.locks.request`.
 * @property {() => number} [now]
 * @property {(origin: string) => Promise<boolean>} [hasAccess] True while the host permission
 *   for an origin pattern (`https://host/*`) is granted (`permissions.contains`). Checked
 *   after a network error, so a revoked permission stops with `no-access` instead of backing off.
 */

/**
 * @typedef {object} Engine
 * @property {(trigger: Trigger, opts?: RunOptions) => Promise<RunResult>} run
 * @property {(applying: boolean) => void} setApplying In-memory flag so apply events do not re-arm the debounce each call.
 * @property {() => boolean} isApplying
 */

/**
 * Local ids of every node in a `getTree()` result.
 * @param {BrowserNode} root
 * @returns {Set<string>}
 */
function liveIds(root) {
  /** @type {Set<string>} */
  const ids = new Set();
  const stack = [root];
  while (stack.length) {
    const node = /** @type {BrowserNode} */ (stack.pop());
    ids.add(node.id);
    stack.push(...(node.children ?? []));
  }
  return ids;
}

/**
 * A repeated first sync (after a stop) must not give a node that `R` lacks a
 * new gid each time, or an approval of its removal never matches. Keeps the
 * gid such a node already holds instead of the fresh one `matchFirstSync` gave it.
 * @param {Map<string, string>} assignments localId → gid, changed in place.
 * @param {IdMap} idMap
 * @param {Tree} remote
 * @returns {Map<string, string>}
 */
function keepOwnGids(assignments, idMap, remote) {
  const inRemote = indexTree(remote);
  const taken = new Set(assignments.values());
  for (const [localId, gid] of assignments) {
    const own = idMap.byLocal.get(localId);
    if (inRemote.has(gid) || own === undefined || own === gid || inRemote.has(own) || taken.has(own)) continue;
    if (idMap.byGid.get(own) !== localId) continue;
    taken.delete(gid);
    taken.add(own);
    assignments.set(localId, own);
  }
  return assignments;
}

/**
 * Records `localId` in `idMap` as the Chrome placeholder for gid `menu`,
 * dropping the entry of a previous placeholder.
 * @param {IdMap} idMap
 * @param {string} localId
 * @returns {void}
 */
function recordPlaceholder(idMap, localId) {
  const old = idMap.byGid.get('menu');
  if (old !== undefined && idMap.byLocal.get(old) === 'menu') idMap.byLocal.delete(old);
  const oldGid = idMap.byLocal.get(localId);
  if (oldGid !== undefined && idMap.byGid.get(oldGid) === localId) idMap.byGid.delete(oldGid);
  idMap.byGid.set('menu', localId);
  idMap.byLocal.set(localId, 'menu');
}

/**
 * Creates the engine.
 * @param {EngineDeps} deps
 * @returns {Engine}
 */
export function createEngine(deps) {
  const { bookmarks, storage } = deps;
  const now = deps.now ?? Date.now;
  const lock = deps.lock ?? ((name, fn) => navigator.locks.request(name, fn));
  let applying = false;

  /** @type {Engine} */
  const engine = {
    async run(trigger, opts = {}) {
      const settings = await loadSettings(storage);
      if (!settings.endpoint || !settings.token) {
        return { status: 'stopped', message: 'not configured: set the endpoint and token', commands: 0 };
      }
      return lock(LOCK_NAME, () => runLocked(settings, trigger, opts));
    },
    setApplying(value) {
      applying = value;
    },
    isApplying() {
      return applying;
    },
  };

  /**
   * One run under the lock.
   * @param {Settings} settings
   * @param {Trigger} trigger
   * @param {RunOptions} opts
   * @returns {Promise<RunResult>}
   */
  async function runLocked(settings, trigger, opts) {
    const scope = scopeId(settings.endpoint, settings.prefix);
    const store = createExtStore(storage, settings.endpoint, settings.prefix);

    // 1. Scope check: state left by another (endpoint, prefix) is cleared before any remote command.
    const active = /** @type {{endpoint: string, prefix: string} | undefined} */ ((await storage.get(ACTIVE_SCOPE_KEY))[ACTIVE_SCOPE_KEY]);
    if (!active || scopeId(active.endpoint, active.prefix) !== scope) {
      if (active) {
        const old = createExtStore(storage, active.endpoint, active.prefix);
        await resetProfileState(old);
        await old.setExt('pendingApply', null);
        await old.setExt('applyIntent', null);
        await old.setExt('replaceMode', null);
        await old.setExt('staleVersions', null);
      }
      await storage.set({ [ACTIVE_SCOPE_KEY]: { endpoint: settings.endpoint, prefix: settings.prefix } });
    }

    // 2. The session settles `pendingCommit` first. 3. Resume an interrupted apply:
    // the browser holds a partly applied tree, so the idle shortcut must not apply.
    if (await store.getExt('pendingApply')) await store.set('dirty', true);
    // A debounce exists only because of a bookmark event; the session may have
    // cleared `dirty` after that event, so set it again.
    if (trigger === 'debounce') await store.set('dirty', true);
    if (trigger === 'approve') await approveRemovals(store);

    // Replacing is a first sync with that choice. The choice is kept until a run
    // completes, so a stop (guard, backoff, aborted apply) never turns it into a merge.
    if (trigger === 'replace-local' || trigger === 'replace-remote') {
      await store.setExt('replaceMode', trigger);
      await store.set('base', null);
      await store.set('lastV', 0);
      await store.setExt('staleVersions', null);
    }
    const replaceMode = await store.getExt('replaceMode');
    /** @type {RunOptions} */
    const sessionOpts = replaceMode ? { ...opts, firstSync: replaceMode } : opts;
    // A replace overwrites one side, so it takes a fresh backup of this device first.
    const replacing = trigger === 'replace-local' || trigger === 'replace-remote';
    if (replacing || (await store.get('base')) === null) await saveBackup(scope, replacing);

    const [treeRoot] = await bookmarks.getTree();
    const kind = detectBrowser(treeRoot);
    const unrep = new Set(await store.getExt('unrepresentable'));
    const sync = createSync({ settings, scope, store, kind, unrep });

    /** @type {RunResult} */
    let result;
    try {
      result = await runSession(sync.client, sessionOpts);
    } catch (error) {
      // An aborted apply or a browser error: base did not advance; retry on the next trigger.
      if (error instanceof ProtocolStop) {
        result = { status: 'stopped', stop: error.reason, message: error.message, detail: error.detail, commands: 0 };
      } else {
        result = { status: 'stopped', message: error instanceof Error ? error.message : String(error), commands: 0 };
      }
    }
    // An idle run with a leftover `pendingApply` read the browser (dirty was forced
    // above) and found it equal to project(base): the interrupted apply is complete.
    if (sync.applied() || result.status === 'idle') {
      await store.setExt('pendingApply', null);
      await store.setExt('applyIntent', null);
    }
    if (replaceMode && result.status !== 'stopped') await store.setExt('replaceMode', null);
    // Old-epoch snapshots stay until the user confirms their deletion.
    if (result.staleVersions?.length) await store.setExt('staleVersions', result.staleVersions);
    if (result.stop === 'backoff' && result.detail?.kind === 'network' && deps.hasAccess) {
      const origin = `${new URL(settings.endpoint).origin}/*`;
      if (!await deps.hasAccess(origin)) {
        result = {
          status: 'stopped', stop: 'no-access', commands: result.commands,
          message: `the extension may not reach ${origin.slice(0, -2)}: allow it again with Save in the options`,
        };
      }
    }
    if (result.commitMode && result.commitMode !== settings.commitMode) {
      await saveSettings(storage, { ...(await loadSettings(storage)), commitMode: result.commitMode });
    }
    return result;
  }

  /**
   * Stores the full `getTree()` JSON once per scope, before its first sync,
   * and again before every replace (`force`).
   * @param {string} scope
   * @param {boolean} force
   * @returns {Promise<void>}
   */
  async function saveBackup(scope, force) {
    const existing = /** @type {{scope: string} | undefined} */ ((await storage.get(BACKUP_KEY))[BACKUP_KEY]);
    if (!force && existing?.scope === scope) return;
    await storage.set({ [BACKUP_KEY]: { scope, ts: now(), json: await backupTree(bookmarks) } });
  }

  /**
   * Builds the session client for one run.
   * @param {{settings: Settings, scope: string, store: ExtStore, kind: BrowserKind, unrep: Set<string>}} run
   * @returns {{client: SessionClient, applied: () => boolean}}
   */
  function createSync({ settings, scope, store, kind, unrep }) {
    /** @type {{L: Tree, pinned: PinnedRoots, idMap: IdMap} | null} */
    let cache = null;
    let applied = false;

    /**
     * @param {Tree} tree
     * @returns {Tree}
     */
    const projectTree = (tree) => project(tree, kind, unrep);

    /**
     * Reads the working copy: pins or checks the roots, matches unmapped nodes,
     * persists new gids, and caches `L` for the apply.
     * @param {ReadLocalContext} ctx
     * @returns {Promise<Tree>}
     */
    async function readLocal(ctx) {
      const [root] = await bookmarks.getTree();
      let pinned = await store.getExt('pinned');
      const idMap = await store.getExt('idMap');
      if (!pinned) {
        pinned = pickRoots(root, settings.rootSet);
        // A re-pick keeps the Chrome menu placeholder recorded in idMap, so it is
        // neither read as an ordinary folder nor created a second time.
        if (pinned.kind === 'chrome') pinned.menu = idMap.byGid.get('menu') ?? null;
        await store.setExt('pinned', pinned);
      } else {
        const check = checkPinned(root, pinned);
        if (!check.ok) {
          throw new ProtocolStop('roots-changed', 'a synced bookmark root changed: pick the roots again', { reason: check.reason });
        }
      }
      const local = await readLocalTree(bookmarks, pinned, idMap);
      /** @type {Map<string, string> | null} */
      let assignments = null;
      if (ctx.firstSync && ctx.remote) {
        assignments = keepOwnGids(matchFirstSync(local, ctx.remote), idMap, ctx.remote);
      } else if (collectUnmapped(local).length > 0) {
        const intent = await store.getExt('applyIntent');
        const pools = buildPools({ remote: ctx.remote, base: ctx.base, idMap, liveLocalIds: liveIds(root), intent });
        assignments = matchUnmapped(local, pools);
      }
      if (assignments && assignments.size > 0) {
        assignGids(local, idMap, assignments);
        await store.setExt('idMap', idMap);
      }
      // Nodes this browser holds but cannot sync stay out of L, as they stay out of base and R.
      const L = projectTree(toCanonical(local));
      cache = { L, pinned, idMap };
      return L;
    }

    /**
     * Applies `project(M)` to the browser; rejects on a transient failure.
     * @param {Tree} merged
     * @param {ApplyInfo} info
     * @returns {Promise<ApplyReport>}
     */
    async function apply(merged, info) {
      await store.setExt('pendingApply', { v: info.v, hash: info.hash });
      if (!cache) await readLocal({ base: null, remote: null, firstSync: false });
      const { L, pinned, idMap } = /** @type {NonNullable<typeof cache>} */ (cache);
      const target = projectTree(merged);
      engine.setApplying(true);
      let outcome;
      try {
        if (kind === 'chrome' && target.roots.menu.length > 0) {
          const id = await ensureMenuPlaceholder(bookmarks, pinned);
          if (id !== pinned.menu) {
            pinned.menu = id;
            await store.setExt('pinned', pinned);
          }
          if (idMap.byGid.get('menu') !== id) {
            recordPlaceholder(idMap, id);
            await store.setExt('idMap', idMap);
          }
        }
        outcome = await runApply(planApply(L, target), {
          api: bookmarks,
          kind,
          pinned,
          idMap,
          working: L,
          persist: {
            setIntent: (intent) => store.setExt('applyIntent', intent),
            addIdMapEntries: () => store.setExt('idMap', idMap),
            addUnrepresentable: async (gids) => {
              for (const gid of gids) unrep.add(gid);
              await store.setExt('unrepresentable', [...unrep]);
            },
          },
        });
      } finally {
        engine.setApplying(false);
      }
      if (outcome.status === 'aborted') throw outcome.error ?? new Error('apply aborted');

      // Clean when the re-read tree equals project(M); the unrepresentable set may have grown.
      const after = await readLocalTree(bookmarks, pinned, idMap);
      const clean = outcome.skipped === 0 && collectUnmapped(after).length === 0
        && canonicalJson(projectTree(toCanonical(after))) === canonicalJson(projectTree(merged));
      if (!clean) await store.set('dirty', true);
      applied = true;
      return { clean };
    }

    /** @type {SessionClient} */
    const client = {
      store,
      redis: createRedisClient({ endpoint: settings.endpoint, token: settings.token, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
      prefix: settings.prefix,
      device: { name: settings.deviceName || (kind === 'chrome' ? 'Chrome' : 'Firefox'), kind },
      commitMode: settings.commitMode,
      withLock: (fn) => fn(), // The engine already holds the Web Lock, which is not re-entrant.
      readLocal,
      apply,
      project: projectTree,
      loadKey: (epoch) => loadKey(`${scope}|${epoch}`),
      saveKey: (epoch, key) => saveKey(`${scope}|${epoch}`, key),
      onConflicts: async (conflicts) => {
        const log = await store.getExt('conflictLog');
        await store.setExt('conflictLog', [...log, ...conflicts].slice(-CONFLICT_LOG_MAX));
      },
      now,
    };
    return { client, applied: () => applied };
  }

  return engine;
}

/**
 * Builds the backup of the full `getTree()` JSON offered on first sync.
 * @param {BookmarksApi} bookmarks
 * @returns {Promise<string>}
 */
export async function backupTree(bookmarks) {
  return JSON.stringify(await bookmarks.getTree(), null, 2);
}
