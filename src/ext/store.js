/**
 * Typed access to `storage.local`. Implements the core `SessionStore` for
 * one (endpoint, prefix) scope, plus the extension-only state and the
 * settings. Keys are namespaced by {@link scopeId}.
 * @module ext/store
 */

import { canonicalBytes, fromBase64, gunzip, gzip, toBase64, validateTree } from '../core/codec.js';
import { resetProfileState } from '../core/session.js';

/** @import { SessionStore, SessionState } from '../core/session.js' */
/** @import { Tree } from '../core/codec.js' */
/** @import { Conflict } from '../core/merge3.js' */
/** @import { CommitMode } from '../core/protocol.js' */
/** @import { PinnedRoots, RootSetPreference } from './roots.js' */
/** @import { ApplyIntent } from './apply.js' */
/** @import { IdMap } from './local-tree.js' */

/**
 * The `storage.local` area (promise-based `get`/`set`/`remove`).
 * @typedef {object} StorageArea
 * @property {(keys?: string | string[] | null) => Promise<Record<string, unknown>>} get
 * @property {(items: Record<string, unknown>) => Promise<void>} set
 * @property {(keys: string | string[]) => Promise<void>} remove
 */

/**
 * User settings, not scoped.
 * @typedef {object} Settings
 * @property {string} endpoint REST URL; empty until configured.
 * @property {string} token REST token; empty until configured.
 * @property {string} prefix Defaults to `bookmarks:`.
 * @property {number} pollMinutes 1 to 15, default 5.
 * @property {string} deviceName
 * @property {RootSetPreference | null} rootSet Chrome 134+ override; null for the default.
 * @property {CommitMode} commitMode Default `multi-exec`.
 */

/**
 * `pendingApply`, persisted before an apply.
 * @typedef {object} PendingApply
 * @property {number} v
 * @property {string} hash
 */

/**
 * Backoff after rate limits, quota, OOM or network errors.
 * @typedef {object} Backoff
 * @property {number} failures Consecutive failures.
 * @property {number} until Epoch ms before which polls are skipped.
 */

/**
 * Extension-only scoped state.
 * @typedef {object} ExtState
 * @property {IdMap} idMap
 * @property {string[]} unrepresentable
 * @property {PinnedRoots | null} pinned
 * @property {PendingApply | null} pendingApply
 * @property {ApplyIntent | null} applyIntent
 * @property {Backoff | null} backoff
 * @property {Conflict[]} conflictLog
 * @property {number} lastSnapshotBytes Compressed size of the last snapshot, for the debounce.
 * @property {'replace-local' | 'replace-remote' | null} replaceMode A replace the user chose, kept until a run completes.
 * @property {number[] | null} staleVersions Old-epoch versions left after a won epoch change,
 *   deleted from the server once the user confirms.
 */

/**
 * Scoped store: the core `SessionStore` plus the extension-only fields.
 * @typedef {SessionStore & {
 *   getExt: <F extends keyof ExtState>(field: F) => Promise<ExtState[F]>,
 *   setExt: <F extends keyof ExtState>(field: F, value: ExtState[F]) => Promise<void>,
 *   clear: () => Promise<void>,
 * }} ExtStore
 */

/** Default settings. */
export const DEFAULT_SETTINGS = Object.freeze({
  endpoint: '',
  token: '',
  prefix: 'bookmarks:',
  pollMinutes: 5,
  deviceName: '',
  rootSet: null,
  commitMode: 'multi-exec',
});

const SETTINGS_KEY = 'settings';

/** Session fields and their unset values. */
const SESSION_DEFAULTS = Object.freeze({
  deviceId: null,
  meta: null,
  lastV: 0,
  base: null,
  pendingCommit: null,
  needsConfirm: null,
  approved: null,
  dirty: false,
  pendingRekeyPolls: 0,
});

/** Extension fields and their unset values (`idMap` is built fresh on read). */
const EXT_DEFAULTS = Object.freeze({
  idMap: null,
  unrepresentable: [],
  pinned: null,
  pendingApply: null,
  applyIntent: null,
  backoff: null,
  conflictLog: [],
  lastSnapshotBytes: 0,
  replaceMode: null,
  staleVersions: null,
});

/**
 * Endpoint in the one form used for scoping: trimmed, without trailing slashes.
 * @param {string} endpoint
 * @returns {string}
 */
function normalizeEndpoint(endpoint) {
  return endpoint.trim().replace(/\/+$/, '');
}

/**
 * Stable id of an (endpoint, prefix) scope, used to namespace storage keys
 * and the IndexedDB key store. Both parts are percent-encoded, so the `|`
 * delimiter cannot occur inside them and distinct pairs never collide.
 * @param {string} endpoint
 * @param {string} prefix
 * @returns {string}
 */
export function scopeId(endpoint, prefix) {
  return `${encodeURIComponent(normalizeEndpoint(endpoint))}|${encodeURIComponent(prefix)}`;
}

/**
 * Loads settings, filling defaults.
 * @param {StorageArea} storage
 * @returns {Promise<Settings>}
 */
