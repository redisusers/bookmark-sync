/**
 * Shared helpers for the protocol and session tests: small trees, a fake
 * Upstash wired to the real REST client, and an in-memory session client
 * that behaves like the web app (gid-native working copy).
 */
import { createFakeUpstash } from './fakes/upstash.js';
import { createRedisClient } from '../src/core/redis-rest.js';
import { emptyTree, encodeEnvelope, buildMeta, serializeMeta, serializeEnvelope } from '../src/core/codec.js';
import { runSession } from '../src/core/session.js';

export const P = 'bookmarks:';
export const EPOCH = '00000000-0000-4000-8000-000000000001';

/**
 * A 16-character gid from a short label.
 * @param {string} label
 * @returns {string}
 */
export const gid = (label) => label.padEnd(16, '_').slice(0, 16);

/**
 * @param {string} g
 * @param {string} n
 * @param {string} [u]
 * @returns {import('../src/core/codec.js').BookmarkNode}
 */
export const bm = (g, n, u = `https://example.com/${g}`) => ({ g: gid(g), t: /** @type {'b'} */ ('b'), n, u });

/**
 * @param {string} g
 * @param {string} n
 * @param {import('../src/core/codec.js').TreeNode[]} [c]
 * @returns {import('../src/core/codec.js').FolderNode}
 */
export const folder = (g, n, c = []) => ({ g: gid(g), t: /** @type {'f'} */ ('f'), n, c });

/**
 * @param {string} g
 * @returns {import('../src/core/codec.js').SeparatorNode}
 */
export const sep = (g) => ({ g: gid(g), t: /** @type {'s'} */ ('s'), n: /** @type {''} */ ('') });

/**
 * @param {Partial<Record<'toolbar' | 'menu' | 'other' | 'mobile', import('../src/core/codec.js').TreeNode[]>>} roots
 * @returns {import('../src/core/codec.js').Tree}
 */
export function tree(roots = {}) {
  const t = emptyTree();
  Object.assign(t.roots, structuredClone(roots));
  return t;
}

/**
 * A fake Upstash and a REST client for it.
 * @param {Parameters<typeof createFakeUpstash>[0]} [options]
 * @param {string} [token]
 * @returns {{fake: ReturnType<typeof createFakeUpstash>, redis: import('../src/core/redis-rest.js').RedisClient}}
 */
export function setup(options, token = 'test-token') {
  const fake = createFakeUpstash(options);
  const redis = createRedisClient({ endpoint: fake.baseUrl, token, fetch: fake.fetch });
  return { fake, redis };
}

/**
 * Protocol context.
 * @param {import('../src/core/redis-rest.js').RedisClient} redis
 * @param {Partial<import('../src/core/protocol.js').ProfileContext>} [over]
 * @returns {import('../src/core/protocol.js').ProfileContext}
 */
export function context(redis, over = {}) {
  return { redis, prefix: P, deviceId: gid('devA'), commitMode: 'multi-exec', ...over };
}

/**
 * Plain-text epoch state for {@link EPOCH}.
 * @param {string} [epoch]
 * @returns {import('../src/core/protocol.js').EpochState}
 */
export function plainEpoch(epoch = EPOCH) {
  return { meta: buildMeta({ epoch, enc: 'none' }), key: null, seenEncrypted: false };
}

/**
 * Writes plain meta with {@link EPOCH} straight into the fake.
 * @param {ReturnType<typeof createFakeUpstash>} fake
 * @param {string} [epoch]
 */
export function seedMeta(fake, epoch = EPOCH) {
  fake.admin(['SET', `${P}meta`, serializeMeta(buildMeta({ epoch, enc: 'none' }))]);
}

/**
 * A plain envelope.
 * @param {import('../src/core/codec.js').Tree} t
 * @param {number} v
 * @param {string} parentHash
 * @param {{epoch?: string, dev?: string, ts?: number, newEpoch?: boolean, confirmed?: string[]}} [opts]
 * @returns {Promise<import('../src/core/codec.js').Envelope>}
 */
