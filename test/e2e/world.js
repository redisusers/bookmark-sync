/*
 * End-to-end harness: several devices (real engine, real core, fake
 * browsers and storage) on one fake Upstash whose only user holds exactly the
 * ACL allowlist and `~<P>*`. The fake is pre-filled with other services' keys,
 * including a second profile under `bookmarks:work:`.
 *
 * `checkIsolation()` asserts the invariants every scenario must keep: no
 * NOPERM, only allowlisted commands, no KEYS/SCAN/FLUSH*, every key in one of
 * the four declared shapes under the profile prefix, no version below 1, and
 * the foreign keys untouched.
 */
import { expect } from 'vitest';
import { createEngine } from '../../src/ext/engine.js';
import { DEFAULT_SETTINGS, createExtStore, loadSettings, saveSettings } from '../../src/ext/store.js';
import { ALLOWED_COMMANDS } from '../../src/core/protocol.js';
import { createRedisClient } from '../../src/core/redis-rest.js';
import { createFakeBookmarks } from '../fakes/bookmarks.js';
import { createFakeUpstash } from '../fakes/upstash.js';
import { createFakeStorage } from '../helpers/storage.js';
import { device as webDevice } from '../sync-helpers.js';

/** @import { BrowserNode } from '../../src/ext/roots.js' */

export const P = 'bookmarks:';
export const TOKEN = 'test-token';

/* Keys of other services and of a second profile; none may be touched. */
export const FOREIGN = Object.freeze({
  strings: { 'session:abc': 'other service', 'bookmarksx:meta': 'near miss', 'bookmarks:work:meta': '{"schema":1}', 'bookmarks:work:snap:3': 'opaque' },
  zsets: { 'bookmarks:work:head': 3, 'leaderboard': 10 },
  hashes: { 'bookmarks:work:devices': ['w1', '{"name":"work"}'], 'user:1': ['name', 'someone'] },
});

/*
 * Root folder ids of the synced roots in each fake browser.
 * @param {'chrome' | 'firefox'} mode
 * @returns {string[]}
 */
export function syncedRootIds(mode) {
  return mode === 'chrome' ? ['1', '2', '3'] : ['menu________', 'toolbar_____', 'unfiled_____', 'mobile______'];
}