export async function loadSettings(storage) {
  const stored = (await storage.get(SETTINGS_KEY))[SETTINGS_KEY];
  return /** @type {Settings} */ ({ ...DEFAULT_SETTINGS, ...(stored && typeof stored === 'object' ? stored : {}) });
}

/**
 * Saves settings. When the endpoint or prefix changes, clears the old scope's
 * sync state (via `core/session.resetProfileState`) before returning.
 * @param {StorageArea} storage
 * @param {Settings} settings
 * @returns {Promise<void>}
 */
export async function saveSettings(storage, settings) {
  const old = await loadSettings(storage);
  const next = { ...DEFAULT_SETTINGS, ...settings, endpoint: normalizeEndpoint(settings.endpoint ?? '') };
  if (old.endpoint && scopeId(old.endpoint, old.prefix) !== scopeId(next.endpoint, next.prefix)) {
    await resetScope(createExtStore(storage, old.endpoint, old.prefix));
  }
  await storage.set({ [SETTINGS_KEY]: next });
}

/**
 * Clears a scope's sync state: the core fields plus the pending apply, its intent and a pending replace.
 * Gids (`idMap`), `deviceId` and the pinned roots are kept.
 * @param {ExtStore} store
 * @returns {Promise<void>}
 */
async function resetScope(store) {
  await resetProfileState(store);
  await store.setExt('pendingApply', null);
  await store.setExt('applyIntent', null);
  await store.setExt('replaceMode', null);
  await store.setExt('staleVersions', null);
}

/**
 * Creates the scoped store. `base` is kept gzipped canonical bytes (base64)
 * in storage and returned as a tree.
 * @param {StorageArea} storage
 * @param {string} endpoint
 * @param {string} prefix
 * @returns {ExtStore}
 */
export function createExtStore(storage, endpoint, prefix) {
  const scope = scopeId(endpoint, prefix);
  /**
   * @param {string} field
   * @returns {string}
   */
  const key = (field) => `scope:${scope}:${field}`;

  /**
   * @param {string} field
   * @param {unknown} fallback
   * @returns {Promise<unknown>}
   */
  async function read(field, fallback) {
    const k = key(field);
    const value = (await storage.get(k))[k];
    return value === undefined ? structuredClone(fallback) : value;
  }

  /**
   * @param {string} field
   * @param {unknown} value
   * @returns {Promise<void>}
   */
  async function write(field, value) {
    if (value === null || value === undefined) await storage.remove(key(field));
    else await storage.set({ [key(field)]: value });
  }

  /**
   * @param {string} field
   * @param {unknown} value
   * @returns {void}
   */
  function checkSession(field, value) {
    if (!(field in SESSION_DEFAULTS)) throw new Error(`unknown session field: ${field}`);
    if (value === undefined) throw new Error(`undefined value for ${field}`);
  }

  /**
   * Storage items for a `base` write: the gzipped tree and its size for the debounce.
   * @param {Tree} base
   * @returns {Promise<Record<string, unknown>>}
   */
  async function baseItems(base) {
    const gz = await gzip(canonicalBytes(base));
    return { [key('base')]: toBase64(gz), [key('lastSnapshotBytes')]: gz.length };
  }

  /** @type {ExtStore} */
  const store = {
    async get(field) {
      checkSession(field, null);
      if (field === 'base') {
        const stored = /** @type {string | null} */ (await read('base', null));
        if (stored === null) return null;
        const bytes = await gunzip(fromBase64(stored));
        return /** @type {never} */ (validateTree(JSON.parse(new TextDecoder().decode(bytes))));
      }
      return /** @type {never} */ (await read(field, SESSION_DEFAULTS[field]));
    },

    async set(field, value) {
      checkSession(field, value);
      if (field === 'base') {
        if (value === null) {
          await write('base', null);
          return;
        }
        await storage.set(await baseItems(/** @type {Tree} */ (value)));
        return;
      }
      await write(field, value);
    },

    async setBase(base, lastV) {
      checkSession('lastV', lastV);
      // One storage.set: base and lastV never disagree after a crash.
      await storage.set({ ...await baseItems(base), [key('lastV')]: lastV });
    },

    async getExt(field) {
      if (!(field in EXT_DEFAULTS)) throw new Error(`unknown ext field: ${field}`);
      if (field === 'idMap') {
        const pairs = /** @type {[string, string][] | null} */ (await read('idMap', null)) ?? [];
        return /** @type {never} */ ({
          byGid: new Map(pairs),
          byLocal: new Map(pairs.map(([gid, localId]) => [localId, gid])),
        });
      }
      return /** @type {never} */ (await read(field, EXT_DEFAULTS[field]));
    },

    async setExt(field, value) {
      if (!(field in EXT_DEFAULTS)) throw new Error(`unknown ext field: ${field}`);
      if (field === 'idMap') {
        const map = /** @type {IdMap} */ (value);
        await write('idMap', [...map.byGid]);
        return;
      }
      await write(field, value);
    },

    async clear() {
      await storage.remove([...Object.keys(SESSION_DEFAULTS), ...Object.keys(EXT_DEFAULTS)].map(key));
    },
  };
  return store;
}
