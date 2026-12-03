/*
 * Live integration test against a real REST endpoint: Valkey or Redis behind
 * serverless-redis-http, or Upstash. Skipped unless BSYNC_LIVE_URL and
 * BSYNC_LIVE_TOKEN are set. The token must belong to an ACL user holding
 * exactly the allowlist on `~bookmarks:*` (docs/access-control.md).
 *
 * Every run uses its own nested prefix `bookmarks:live-<random>:` and deletes
 * the keys it wrote by name afterwards, since the ACL user cannot SCAN.
 *
 *   BSYNC_LIVE_URL=http://127.0.0.1:8079 BSYNC_LIVE_TOKEN=... npm run test:live
 */
import { afterAll, describe, expect, it } from 'vitest';
import { RedisRestError, createRedisClient } from '../../src/core/redis-rest.js';
import { headKey, metaKey, devicesKey, snapKey } from '../../src/core/keys.js';
import { K } from '../../src/core/protocol.js';
import { parseEnvelope, newGid } from '../../src/core/codec.js';
import { bm, folder, tree, device } from '../sync-helpers.js';

const URL_ = process.env.BSYNC_LIVE_URL ?? '';
const TOKEN = process.env.BSYNC_LIVE_TOKEN ?? '';
const live = URL_ !== '' && TOKEN !== '';

// Prefixes this run used, with the highest snapshot version written under each.
const used = new Map();

function prefix(label) {
  const p = `bookmarks:live-${newGid().toLowerCase()}-${label}:`;
  used.set(p, 0);
  return p;
}

// Raw POST, to pin the server's own status and body.
async function raw(path, commands) {
  const res = await fetch(`${URL_.replace(/\/+$/, '')}/${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

// The value of every reply, failing on an error reply.
const ok = (replies) => replies.map((r) => {
  if (!r.ok) throw new Error(`unexpected error reply: ${r.error.message}`);
  return r.value;
});

// A tree whose gzipped envelope is at least `bytes` long: random titles defeat compression.
function bigTree(bytes) {
  const rand = () => Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString('base64url');
  const per = 64 + 64;
  const count = Math.ceil(bytes / per) + 500;
  const folders = [];
  for (let f = 0; f * 1000 < count; f++) {
    const kids = [];
    for (let i = f * 1000; i < Math.min(count, (f + 1) * 1000); i++) {
      kids.push(bm(newGid(), rand(), `https://example.com/${rand()}`));
    }
    folders.push(folder(newGid(), `F${f}`, kids));
  }
  return tree({ other: folders });
}