/* A non-re-entrant per-device mutex like a Web Lock. */
function createLock() {
  let tail = Promise.resolve();
  return (/** @type {string} */ _name, /** @type {() => Promise<unknown>} */ fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}

/*
 * Creates the shared world.
 * @param {{commands?: string[], prefix?: string, endpoints?: {pipeline?: boolean, multiExec?: boolean}}} [opts]
 */
export function createWorld(opts = {}) {
  const prefix = opts.prefix ?? P;
  const upstash = createFakeUpstash({
    users: [{ token: TOKEN, name: 'bookmark-sync', commands: [...(opts.commands ?? ALLOWED_COMMANDS)], patterns: [`${prefix.replace(/[*?[\]\\]/g, '\\$&')}*`] }],
    endpoints: opts.endpoints,
  });
  for (const [k, v] of Object.entries(FOREIGN.strings)) upstash.admin(['SET', k, v]);
  for (const [k, v] of Object.entries(FOREIGN.zsets)) upstash.admin(['ZADD', k, v, 'm']);
  for (const [k, v] of Object.entries(FOREIGN.hashes)) upstash.admin(['HSET', k, ...v]);
  const foreignBefore = foreignDump(upstash);

  /* Prefixes the scenario is allowed to address (a prefix change adds one). */
  const prefixes = new Set([prefix]);

  /*
   * One extension device.
   * @param {'chrome' | 'firefox'} mode
   * @param {Partial<import('../../src/ext/store.js').Settings>} [settings]
   */
  async function extDevice(mode, settings = {}) {
    const browser = createFakeBookmarks({ mode });
    const storage = createFakeStorage();
    await saveSettings(storage, { ...DEFAULT_SETTINGS, endpoint: upstash.baseUrl, token: TOKEN, prefix, deviceName: mode, ...settings });
    const lock = createLock();
    const dev = {
      mode,
      browser,
      storage,
      engine: createEngine({ bookmarks: browser.api, storage, fetch: upstash.fetch, lock }),
      /* Replaces the engine, as a restarted worker does (in-memory state is lost). */
      restart(deps = {}) {
        dev.engine = createEngine({ bookmarks: browser.api, storage, fetch: upstash.fetch, lock: createLock(), ...deps });
      },
      async store() {
        const s = await loadSettings(storage);
        return createExtStore(storage, s.endpoint, s.prefix);
      },
      /* @param {import('../../src/ext/engine.js').Trigger} trigger @param {import('../../src/core/session.js').RunOptions} [o] */
      run: (trigger, o) => dev.engine.run(trigger, o),
    };
    return dev;
  }

  /* A core-only client, as the static web app uses `core/session.js`. */
  function webClient(name = 'web') {
    const redis = createRedisClient({ endpoint: upstash.baseUrl, token: TOKEN, fetch: upstash.fetch });
    return webDevice(redis, { name, prefix });
  }

  /* Asserts every isolation and ACL invariant over the whole log. */
  function checkIsolation() {
    const allowed = new Set(ALLOWED_COMMANDS.map((c) => c.toUpperCase()));
    const shapes = [...prefixes].map((p) => new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(meta|head|devices|snap:[1-9]\\d*)$`));
    for (const e of upstash.log) {
      expect(allowed.has(e.name), `command ${e.name} is outside the allowlist`).toBe(true);
      expect(/^(KEYS|SCAN|FLUSH)/.test(e.name), `forbidden command ${e.name}`).toBe(false);
      for (const key of e.keys) expect(shapes.some((re) => re.test(key)), `key ${key} (${e.name}) is outside the declared shapes`).toBe(true);
      const err = e.reply && 'error' in e.reply ? e.reply.error : '';
      expect(err.startsWith('NOPERM'), `${e.name} ${e.keys.join(' ')} got ${err}`).toBe(false);
    }
    expect(foreignDump(upstash)).toEqual(foreignBefore);
  }

  return { upstash, prefixes, extDevice, webClient, checkIsolation };
}

/*
 * The foreign keys' current values.
 * @param {ReturnType<typeof createFakeUpstash>} upstash
 * @returns {Record<string, unknown>}
 */
function foreignDump(upstash) {
  const dump = upstash.dump();
  const keys = [...Object.keys(FOREIGN.strings), ...Object.keys(FOREIGN.zsets), ...Object.keys(FOREIGN.hashes)];
  return Object.fromEntries(keys.map((k) => [k, dump[k]]));
}

/*
 * Every node under the synced roots of a fake browser, with its depth-first path.
 * @param {ReturnType<typeof createFakeBookmarks>} browser
 * @returns {BrowserNode[]}
 */
export function syncedNodes(browser) {
  const roots = new Set(syncedRootIds(browser.mode));
  const out = [];
  const stack = [...browser.snapshot().children.filter((c) => roots.has(c.id))];
  while (stack.length) {
    const n = /** @type {BrowserNode} */ (stack.pop());
    if (!roots.has(n.id)) out.push(n);
    stack.push(...(n.children ?? []));
  }
  return out;
}

/*
 * URLs of every bookmark in a canonical tree, with repeats.
 * @param {import('../../src/core/codec.js').Tree} tree
 * @returns {string[]}
 */
export function treeUrls(tree) {
  const out = [];
  const stack = Object.values(tree.roots).flat();
  while (stack.length) {
    const n = stack.pop();
    if (n.t === 'b') out.push(n.u);
    if (n.t === 'f') stack.push(...n.c);
  }
  return out;
}

/*
 * URLs in the synced roots of a fake browser, with repeats.
 * @param {ReturnType<typeof createFakeBookmarks>} browser
 * @returns {string[]}
 */
export function browserUrls(browser) {
  return syncedNodes(browser).filter((n) => n.url !== undefined).map((n) => n.url);
}

/*
 * Every key of the profile in the fake, sorted.
 * @param {ReturnType<typeof createFakeUpstash>} upstash
 * @param {string} [prefix]
 * @returns {string[]}
 */
export function profileKeys(upstash, prefix = P) {
  return Object.keys(upstash.dump()).filter((k) => k.startsWith(prefix) && !k.startsWith(`${prefix}work:`)).sort();
}

/* mulberry32: a small seeded PRNG. */
export function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
