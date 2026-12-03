import { describe, expect, it } from 'vitest';
import { BOOKMARK_SYNC_COMMANDS, commandKeys, createFakeUpstash, globToRegExp } from './upstash.js';

const TOKEN = 'test-token';

/**
 * Sends one request to the fake.
 * @param {ReturnType<typeof createFakeUpstash>} fake
 * @param {'pipeline' | 'multi-exec'} endpoint
 * @param {(string | number)[][]} commands
 * @param {string} [token]
 * @returns {Promise<{status: number, body: unknown}>}
 */
async function send(fake, endpoint, commands, token = TOKEN) {
  const res = await fake.fetch(`${fake.baseUrl}/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  return { status: res.status, body: await res.json() };
}

describe('fake upstash: transport', () => {
  it('rejects a bad token with 401', async () => {
    const fake = createFakeUpstash();
    expect(await send(fake, 'pipeline', [['PING']], 'nope')).toEqual({ status: 401, body: { error: 'Unauthorized' } });
    expect(fake.log).toHaveLength(0);
  });

  it('answers 404 for a disabled endpoint and 405 for GET', async () => {
    const fake = createFakeUpstash({ endpoints: { multiExec: false } });
    expect((await send(fake, 'multi-exec', [['PING']])).status).toBe(404);
    const res = await fake.fetch(`${fake.baseUrl}/pipeline`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(405);
  });

  it('rejects a malformed body with 400', async () => {
    const fake = createFakeUpstash();
    const res = await fake.fetch(`${fake.baseUrl}/pipeline`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: '{"x":1}',
    });
    expect(res.status).toBe(400);
  });

  it('returns one {result} or {error} per pipeline command', async () => {
    const fake = createFakeUpstash();
    const { status, body } = await send(fake, 'pipeline', [['PING'], ['SET', 'k', 'v'], ['GET', 'k'], ['GET', 'missing'], ['GET']]);
    expect(status).toBe(200);
    expect(body).toEqual([
      { result: 'PONG' }, { result: 'OK' }, { result: 'v' }, { result: null },
      { error: "ERR wrong number of arguments for 'get' command" },
    ]);
  });
});

describe('fake upstash: commands', () => {
  it('SET NX only sets an absent key; DEL and EXISTS count keys', async () => {
    const fake = createFakeUpstash();
    const { body } = await send(fake, 'pipeline', [
      ['SET', 'a', '1', 'NX'], ['SET', 'a', '2', 'NX'], ['GET', 'a'],
      ['SET', 'b', 2], ['EXISTS', 'a', 'b', 'c', 'a'], ['DEL', 'a', 'c'], ['EXISTS', 'a'],
    ]);
    expect(body.map((r) => r.result)).toEqual(['OK', null, '1', 'OK', 3, 1, 0]);
  });

  it('ZADD GT CH: missing key, lower score, equal score, higher score; ZSCORE is a string', async () => {
    const fake = createFakeUpstash();
    const { body } = await send(fake, 'pipeline', [
      ['ZSCORE', 'head', 'h'],
      ['ZADD', 'head', 'GT', 'CH', 5, 'h'],
      ['ZADD', 'head', 'GT', 'CH', 3, 'h'],
      ['ZADD', 'head', 'GT', 'CH', 5, 'h'],
      ['ZADD', 'head', 'GT', 'CH', 6, 'h'],
      ['ZSCORE', 'head', 'h'],
    ]);
    expect(body.map((r) => r.result)).toEqual([null, 1, 0, 0, 1, '6']);
  });

  it('ZADD rejects incompatible flags and bad scores', async () => {
    const fake = createFakeUpstash();
    const { body } = await send(fake, 'pipeline', [
      ['ZADD', 'z', 'NX', 'GT', 1, 'h'], ['ZADD', 'z', 'NX', 'XX', 1, 'h'], ['ZADD', 'z', 'x', 'h'],
    ]);
    expect(body.every((r) => typeof r.error === 'string')).toBe(true);
  });

  it('HSET, HGETALL (flat array), HDEL', async () => {
    const fake = createFakeUpstash();
    const { body } = await send(fake, 'pipeline', [
      ['HGETALL', 'devs'], ['HSET', 'devs', 'd1', '{}', 'd2', '{}'], ['HSET', 'devs', 'd1', '{"x":1}'],
      ['HGETALL', 'devs'], ['HDEL', 'devs', 'd2', 'd3'], ['HDEL', 'devs', 'd1'], ['EXISTS', 'devs'],
    ]);
    expect(body.map((r) => r.result)).toEqual([[], 2, 0, ['d1', '{"x":1}', 'd2', '{}'], 1, 1, 0]);
  });

  it('answers WRONGTYPE across types', async () => {
    const fake = createFakeUpstash();
    fake.admin(['SET', 'bookmarks:head', 'not-a-zset']);
    const { body } = await send(fake, 'pipeline', [['ZSCORE', 'bookmarks:head', 'h'], ['HGETALL', 'bookmarks:head']]);
    expect(body).toEqual([
      { error: expect.stringMatching(/^WRONGTYPE/) }, { error: expect.stringMatching(/^WRONGTYPE/) },
    ]);
  });

  it('answers OOM for denyoom commands only', async () => {
    const fake = createFakeUpstash();
    fake.admin(['SET', 'k', 'v']);
    fake.setOom(true);
    const { body } = await send(fake, 'pipeline', [['SET', 'x', '1'], ['ZADD', 'z', 1, 'h'], ['GET', 'k'], ['DEL', 'k']]);
    expect(body[0].error).toMatch(/^OOM/);
    expect(body[1].error).toMatch(/^OOM/);
    expect(body.slice(2)).toEqual([{ result: 'v' }, { result: 1 }]);
  });

  it('logs unknown and forbidden commands with their keys', async () => {
    const fake = createFakeUpstash();
    const { body } = await send(fake, 'pipeline', [['KEYS', '*'], ['FLUSHDB'], ['DEL', 'a', 'b']]);
    expect(body[0].error).toMatch(/unknown command/);
    expect(fake.log.map((e) => [e.name, e.keys, e.executed])).toEqual([
      ['KEYS', [], false], ['FLUSHDB', [], false], ['DEL', ['a', 'b'], true],
    ]);
  });
});

describe('fake upstash: /multi-exec', () => {
  it('runs the commit transaction atomically with per-command replies', async () => {
    const fake = createFakeUpstash();
    const { status, body } = await send(fake, 'multi-exec', [
      ['ZSCORE', 'p:head', 'h'], ['SET', 'p:snap:1', 'env', 'NX'], ['ZADD', 'p:head', 'GT', 'CH', 1, 'h'],
    ]);
    expect(status).toBe(200);
    expect(body).toEqual([{ result: null }, { result: 'OK' }, { result: 1 }]);
  });

  it('keeps running after a runtime error (EXEC semantics)', async () => {
    const fake = createFakeUpstash();
    fake.admin(['HSET', 'p:snap:2', 'f', 'v']);
    const { body } = await send(fake, 'multi-exec', [['GET', 'p:snap:2'], ['SET', 'p:x', '1']]);
    expect(body[0].error).toMatch(/^WRONGTYPE/);
    expect(body[1]).toEqual({ result: 'OK' });
  });

  it('discards the whole transaction on a queue-time error', async () => {
    const fake = createFakeUpstash();
    const res = await send(fake, 'multi-exec', [['SET', 'a', '1'], ['NOSUCH', 'a']]);
    expect(res).toEqual({ status: 400, body: { error: expect.stringMatching(/unknown command/) } });
    expect(fake.admin(['EXISTS', 'a'])).toBe(0);
  });
});

describe('fake upstash: ACL', () => {
  const users = [
    { token: 'tok-bs', name: 'bookmark-sync', commands: [...BOOKMARK_SYNC_COMMANDS], patterns: ['bookmarks:*'] },
    { token: 'tok-ro', name: 'viewer', commands: ['get', 'exists', 'zscore', 'hgetall', 'ping'], patterns: ['bookmarks:*'] },
  ];

  it('returns NOPERM per command in a pipeline, for commands and keys', async () => {
    const fake = createFakeUpstash({ users });
    const { body } = await send(fake, 'pipeline', [
      ['SET', 'bookmarks:meta', '{}'], ['SET', 'other:key', 'x'], ['KEYS', 'bookmarks:*'], ['GET', 'bookmarks:meta'],
    ], 'tok-bs');
    expect(body).toEqual([
      { result: 'OK' },
      { error: 'NOPERM No permissions to access a key' },
      { error: "NOPERM User bookmark-sync has no permissions to run the 'keys' command" },
      { result: '{}' },
    ]);
    expect(fake.type('other:key')).toBe('none');
  });

  it('aborts a transaction holding a NOPERM command, and needs multi and exec', async () => {
    const fake = createFakeUpstash({ users });
    const res = await send(fake, 'multi-exec', [['SET', 'bookmarks:snap:1', 'x', 'NX'], ['HSET', 'x:devices', 'd', '{}']], 'tok-bs');
    expect(res).toEqual({ status: 400, body: { error: 'NOPERM No permissions to access a key' } });
    expect(fake.type('bookmarks:snap:1')).toBe('none');

    const ro = await send(fake, 'multi-exec', [['GET', 'bookmarks:meta']], 'tok-ro');
    expect(ro).toEqual({ status: 400, body: { error: "NOPERM User viewer has no permissions to run the 'multi' command" } });
  });

  it('matches Redis glob patterns', () => {
    expect(globToRegExp('bookmarks:*').test('bookmarks:work:head')).toBe(true);
    expect(globToRegExp('{bookmarks}:*').test('{bookmarks}:meta')).toBe(true);
    expect(globToRegExp('a?c').test('abc')).toBe(true);
    expect(globToRegExp('a[bx]c').test('axc')).toBe(true);
    expect(globToRegExp('a\\*').test('ab')).toBe(false);
  });

  it('extracts keys per command spec', () => {
    expect(commandKeys(['EXISTS', 'p:head', 'p:devices', 'p:snap:1'])).toEqual(['p:head', 'p:devices', 'p:snap:1']);
    expect(commandKeys(['HSET', 'p:devices', 'id', '{}'])).toEqual(['p:devices']);
    expect(commandKeys(['PING'])).toEqual([]);
  });
});

describe('fake upstash: faults and interleaving', () => {
  it('drop-reply executes, then rejects', async () => {
    const fake = createFakeUpstash();
    fake.addFault({ kind: 'drop-reply' });
    await expect(send(fake, 'multi-exec', [['SET', 'p:snap:1', 'x', 'NX']])).rejects.toThrow(TypeError);
    expect(fake.admin(['GET', 'p:snap:1'])).toBe('x');
    expect(fake.log[0].executed).toBe(true);
    expect((await send(fake, 'pipeline', [['PING']])).body).toEqual([{ result: 'PONG' }]);
  });

  it('fail-request rejects without executing', async () => {
    const fake = createFakeUpstash();
    fake.addFault({ kind: 'fail-request', match: (req) => req.endpoint === 'multi-exec' });
    await expect(send(fake, 'multi-exec', [['SET', 'k', 'x']])).rejects.toThrow(TypeError);
    expect(fake.admin(['EXISTS', 'k'])).toBe(0);
    expect(fake.log[0]).toMatchObject({ name: 'SET', executed: false, reply: null });
  });

  it('http-status answers without executing; times controls repetition', async () => {
    const fake = createFakeUpstash();
    fake.addFault({ kind: 'http-status', status: 429, times: 2 });
    expect((await send(fake, 'pipeline', [['SET', 'k', '1']])).status).toBe(429);
    expect((await send(fake, 'pipeline', [['SET', 'k', '1']])).status).toBe(429);
    expect((await send(fake, 'pipeline', [['SET', 'k', '1']])).status).toBe(200);
    expect(fake.commandCount({ executedOnly: true })).toBe(1);
  });

  it('abort-transaction discards a multi-exec request', async () => {
    const fake = createFakeUpstash();
    fake.addFault({ kind: 'abort-transaction' });
    const res = await send(fake, 'multi-exec', [['SET', 'k', '1']]);
    expect(res).toEqual({ status: 400, body: { error: expect.stringMatching(/^EXECABORT/) } });
    expect(fake.admin(['EXISTS', 'k'])).toBe(0);
  });

  it('reply-error fails matching commands only', async () => {
    const fake = createFakeUpstash();
    fake.addFault({ kind: 'reply-error', command: (c) => c[0] === 'SET', message: 'ERR max requests limit exceeded' });
    const { body } = await send(fake, 'pipeline', [['SET', 'k', '1'], ['PING']]);
    expect(body).toEqual([{ error: 'ERR max requests limit exceeded' }, { result: 'PONG' }]);
    expect(fake.admin(['EXISTS', 'k'])).toBe(0);
  });

  it('before hooks interleave another writer at a request boundary', async () => {
    const fake = createFakeUpstash();
    const off = fake.before(async (req) => {
      if (req.seq === 1) {
        off();
        await send(fake, 'multi-exec', [['SET', 'p:snap:8', 'B', 'NX'], ['ZADD', 'p:head', 'GT', 'CH', 8, 'h']]);
      }
    });
    const { body } = await send(fake, 'multi-exec', [['ZSCORE', 'p:head', 'h'], ['SET', 'p:snap:8', 'A', 'NX']]);
    expect(body).toEqual([{ result: '8' }, { result: null }]);
    expect(fake.admin(['GET', 'p:snap:8'])).toBe('B');
  });

  it('after hooks see the replies; counts per endpoint', async () => {
    const fake = createFakeUpstash();
    const seen = [];
    fake.after((req, replies) => seen.push([req.endpoint, replies]));
    await send(fake, 'pipeline', [['PING'], ['PING']]);
    await send(fake, 'multi-exec', [['PING']]);
    expect(seen).toEqual([['pipeline', [{ result: 'PONG' }, { result: 'PONG' }]], ['multi-exec', [{ result: 'PONG' }]]]);
    expect(fake.requestCount()).toEqual({ pipeline: 1, multiExec: 1 });
    expect(fake.commandCount()).toBe(3);
    fake.clearLog();
    expect(fake.commandCount()).toBe(0);
  });

  it('dump shows every type', () => {
    const fake = createFakeUpstash();
    fake.admin(['SET', 's', 'v']);
    fake.admin(['ZADD', 'z', 3, 'h']);
    fake.admin(['HSET', 'hh', 'f', 'v']);
    expect(fake.dump()).toEqual({ s: 'v', z: { h: 3 }, hh: { f: 'v' } });
  });
});