describe.skipIf(!live)('live REST endpoint', () => {
  const redis = live ? createRedisClient({ endpoint: URL_, token: TOKEN }) : null;

  afterAll(async () => {
    if (!live) return;
    for (const [p, maxV] of used) {
      const keys = [metaKey(p), headKey(p), devicesKey(p), `${p}probe:s`, `${p}probe:z`, `${p}probe:h`, `${p}probe:t`];
      const head = ok(await redis.pipeline([['ZSCORE', headKey(p), 'h']]))[0];
      const top = Math.max(maxV, head === null ? 0 : Number(head));
      for (let v = 1; v <= top; v++) keys.push(snapKey(p, v));
      await redis.pipeline([['DEL', ...keys]]);
    }
  });

  describe('Upstash wire shapes', () => {
    it('serves /pipeline and /multi-exec with one {result} per command', async () => {
      const p = prefix('wire');
      expect(await raw('pipeline', [['PING'], ['EXISTS', `${p}probe:none`]]))
        .toEqual({ status: 200, body: [{ result: 'PONG' }, { result: 0 }] });
      expect(await raw('multi-exec', [['SET', `${p}probe:t`, 'a'], ['GET', `${p}probe:t`]]))
        .toEqual({ status: 200, body: [{ result: 'OK' }, { result: 'a' }] });
      expect(ok(await redis.multiExec([['DEL', `${p}probe:t`], ['EXISTS', `${p}probe:t`]]))).toEqual([1, 0]);
    });

    it('SET NX, ZADD GT CH and a string ZSCORE', async () => {
      const p = prefix('zset');
      const s = `${p}probe:s`;
      const z = `${p}probe:z`;
      expect(ok(await redis.pipeline([
        ['SET', s, 'x', 'NX'], ['SET', s, 'y', 'NX'], ['GET', s],
        ['ZSCORE', z, 'h'],
        ['ZADD', z, 'GT', 'CH', 5, 'h'], ['ZADD', z, 'GT', 'CH', 3, 'h'], ['ZADD', z, 'GT', 'CH', 5, 'h'],
        ['ZADD', z, 'GT', 'CH', 7, 'h'], ['ZSCORE', z, 'h'],
      ]))).toEqual(['OK', null, 'x', null, 1, 0, 0, 1, '7']);
    });

    it('HSET, HGETALL (flat array) and HDEL', async () => {
      const p = prefix('hash');
      const h = `${p}probe:h`;
      expect(ok(await redis.pipeline([
        ['HSET', h, 'a', '1', 'b', '2'], ['HGETALL', h], ['HDEL', h, 'a'], ['HGETALL', h], ['HGETALL', `${p}probe:none`],
      ]))).toEqual([2, ['a', '1', 'b', '2'], 1, ['b', '2'], []]);
    });

    it('a bad token is HTTP 401', async () => {
      const bad = createRedisClient({ endpoint: URL_, token: 'not-the-token' });
      await expect(bad.pipeline([['PING']])).rejects.toMatchObject({ kind: 'auth', status: 401 });
    });
  });

  describe('ACL allowlist', () => {
    it('/pipeline: a command outside the allowlist is a per-command NOPERM', async () => {
      const p = prefix('acl');
      const replies = await redis.pipeline([['PING'], ['KEYS', `${p}*`], ['SCAN', '0']]);
      expect(replies[0]).toEqual({ ok: true, value: 'PONG' });
      for (const r of replies.slice(1)) expect(r).toMatchObject({ ok: false, error: { kind: 'noperm' } });
      expect(replies[1].error.message).toMatch(/'keys' command/);
    });

    it('/pipeline: a key outside the prefix is a per-command NOPERM and is not written', async () => {
      const outside = `bsync-live-outside:${newGid()}`;
      const replies = await redis.pipeline([['SET', outside, '1'], ['GET', outside]]);
      for (const r of replies) expect(r).toMatchObject({ ok: false, error: { kind: 'noperm' } });
    });

    it('/multi-exec: a denied command or key discards the whole transaction', async () => {
      const p = prefix('acl-tx');
      const t = `${p}probe:t`;
      for (const denied of [['KEYS', `${p}*`], ['SET', `bsync-live-outside:${newGid()}`, '1']]) {
        const res = await raw('multi-exec', [['SET', t, '1'], denied]);
        expect(res.status).toBe(400);
        // The body names NOPERM on Upstash-style servers; SRH reports only EXECABORT.
        expect(res.body.error).toMatch(/^(NOPERM|EXECABORT)/);
        const err = await redis.multiExec([['SET', t, '1'], denied]).catch((e) => e);
        expect(err).toBeInstanceOf(RedisRestError);
        expect(err.kind).toBe('aborted');
        expect(['noperm', 'execabort']).toContain(err.replyKind);
      }
      // Nothing ran.
      expect(ok(await redis.pipeline([['EXISTS', t]]))).toEqual([0]);
    });

    it('a session on a prefix outside the pattern stops with noperm and writes nothing', async () => {
      const a = device(redis, { name: 'A', prefix: `bsync-live-outside-${newGid().toLowerCase()}:`, initial: tree({ other: [bm('a', 'A')] }) });
      const res = await a.run();
      expect(res).toMatchObject({ status: 'stopped', stop: 'noperm' });
      expect(a.state.lastV).toBe(0);
    });
  });

  describe('commit protocol, 2 devices', () => {
    it('first sync, join, a forced SET NX race, convergence, registry and pruning', async () => {
      const p = prefix('2dev');
      const a = device(redis, { name: 'A', prefix: p, initial: tree({ toolbar: [bm('a', 'A')], other: [folder('f', 'F', [bm('b', 'B')])] }) });
      expect(await a.run()).toMatchObject({ status: 'pushed', v: 1 });

      // B joins with its own bookmark: a merge-mode first sync commits v2.
      let armed = false;
      const racing = {
        pipeline: (c) => redis.pipeline(c),
        multiExec: async (c) => {
          if (armed) {
            // A commits v3 just before B's own commit of v3 reaches the server.
            armed = false;
            expect(await a.run()).toMatchObject({ status: 'pushed', v: 3 });
          }
          return redis.multiExec(c);
        },
      };
      const b = device(racing, { name: 'B', prefix: p, initial: tree({ mobile: [bm('m', 'M')] }) });
      expect(await b.run()).toMatchObject({ status: 'pushed', v: 2 });
      expect(await a.run()).toMatchObject({ status: 'pulled', v: 2 });
      b.edit((roots) => roots.toolbar.push(bm('b2', 'B2')));
      a.edit((roots) => roots.other.push(bm('a2', 'A2')));
      armed = true;
      // B's SET NX at v3 loses to A; B adopts v3, re-merges with the same base and wins v4.
      expect(await b.run()).toMatchObject({ status: 'pushed', v: 4 });
      expect(armed).toBe(false);
      expect(await a.run()).toMatchObject({ status: 'pulled', v: 4 });
      expect(a.working).toEqual(b.working);
      const names = (nodes) => nodes.map((n) => n.n).sort();
      expect(names(a.working.roots.toolbar)).toEqual(['A', 'B2']);
      expect(names(a.working.roots.other)).toEqual(['A2', 'F']);
      expect(names(a.working.roots.mobile)).toEqual(['M']);

      const [score, s3, s4] = ok(await redis.pipeline([['ZSCORE', headKey(p), 'h'], ['GET', snapKey(p, 3)], ['GET', snapKey(p, 4)]]));
      expect(score).toBe('4');
      expect(parseEnvelope(s4, 4).parentHash).toBe(parseEnvelope(s3, 3).hash);
      expect(parseEnvelope(s3, 3).dev).toBe(a.state.deviceId);
      expect(parseEnvelope(s4, 4).dev).toBe(b.state.deviceId);
      const [devices] = ok(await redis.pipeline([['HGETALL', devicesKey(p)]]));
      const entries = {};
      for (let i = 0; i < devices.length; i += 2) entries[devices[i]] = JSON.parse(devices[i + 1]);
      expect(entries[a.state.deviceId]).toMatchObject({ name: 'A', lastCommit: { v: 3 } });
      expect(entries[b.state.deviceId]).toMatchObject({ name: 'B', lastCommit: { v: 4 } });

      // Idle polls cost one command each.
      expect(await a.run()).toEqual({ status: 'idle', v: 4, commands: 1 });

      // Commits past K prune snap:<v-K>.
      for (let i = 0; i < K; i++) {
        a.edit((roots) => roots.menu.push(bm(`k${i}`, `K${i}`)));
        expect(await a.run()).toMatchObject({ status: 'pushed', v: 5 + i });
      }
      const last = 4 + K;
      const exists = ok(await redis.pipeline(Array.from({ length: last }, (_, i) => ['EXISTS', snapKey(p, i + 1)])));
      expect(exists).toEqual(Array.from({ length: last }, (_, i) => (i + 1 > last - K ? 1 : 0)));
      expect(await b.run()).toMatchObject({ status: 'pulled', v: last });
      expect(b.working).toEqual(a.working);
    });

    it('a pipeline-mode device and a multi-exec device converge', async () => {
      const p = prefix('mixed');
      const a = device(redis, { name: 'A', prefix: p, initial: tree({ other: [bm('a', 'A')] }) });
      const b = device(redis, { name: 'B', prefix: p, commitMode: 'pipeline', initial: tree({ mobile: [bm('m', 'M')] }) });
      expect(await a.run()).toMatchObject({ status: 'pushed', v: 1 });
      expect(await b.run()).toMatchObject({ status: 'pushed', v: 2 });
      expect(await a.run()).toMatchObject({ status: 'pulled', v: 2 });
      expect(a.working).toEqual(b.working);
    });
  });

  describe('1 MB snapshot', () => {
    it('commits and reads back a snapshot of at least 1 MB', { timeout: 120_000 }, async () => {
      const p = prefix('big');
      const t = bigTree(1_000_000);
      const a = device(redis, { name: 'A', prefix: p, initial: t });
      expect(await a.run()).toMatchObject({ status: 'pushed', v: 1 });
      const [json] = ok(await redis.pipeline([['GET', snapKey(p, 1)]]));
      expect(new TextEncoder().encode(json).length).toBeGreaterThanOrEqual(1_000_000);
      expect(parseEnvelope(json, 1).v).toBe(1);
      const b = device(redis, { name: 'B', prefix: p });
      expect(await b.run()).toMatchObject({ status: 'pulled', v: 1 });
      expect(b.working).toEqual(t);
    });
  });
});