export function envelope(t, v, parentHash, opts = {}) {
  return encodeEnvelope({
    tree: t, v, parentHash, epoch: opts.epoch ?? EPOCH, dev: opts.dev ?? gid('other'), ts: opts.ts ?? 1000 + v, enc: 'none',
    newEpoch: opts.newEpoch ? { enc: 'none' } : undefined, confirmed: opts.confirmed,
  });
}

/**
 * Stores an envelope at `snap:<v>` and, unless `head` is false, raises the head to `v`.
 * @param {ReturnType<typeof createFakeUpstash>} fake
 * @param {import('../src/core/codec.js').Envelope} env
 * @param {{head?: boolean}} [opts]
 */
export function store(fake, env, opts = {}) {
  fake.admin(['SET', `${P}snap:${env.v}`, serializeEnvelope(env)]);
  if (opts.head !== false) fake.admin(['ZADD', `${P}head`, 'GT', env.v, 'h']);
}

const DEFAULTS = {
  deviceId: null, meta: null, lastV: 0, base: null, pendingCommit: null, needsConfirm: null,
  approved: null, dirty: false, pendingRekeyPolls: 0,
};

// eslint-disable-next-line jsdoc/require-returns -- the return type is inferred from the object literal
/**
 * In-memory session client: a gid-native working copy, like the web app.
 * @param {import('../src/core/redis-rest.js').RedisClient} redis
 * @param {{name?: string, initial?: import('../src/core/codec.js').Tree, project?: (t: import('../src/core/codec.js').Tree) => import('../src/core/codec.js').Tree,
 *   commitMode?: 'multi-exec' | 'pipeline', keys?: Map<string, CryptoKey>, prefix?: string}} [opts]
 */
export function device(redis, opts = {}) {
  /** @type {Record<string, unknown> & import('../src/core/session.js').SessionState} */
  const state = { ...DEFAULTS };
  let working = structuredClone(opts.initial ?? emptyTree());
  const keys = opts.keys ?? new Map();
  /** @type {import('../src/core/merge3.js').Conflict[]} */
  const conflicts = [];
  let failApply = false;
  /** @type {import('../src/core/session.js').SessionClient} */
  const client = {
    store: {
      get: async (f) => structuredClone(state[f]),
      set: async (f, v) => {
        state[f] = structuredClone(v);
      },
      setBase: async (base, lastV) => {
        state.base = structuredClone(base);
        state.lastV = lastV;
      },
    },
    redis,
    prefix: opts.prefix ?? P,
    device: { name: opts.name ?? 'dev', kind: 'web' },
    commitMode: opts.commitMode,
    withLock: (fn) => fn(),
    readLocal: async () => structuredClone(working),
    apply: async (merged) => {
      if (failApply) throw new Error('apply failed');
      // A device that cannot hold some nodes keeps only its projection.
      working = structuredClone(opts.project ? opts.project(merged) : merged);
      return { clean: true };
    },
    project: opts.project,
    loadKey: async (epoch) => keys.get(epoch) ?? null,
    saveKey: async (epoch, key) => {
      keys.set(epoch, key);
    },
    onConflicts: async (c) => {
      conflicts.push(...c);
    },
  };
  return {
    client,
    state,
    keys,
    conflicts,
    get working() {
      return working;
    },
    /** @param {(roots: import('../src/core/codec.js').Roots) => void} fn */
    edit(fn) {
      fn(working.roots);
      state.dirty = true;
    },
    /** @param {boolean} on */
    failApply(on) {
      failApply = on;
    },
    /**
     * @param {import('../src/core/session.js').RunOptions} [runOpts]
     * @returns {Promise<import('../src/core/session.js').RunResult>}
     */
    run: (runOpts) => runSession(client, runOpts),
  };
}
