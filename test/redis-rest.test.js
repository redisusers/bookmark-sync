import { describe, expect, it } from 'vitest';
import {
  RedisRestError, ReplyFailure, classifyReplyError, createRedisClient, unwrap,
} from '../src/core/redis-rest.js';
import { ALLOWED_COMMANDS } from '../src/core/protocol.js';
import { createFakeUpstash } from './fakes/upstash.js';

const TOKEN = 'test-token';

/**
 * A client over a fresh fake.
 * @param {Parameters<typeof createFakeUpstash>[0]} [opts]
 * @returns {{fake: ReturnType<typeof createFakeUpstash>, redis: import('../src/core/redis-rest.js').RedisClient}}
 */
function setup(opts) {
  const fake = createFakeUpstash(opts);
  const redis = createRedisClient({ endpoint: fake.baseUrl, token: TOKEN, fetch: fake.fetch });
  return { fake, redis };
}

/**
 * A fetch stub that answers every request with a fixed response and records calls.
 * @param {number} status
 * @param {unknown} body Serialized as JSON unless it is a string.
 * @returns {{calls: {url: string, init: {method: string, headers: Record<string, string>, body: string}}[], redis: import('../src/core/redis-rest.js').RedisClient}}
 */
function stub(status, body) {
  /** @type {{url: string, init: {method: string, headers: Record<string, string>, body: string}}[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { calls, redis: createRedisClient({ endpoint: 'https://db.example.com', token: TOKEN, fetch }) };
}

/**
 * @param {Promise<unknown>} promise
 * @returns {Promise<RedisRestError>}
 */
async function restError(promise) {
  const err = await promise.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(RedisRestError);
  return /** @type {RedisRestError} */ (err);
}

describe('redis-rest: requests', () => {
  it('POSTs a JSON command array with a Bearer token to /pipeline and /multi-exec', async () => {
    const { calls, redis } = stub(200, [{ result: 'PONG' }]);
    await redis.pipeline([['PING']]);
    await redis.multiExec([['PING']]);
    expect(calls.map((c) => c.url)).toEqual(['https://db.example.com/pipeline', 'https://db.example.com/multi-exec']);
    for (const { init } of calls) {
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(init.headers['Content-Type']).toBe('application/json');
      expect(JSON.parse(init.body)).toEqual([['PING']]);
    }
  });

  it('strips trailing slashes from the endpoint', async () => {
    /** @type {string[]} */
    const urls = [];
    const redis = createRedisClient({
      endpoint: 'https://db.example.com//', token: TOKEN,
      fetch: async (u) => { urls.push(String(u)); return new Response('[{"result":"PONG"}]'); },
    });
    await redis.pipeline([['PING']]);
    expect(urls).toEqual(['https://db.example.com/pipeline']);
  });

  it('sends nothing for an empty batch', async () => {
    const { calls, redis } = stub(200, []);
    expect(await redis.pipeline([])).toEqual([]);
    expect(await redis.multiExec([])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('validates options', () => {
    const fetch = async () => new Response('[]');
    expect(() => createRedisClient({ endpoint: '', token: TOKEN, fetch })).toThrow(TypeError);
    expect(() => createRedisClient({ endpoint: 'https://x.test', token: '', fetch })).toThrow(TypeError);
    expect(() => createRedisClient({ endpoint: 'not a url', token: TOKEN, fetch })).toThrow(TypeError);
    expect(() => createRedisClient({ endpoint: 'ftp://x.test', token: TOKEN, fetch })).toThrow(TypeError);
    expect(() => createRedisClient(undefined)).toThrow(TypeError);
  });

  it('never puts the token in an error message', async () => {
    const fetch = async () => { throw new TypeError('fetch failed'); };
    const redis = createRedisClient({ endpoint: 'https://x.test', token: 'secret-value-xyz', fetch });
    const err = await restError(redis.pipeline([['PING']]));
    expect(err.message).not.toContain('secret-value-xyz');
  });
});

describe('redis-rest: replies against the fake', () => {
  it('maps results in order, numbers as numbers, nil as null, ZSCORE as a string', async () => {
    const { redis } = setup();
    const replies = await redis.pipeline([
      ['SET', 'bookmarks:snap:1', 'x', 'NX'],
      ['SET', 'bookmarks:snap:1', 'y', 'NX'],
      ['ZADD', 'bookmarks:head', 'GT', 'CH', 1, 'h'],
      ['ZSCORE', 'bookmarks:head', 'h'],
      ['GET', 'bookmarks:missing'],
      ['EXISTS', 'bookmarks:snap:1', 'bookmarks:devices'],
    ]);
    expect(replies).toEqual([
      { ok: true, value: 'OK' },
      { ok: true, value: null },
      { ok: true, value: 1 },
      { ok: true, value: '1' },
      { ok: true, value: null },
      { ok: true, value: 1 },
    ]);
  });

  it('runs a transaction through /multi-exec', async () => {
    const { fake, redis } = setup();
    const replies = await redis.multiExec([
      ['ZSCORE', 'bookmarks:head', 'h'],
      ['SET', 'bookmarks:snap:1', 'env', 'NX'],
      ['ZADD', 'bookmarks:head', 'GT', 'CH', 1, 'h'],
    ]);
    expect(replies.map((r) => r.ok && r.value)).toEqual([null, 'OK', 1]);
    expect(fake.requestCount()).toEqual({ pipeline: 0, multiExec: 1 });
  });

  it('returns WRONGTYPE as a per-command error and keeps the other replies', async () => {
    const { fake, redis } = setup();
    fake.admin(['SET', 'bookmarks:head', 'foreign']);
    const replies = await redis.multiExec([
      ['ZSCORE', 'bookmarks:head', 'h'],
      ['SET', 'bookmarks:snap:1', 'env', 'NX'],
    ]);
    expect(replies[0]).toMatchObject({ ok: false, error: { kind: 'wrongtype' } });
    expect(replies[1]).toEqual({ ok: true, value: 'OK' });
  });

  it('returns OOM as a per-command error', async () => {
    const { fake, redis } = setup();
    fake.setOom(true);
    const [get, set] = await redis.pipeline([['GET', 'bookmarks:meta'], ['SET', 'bookmarks:meta', 'x']]);
    expect(get).toEqual({ ok: true, value: null });
    expect(set).toMatchObject({ ok: false, error: { kind: 'oom' } });
  });

  it('returns a per-command NOPERM in /pipeline; unwrap names the command and key', async () => {
    const { redis } = setup({
      users: [{ token: TOKEN, name: 'bookmark-sync', commands: [...ALLOWED_COMMANDS], patterns: ['bookmarks:*'] }],
    });
    const commands = [['GET', 'bookmarks:meta'], ['GET', 'other:meta'], ['KEYS', '*']];
    const replies = await redis.pipeline(commands);
    expect(replies[0].ok).toBe(true);
    expect(replies[1]).toMatchObject({ ok: false, error: { kind: 'noperm' } });
    expect(replies[2]).toMatchObject({ ok: false, error: { kind: 'noperm' } });
    expect(unwrap(replies[0], commands[0])).toBeNull();
    try {
      unwrap(replies[1], commands[1]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ReplyFailure);
      expect(err).toMatchObject({ kind: 'noperm', command: 'GET', key: 'other:meta' });
    }
  });

  it('works for an ACL user limited to exactly the allowlist', async () => {
    const { fake, redis } = setup({
      users: [{ token: TOKEN, name: 'bookmark-sync', commands: [...ALLOWED_COMMANDS], patterns: ['bookmarks:*'] }],
    });
    const replies = await redis.multiExec([
      ['ZSCORE', 'bookmarks:head', 'h'],
      ['SET', 'bookmarks:snap:11', 'env', 'NX'],
      ['ZADD', 'bookmarks:head', 'GT', 'CH', 11, 'h'],
      ['DEL', 'bookmarks:snap:1'],
    ]);
    expect(replies.every((r) => r.ok)).toBe(true);
    await redis.pipeline([['HSET', 'bookmarks:devices', 'd1', '{}'], ['HGETALL', 'bookmarks:devices'],
      ['HDEL', 'bookmarks:devices', 'd1'], ['EXISTS', 'bookmarks:meta'], ['PING']]);
    expect(fake.log.every((e) => e.executed)).toBe(true);
  });
});

describe('redis-rest: request-level errors', () => {
  it('maps a rejected fetch to network (reply lost), with or without execution', async () => {
    for (const kind of /** @type {const} */ (['drop-reply', 'fail-request'])) {
      const { fake, redis } = setup();
      fake.addFault({ kind });
      const err = await restError(redis.pipeline([['SET', 'bookmarks:meta', 'x']]));
      expect(err.kind).toBe('network');
      expect(err.status).toBeUndefined();
    }
  });

  it('maps an unreachable endpoint to network', async () => {
    const fake = createFakeUpstash();
    const redis = createRedisClient({ endpoint: 'https://elsewhere.test', token: TOKEN, fetch: fake.fetch });
    expect((await restError(redis.pipeline([['PING']]))).kind).toBe('network');
  });

  it('maps an unreadable body to network', async () => {
    const fetch = async () => /** @type {Response} */ (/** @type {unknown} */ ({
      ok: true, status: 200, text: async () => { throw new TypeError('body stream aborted'); },
    }));
    const redis = createRedisClient({ endpoint: 'https://x.test', token: TOKEN, fetch });
    expect((await restError(redis.multiExec([['PING']]))).kind).toBe('network');
  });

  it('maps 401 and 403 to auth', async () => {
    const fake = createFakeUpstash();
    const redis = createRedisClient({ endpoint: fake.baseUrl, token: 'wrong', fetch: fake.fetch });
    const err = await restError(redis.pipeline([['PING']]));
    expect(err).toMatchObject({ kind: 'auth', status: 401 });
    expect((await restError(stub(403, { error: 'Forbidden' }).redis.pipeline([['PING']]))).kind).toBe('auth');
  });

  it('maps 429 to rate-limit', async () => {
    const { fake, redis } = setup();
    fake.addFault({ kind: 'http-status', status: 429, message: 'Too Many Requests' });
    expect(await restError(redis.pipeline([['PING']]))).toMatchObject({ kind: 'rate-limit', status: 429 });
    expect(fake.commandCount({ executedOnly: true })).toBe(0);
  });

  it('maps an Upstash quota message to rate-limit whatever the status', async () => {
    for (const [status, path] of /** @type {const} */ ([[400, 'pipeline'], [400, 'multiExec'], [500, 'pipeline']])) {
      const { redis } = stub(status, { error: 'ERR max daily request limit exceeded. Limit: 10000, Usage: 10000' });
      const err = await restError(redis[path]([['PING']]));
      expect(err).toMatchObject({ kind: 'rate-limit', status, replyKind: 'quota' });
    }
  });

  it('maps a request-level OOM to rate-limit', async () => {
    const { redis } = stub(400, { error: "OOM command not allowed when used memory > 'maxmemory'." });
    expect(await restError(redis.multiExec([['SET', 'bookmarks:meta', 'x']])))
      .toMatchObject({ kind: 'rate-limit', replyKind: 'oom' });
  });

  it('maps a missing /multi-exec to unsupported (the pipeline fallback trigger)', async () => {
    const { fake, redis } = setup({ endpoints: { multiExec: false } });
    const err = await restError(redis.multiExec([['PING']]));
    expect(err).toMatchObject({ kind: 'unsupported', status: 404 });
    expect(await redis.pipeline([['PING']])).toEqual([{ ok: true, value: 'PONG' }]);
    expect(fake.log.filter((e) => e.endpoint === 'multi-exec')).toHaveLength(0);
  });

  it('maps 405 and 501 to unsupported', async () => {
    for (const status of [405, 501]) {
      expect((await restError(stub(status, 'nope').redis.multiExec([['PING']]))).kind).toBe('unsupported');
    }
  });

  it('maps a discarded transaction to aborted; nothing ran', async () => {
    const { fake, redis } = setup();
    fake.addFault({ kind: 'abort-transaction' });
    const err = await restError(redis.multiExec([['SET', 'bookmarks:meta', 'x']]));
    expect(err).toMatchObject({ kind: 'aborted', status: 400, replyKind: 'execabort' });
    expect(fake.type('bookmarks:meta')).toBe('none');
  });

  it('treats a 2xx single {error} on /multi-exec as aborted', async () => {
    const { redis } = stub(200, { error: 'EXECABORT Transaction discarded because of previous errors.' });
    expect((await restError(redis.multiExec([['PING']]))).kind).toBe('aborted');
  });

  it('names the command and key of a NOPERM abort in /multi-exec', async () => {
    const { fake, redis } = setup({
      users: [{ token: TOKEN, name: 'bookmark-sync', commands: ['get', 'set', 'multi', 'exec'], patterns: ['bookmarks:*'] }],
    });
    const err = await restError(redis.multiExec([
      ['SET', 'bookmarks:snap:1', 'x', 'NX'],
      ['ZADD', 'bookmarks:head', 'GT', 'CH', 1, 'h'],
    ]));
    expect(err).toMatchObject({ kind: 'aborted', replyKind: 'noperm', command: 'ZADD', key: 'bookmarks:head' });
    expect(fake.type('bookmarks:snap:1')).toBe('none');
  });

  it('parses Redis NOPERM message variants', async () => {
    const commands = [['GET', 'bookmarks:meta'], ['HSET', 'bookmarks:devices', 'd', '{}']];
    for (const message of [
      "NOPERM User bookmark-sync has no permissions to run the 'hset' command",
      "NOPERM this user has no permissions to run the 'hset' command or its subcommand",
    ]) {
      const err = await restError(stub(400, { error: message }).redis.multiExec(commands));
      expect(err).toMatchObject({ kind: 'aborted', replyKind: 'noperm', command: 'HSET', key: 'bookmarks:devices' });
    }
    const keyErr = await restError(stub(400, { error: 'NOPERM No permissions to access a key' }).redis.multiExec(commands));
    expect(keyErr).toMatchObject({ kind: 'aborted', replyKind: 'noperm', command: undefined, key: undefined });
    const multiErr = await restError(stub(400, {
      error: "NOPERM User u has no permissions to run the 'multi' command",
    }).redis.multiExec(commands));
    expect(multiErr).toMatchObject({ command: 'MULTI', key: undefined });
  });

  it('maps other non-2xx statuses to http', async () => {
    const { fake, redis } = setup();
    fake.addFault({ kind: 'http-status', status: 503, message: 'Service Unavailable' });
    expect(await restError(redis.pipeline([['PING']]))).toMatchObject({ kind: 'http', status: 503 });
    const sized = await restError(stub(400, { error: 'ERR max request size exceeded' }).redis.pipeline([['PING']]));
    expect(sized).toMatchObject({ kind: 'http', status: 400, replyKind: 'other' });
    const plain = await restError(stub(502, '<html>Bad Gateway</html>').redis.pipeline([['PING']]));
    expect(plain).toMatchObject({ kind: 'http', status: 502, replyKind: undefined });
    expect(plain.message).toContain('Bad Gateway');
  });

  it('maps a malformed 2xx body to bad-response', async () => {
    const bodies = ['not json', { result: 'OK' }, [], [{ result: 1 }, { result: 2 }], [{}], [null], [{ error: 5 }], [42]];
    for (const body of bodies) {
      const err = await restError(stub(200, body).redis.pipeline([['PING']]));
      expect(err.kind).toBe('bad-response');
    }
  });
});

describe('redis-rest: classifyReplyError and unwrap', () => {
  it.each([
    ['WRONGTYPE Operation against a key holding the wrong kind of value', 'wrongtype'],
    ["OOM command not allowed when used memory > 'maxmemory'.", 'oom'],
    ["NOPERM User u has no permissions to run the 'keys' command", 'noperm'],
    ['NOPERM No permissions to access a key', 'noperm'],
    ['EXECABORT Transaction discarded because of previous errors.', 'execabort'],
    ['ERR max daily request limit exceeded. Limit: 10000, Usage: 10000', 'quota'],
    ['ERR max monthly bandwidth limit exceeded', 'quota'],
    ['ERR max request size exceeded', 'other'],
    ['ERR syntax error', 'other'],
    ['', 'other'],
  ])('%s -> %s', (message, kind) => {
    expect(classifyReplyError(message)).toBe(kind);
  });

  it('unwrap returns the value or throws a ReplyFailure', () => {
    expect(unwrap({ ok: true, value: 'OK' }, ['SET', 'k', 'v'])).toBe('OK');
    expect(unwrap({ ok: true, value: null }, ['GET', 'k'])).toBeNull();
    const fail = () => unwrap({ ok: false, error: { kind: 'wrongtype', message: 'WRONGTYPE x' } }, ['ZSCORE', 'bookmarks:head', 'h']);
    expect(fail).toThrow(ReplyFailure);
    expect(fail).toThrow('WRONGTYPE x');
    try {
      unwrap({ ok: false, error: { kind: 'other', message: 'ERR' } }, ['PING']);
    } catch (err) {
      expect(err).toMatchObject({ kind: 'other', command: 'PING', key: undefined });
    }
  });
});
