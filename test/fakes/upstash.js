/**
 * In-memory fake of the Upstash Redis REST API, served through a `fetch`
 * function, for the commands bookmark-sync sends.
 *
 * Wire shapes follow the Upstash REST docs (https://upstash.com/docs/redis/features/restapi):
 * - `POST /pipeline` and `POST /multi-exec`, `Authorization: Bearer <token>`,
 *   body a JSON array of commands (`[["SET","k","v"], ...]`).
 * - Reply: HTTP 200 with one `{result}` or `{error}` per command, in order.
 *   Integers are numbers, nil is `null`, arrays are JSON arrays.
 * - A discarded transaction is a single `{error}` object with HTTP 400.
 * - Bad or missing token: HTTP 401 `{"error":"Unauthorized"}`.
 *
 * Choices the docs leave open. The first three are confirmed against SRH in
 * front of Valkey by `test/live/live.test.js`; Upstash itself is not yet checked:
 * - `HGETALL` returns a flat `[field, value, ...]` array (RESP2 shape).
 * - `ZSCORE` returns the score as a string (`"42"`), as the design states.
 * - ACL is checked at queue time, as Redis does inside MULTI. In
 *   `/multi-exec`, a queue-time error (NOPERM, OOM, unknown command, arity)
 *   discards the whole transaction: HTTP 400 `{error}`, nothing runs. In
 *   `/pipeline`, a NOPERM is a per-command `{error}`. A denied `multi` or
 *   `exec` is named in the error. For a denied inner command the default
 *   reply carries its NOPERM message; with `srh: true` it is SRH's bare
 *   `EXECABORT Transaction discarded because of previous errors.`
 * - Runtime errors inside a transaction (WRONGTYPE) are per-command errors;
 *   the other commands still run (Redis EXEC semantics). With `srh: true`
 *   the commands run and the reply is HTTP 500 with an empty body, as SRH
 *   answers when it cannot encode an error inside an EXEC reply.
 * - A missing endpoint returns HTTP 404 (simulates a server without `/multi-exec`).
 *
 * A request runs atomically once it starts executing; interleaving happens
 * only at request boundaries (the `before` / `after` hooks and faults).
 */

const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value';
const OOM = "OOM command not allowed when used memory > 'maxmemory'.";
const EXECABORT = 'EXECABORT Transaction discarded because of previous errors.';

/**
 * @typedef {{type: 'string', value: string} | {type: 'zset', value: Map<string, number>} | {type: 'hash', value: Map<string, string>}} Entry
 */

/**
 * An ACL user. `commands: null` allows every command; `patterns: null` allows every key.
 * @typedef {object} FakeUser
 * @property {string} token
 * @property {string} [name]
 * @property {string[] | null} [commands] Lower-case allowlist.
 * @property {string[] | null} [patterns] Key glob patterns (`*`, `?`, `[...]`, `\` escape).
 */

/**
 * One request as hooks and faults see it.
 * @typedef {object} FakeRequest
 * @property {number} seq 1-based request number.
 * @property {'pipeline' | 'multi-exec'} endpoint
 * @property {string} user ACL user name.
 * @property {string[][]} commands Commands as sent, arguments stringified.
 */

/**
 * One command in the log. Every command that reached a known endpoint with
 * a valid token is logged, including rejected and unknown ones.
 * @typedef {object} LogEntry
 * @property {number} seq Request number.
 * @property {'pipeline' | 'multi-exec'} endpoint
 * @property {string} user
 * @property {string} name Upper-case command name.
 * @property {string[]} args Arguments after the name.
 * @property {string[]} keys Keys the command addresses (by command spec).
 * @property {boolean} executed False when rejected before running (ACL, abort, fault, unknown).
 * @property {{result: unknown} | {error: string} | null} reply Null when no reply was produced.
 */

/**
 * A one-shot (or `times`-shot) fault.
 * - `drop-reply`: the request executes, then `fetch` rejects (reply lost).
 * - `fail-request`: `fetch` rejects and nothing executes.
 * - `http-status`: responds with `status` and `body` (default `{error}`); nothing executes.
 * - `abort-transaction`: `/multi-exec` answers HTTP 400 `{error}`; nothing executes.
 * - `reply-error`: commands matching `command` get `{error: message}` and do not execute; others run.
 * @typedef {object} Fault
 * @property {'drop-reply' | 'fail-request' | 'http-status' | 'abort-transaction' | 'reply-error'} kind
 * @property {(req: FakeRequest) => boolean} [match] Defaults to every request.
 * @property {number} [times] Defaults to 1; `Infinity` for permanent.
 * @property {number} [status] For `http-status`.
 * @property {unknown} [body] For `http-status`.
 * @property {string} [message] Error message for `abort-transaction`, `reply-error` and `http-status`.
 * @property {(command: string[]) => boolean} [command] For `reply-error`.
 */

/**
 * @typedef {object} FakeUpstashOptions
 * @property {string} [baseUrl] Defaults to `https://fake-upstash.test`.
 * @property {FakeUser[]} [users] Defaults to one unrestricted user with token `test-token`.
 * @property {{pipeline?: boolean, multiExec?: boolean}} [endpoints] Both true by default.
 * @property {boolean} [srh] Answer `/multi-exec` errors the way serverless-redis-http does.
 */

/** Key positions per command: [first, last (-1 = all), step]. Unlisted commands address no keys. */
const KEY_SPECS = {
  GET: [1, 1, 1], SET: [1, 1, 1], DEL: [1, -1, 1], EXISTS: [1, -1, 1],
  ZSCORE: [1, 1, 1], ZADD: [1, 1, 1], HSET: [1, 1, 1], HGETALL: [1, 1, 1], HDEL: [1, 1, 1],
};

/** Commands that Redis refuses under OOM (`denyoom`). */
const DENY_OOM = new Set(['SET', 'ZADD', 'HSET']);

/**
 * Keys a command addresses.
 * @param {string[]} command
 * @returns {string[]}
 */
export function commandKeys(command) {
  const spec = KEY_SPECS[command[0].toUpperCase()];
  if (!spec) return [];
  const [first, last, step] = spec;
  const end = last === -1 ? command.length - 1 : Math.min(last, command.length - 1);
  const keys = [];
  for (let i = first; i <= end; i += step) keys.push(command[i]);
  return keys;
}

/**
 * Converts a Redis glob to a RegExp.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '\\' && i + 1 < glob.length) re += escapeRe(glob[++i]);
    else if (ch === '*') re += '[\\s\\S]*';
    else if (ch === '?') re += '[\\s\\S]';
    else if (ch === '[') {
      const close = glob.indexOf(']', i + 1);
      if (close === -1) re += '\\[';
      else {
        let body = glob.slice(i + 1, close);
        const negate = body.startsWith('^');
        if (negate) body = body.slice(1);
        re += `[${negate ? '^' : ''}${body.replace(/[\\\]]/g, '\\$&')}]`;
        i = close;
      }
    } else re += escapeRe(ch);
  }
  return new RegExp(`^${re}$`);
}

/**
 * @param {string} s
 * @returns {string}
 */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
}

/**
 * @param {string} name
 * @returns {string}
 */
function arityError(name) {
  return `ERR wrong number of arguments for '${name.toLowerCase()}' command`;
}

/**
 * Formats a score the way Redis replies to ZSCORE.
 * @param {number} score
 * @returns {string}
 */
function formatScore(score) {
  if (score === Infinity) return 'inf';
  if (score === -Infinity) return '-inf';
  return String(score);
}

// eslint-disable-next-line jsdoc/require-returns -- the return type is inferred from the object literal
/**
 * Creates a fake Upstash database.
 * @param {FakeUpstashOptions} [options]
 */
export function createFakeUpstash(options = {}) {
  const baseUrl = (options.baseUrl ?? 'https://fake-upstash.test').replace(/\/$/, '');
  const endpoints = { pipeline: true, multiExec: true, ...options.endpoints };
  const users = (options.users ?? [{ token: 'test-token' }]).map((u, i) => ({
    name: u.name ?? (i === 0 ? 'default' : `user${i}`),
    token: u.token,
    commands: u.commands ? new Set(u.commands.map((c) => c.toLowerCase())) : null,
    patterns: u.patterns ? u.patterns.map(globToRegExp) : null,
  }));

  /** @type {Map<string, Entry>} */
  const db = new Map();
  /** @type {LogEntry[]} */
  const log = [];
  /** @type {(Fault & {remaining: number})[]} */
  const faults = [];
  /** @type {Set<(req: FakeRequest) => unknown>} */
  const beforeHooks = new Set();
  /** @type {Set<(req: FakeRequest, replies: unknown) => unknown>} */
  const afterHooks = new Set();
  let seq = 0;
  let oom = false;

  /**
   * @param {string} key
   * @param {Entry['type']} type
   * @returns {Entry | undefined}
   */
  function typed(key, type) {
    const entry = db.get(key);
    if (entry && entry.type !== type) throw new Error(WRONGTYPE);
    return entry;
  }

  /** @type {Record<string, (args: string[]) => unknown>} */
  const handlers = {
    PING(args) {
      if (args.length > 1) throw new Error(arityError('PING'));
      return args.length ? args[0] : 'PONG';
    },
    GET(args) {
      if (args.length !== 1) throw new Error(arityError('GET'));
      return /** @type {string | undefined} */ (typed(args[0], 'string')?.value) ?? null;
    },
    SET(args) {
      if (args.length < 2) throw new Error(arityError('SET'));
      const [key, value, ...opts] = args;
      let nx = false;
      let xx = false;
      let get = false;
      for (const opt of opts.map((o) => o.toUpperCase())) {
        if (opt === 'NX') nx = true;
        else if (opt === 'XX') xx = true;
        else if (opt === 'GET') get = true;
        else throw new Error('ERR syntax error');
      }
      if (nx && xx) throw new Error('ERR syntax error');
      const existing = db.get(key);
      const old = get ? (typed(key, 'string')?.value ?? null) : undefined;
      if ((nx && existing) || (xx && !existing)) return get ? old : null;
      db.set(key, { type: 'string', value });
      return get ? old : 'OK';
    },
    DEL(args) {
      if (args.length < 1) throw new Error(arityError('DEL'));
      let n = 0;
      for (const key of args) if (db.delete(key)) n++;
      return n;
    },
    EXISTS(args) {
      if (args.length < 1) throw new Error(arityError('EXISTS'));
      return args.filter((key) => db.has(key)).length;
    },
    ZSCORE(args) {
      if (args.length !== 2) throw new Error(arityError('ZSCORE'));
      const score = /** @type {Map<string, number> | undefined} */ (typed(args[0], 'zset')?.value)?.get(args[1]);
      return score === undefined ? null : formatScore(score);
    },
    ZADD(args) {
      if (args.length < 3) throw new Error(arityError('ZADD'));
      const key = args[0];
      const flags = new Set();
      let i = 1;
      while (i < args.length && ['NX', 'XX', 'GT', 'LT', 'CH', 'INCR'].includes(args[i].toUpperCase())) {
        flags.add(args[i].toUpperCase());
        i++;
      }
      const pairs = args.slice(i);
      if (pairs.length === 0 || pairs.length % 2 !== 0) throw new Error('ERR syntax error');
      if (flags.has('INCR')) throw new Error('ERR INCR is not supported by the fake');
      if (flags.has('NX') && flags.has('XX')) {
        throw new Error('ERR XX and NX options at the same time are not compatible');
      }
      if ((flags.has('GT') && flags.has('LT')) || (flags.has('NX') && (flags.has('GT') || flags.has('LT')))) {
        throw new Error('ERR GT, LT, and/or NX options at the same time are not compatible');
      }
      /** @type {[number, string][]} */
      const parsed = [];
      for (let j = 0; j < pairs.length; j += 2) {
        const score = Number(pairs[j]);
        if (pairs[j].trim() === '' || Number.isNaN(score)) throw new Error('ERR value is not a valid float');
        parsed.push([score, pairs[j + 1]]);
      }
      const entry = typed(key, 'zset');
      const set = /** @type {Map<string, number>} */ (entry?.value ?? new Map());
      let added = 0;
      let changed = 0;
      for (const [score, member] of parsed) {
        const old = set.get(member);
        if (old === undefined) {
          if (flags.has('XX')) continue;
          set.set(member, score);
          added++;
        } else {
          if (flags.has('NX')) continue;
          if (flags.has('GT') && !(score > old)) continue;
          if (flags.has('LT') && !(score < old)) continue;
          if (score !== old) {
            set.set(member, score);
            changed++;
          }
        }
      }
      if (!entry && set.size > 0) db.set(key, { type: 'zset', value: set });
      return flags.has('CH') ? added + changed : added;
    },
    HSET(args) {
      if (args.length < 3 || args.length % 2 === 0) throw new Error(arityError('HSET'));
      const entry = typed(args[0], 'hash');
      const hash = /** @type {Map<string, string>} */ (entry?.value ?? new Map());
      let added = 0;
      for (let i = 1; i < args.length; i += 2) {
        if (!hash.has(args[i])) added++;
        hash.set(args[i], args[i + 1]);
      }
      if (!entry) db.set(args[0], { type: 'hash', value: hash });
      return added;
    },
    HGETALL(args) {
      if (args.length !== 1) throw new Error(arityError('HGETALL'));
      const hash = /** @type {Map<string, string> | undefined} */ (typed(args[0], 'hash')?.value);
      return hash ? [...hash].flat() : [];
    },
    HDEL(args) {
      if (args.length < 2) throw new Error(arityError('HDEL'));
      const entry = typed(args[0], 'hash');
      if (!entry) return 0;
      const hash = /** @type {Map<string, string>} */ (entry.value);
      let n = 0;
      for (const field of args.slice(1)) if (hash.delete(field)) n++;
      if (hash.size === 0) db.delete(args[0]);
      return n;
    },
  };

  /**
   * ACL check: command first, then every key it addresses.
   * @param {typeof users[number]} user
   * @param {string[]} command
   * @returns {string | null} NOPERM message, or null when allowed.
   */
  function aclError(user, command) {
    const name = command[0].toLowerCase();
    if (user.commands && !user.commands.has(name)) {
      return `NOPERM User ${user.name} has no permissions to run the '${name}' command`;
    }
    if (user.patterns) {
      for (const key of commandKeys(command)) {
        if (!user.patterns.some((re) => re.test(key))) return 'NOPERM No permissions to access a key';
      }
    }
    return null;
  }

  /**
   * Queue-time check: ACL, then command existence.
   * @param {typeof users[number]} user
   * @param {string[]} command
   * @returns {string | null} Error message, or null when the command may run.
   */
  function admissionError(user, command) {
    return aclError(user, command)
      ?? (handlers[command[0].toUpperCase()] ? null : `ERR unknown command '${command[0]}'`);
  }

  /**
   * Runs one admitted command.
   * @param {string[]} command
   * @returns {{result: unknown} | {error: string}}
   */
  function run(command) {
    const name = command[0].toUpperCase();
    if (oom && DENY_OOM.has(name)) return { error: OOM };
    try {
      return { result: handlers[name](command.slice(1)) };
    } catch (err) {
      return { error: /** @type {Error} */ (err).message };
    }
  }

  /**
   * @param {FakeRequest} req
   * @param {Fault['kind'][]} kinds
   * @returns {Fault | null}
   */
  function takeFault(req, kinds) {
    const fault = faults.find((f) => kinds.includes(f.kind) && f.remaining > 0 && (!f.match || f.match(req)));
    if (!fault) return null;
    fault.remaining--;
    if (fault.remaining <= 0) faults.splice(faults.indexOf(fault), 1);
    return fault;
  }

  /**
   * @param {unknown} body
   * @param {number} status
   * @returns {Response}
   */
  function respond(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  /**
   * The fake `fetch`.
   * @param {string | URL | Request} input
   * @param {{method?: string, headers?: Record<string, string> | Headers, body?: unknown}} [init]
   * @returns {Promise<Response>}
   */
  async function fakeFetch(input, init = {}) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (`${url.protocol}//${url.host}` !== new URL(baseUrl).origin) throw new TypeError('fetch failed');
    const path = url.pathname.replace(/\/$/, '');
    const endpoint = path === '/pipeline' ? 'pipeline' : path === '/multi-exec' ? 'multi-exec' : null;
    if (!endpoint || (endpoint === 'pipeline' && !endpoints.pipeline) || (endpoint === 'multi-exec' && !endpoints.multiExec)) {
      return respond({ error: 'Not Found' }, 404);
    }
    if ((init.method ?? 'GET').toUpperCase() !== 'POST') return respond({ error: 'Method Not Allowed' }, 405);
    const auth = new Headers(init.headers).get('authorization') ?? '';
    const user = users.find((u) => auth === `Bearer ${u.token}`);
    if (!user) return respond({ error: 'Unauthorized' }, 401);

    let parsed;
    try {
      parsed = JSON.parse(String(init.body));
    } catch {
      return respond({ error: 'ERR failed to parse request body' }, 400);
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(
      (c) => Array.isArray(c) && c.length > 0 && c.every((a) => typeof a === 'string' || typeof a === 'number'),
    )) {
      return respond({ error: 'ERR invalid command array' }, 400);
    }
    const commands = parsed.map((c) => c.map(String));
    /** @type {FakeRequest} */
    const req = { seq: ++seq, endpoint, user: user.name, commands };

    for (const hook of [...beforeHooks]) await hook(req);

    /** @type {LogEntry[]} */
    const entries = commands.map((c) => ({
      seq: req.seq, endpoint, user: user.name, name: c[0].toUpperCase(), args: c.slice(1),
      keys: commandKeys(c), executed: false, reply: null,
    }));
    log.push(...entries);

    if (takeFault(req, ['fail-request'])) throw new TypeError('fetch failed');
    const httpFault = takeFault(req, ['http-status']);
    if (httpFault) {
      const status = httpFault.status ?? 500;
      return respond(httpFault.body ?? { error: httpFault.message ?? `HTTP ${status}` }, status);
    }

    /** @type {unknown} */
    let replyBody;
    let status = 200;
    if (endpoint === 'multi-exec') {
      const abort = takeFault(req, ['abort-transaction']);
      // Redis refuses a denyoom command at queue time inside MULTI, like a NOPERM.
      const inner = commands.map((c) => admissionError(user, c)
        ?? (oom && DENY_OOM.has(c[0].toUpperCase()) ? OOM : null)).find(Boolean) ?? null;
      const queueError = abort ? (abort.message ?? EXECABORT)
        : aclError(user, ['MULTI']) ?? aclError(user, ['EXEC'])
          ?? (inner && options.srh ? EXECABORT : inner);
      if (queueError) {
        replyBody = { error: queueError };
        status = 400;
      }
    }
    if (status === 200) {
      const replyFault = takeFault(req, ['reply-error']);
      replyBody = commands.map((command, i) => {
        const admission = admissionError(user, command);
        const injected = !admission && replyFault && (!replyFault.command || replyFault.command(command));
        const reply = admission ? { error: admission }
          : injected ? { error: replyFault.message ?? 'ERR injected failure' }
            : run(command);
        entries[i].executed = !admission && !injected;
        entries[i].reply = reply;
        return reply;
      });
    }

    for (const hook of [...afterHooks]) await hook(req, replyBody);
    if (takeFault(req, ['drop-reply'])) throw new TypeError('fetch failed');
    if (options.srh && endpoint === 'multi-exec' && status === 200
      && /** @type {{error?: string}[]} */ (replyBody).some((r) => 'error' in r)) {
      return new Response('', { status: 500 });
    }
    return respond(replyBody, status);
  }

  return {
    baseUrl,
    fetch: fakeFetch,
    /** Every command logged, in order. */
    log,

    /**
     * Runs a command directly: no ACL, no log, no faults. For test setup and assertions.
     * @param {(string | number)[]} command
     * @returns {unknown} The result; throws on an error reply.
     */
    admin(command) {
      const c = command.map(String);
      if (!handlers[c[0].toUpperCase()]) throw new Error(`ERR unknown command '${c[0]}'`);
      const reply = run(c);
      if ('error' in reply) throw new Error(reply.error);
      return reply.result;
    },

    /**
     * Plain snapshot of the database.
     * @returns {Record<string, string | Record<string, number> | Record<string, string>>}
     */
    dump() {
      return Object.fromEntries([...db].map(([key, e]) => [key, e.type === 'string' ? e.value : Object.fromEntries(e.value)]));
    },

    /**
     * Type of a key, as Redis `TYPE` names it, or `none`.
     * @param {string} key
     * @returns {'string' | 'zset' | 'hash' | 'none'}
     */
    type(key) {
      return db.get(key)?.type ?? 'none';
    },

    /**
     * Adds a fault.
     * @param {Fault} fault
     * @returns {void}
     */
    addFault(fault) {
      faults.push({ ...fault, remaining: fault.times ?? 1 });
    },

    /** Removes every pending fault. */
    clearFaults() {
      faults.length = 0;
    },

    /**
     * Turns OOM on or off for `denyoom` commands (SET, ZADD, HSET).
     * @param {boolean} on
     */
    setOom(on) {
      oom = on;
    },

    /**
     * Runs `hook` before each request executes (after auth and parsing).
     * Use it to interleave another device. Returns an unsubscribe function.
     * @param {(req: FakeRequest) => unknown} hook
     * @returns {() => void}
     */
    before(hook) {
      beforeHooks.add(hook);
      return () => beforeHooks.delete(hook);
    },

    /**
     * Runs `hook` after each request executed, before its reply is returned.
     * Returns an unsubscribe function.
     * @param {(req: FakeRequest, replies: unknown) => unknown} hook
     * @returns {() => void}
     */
    after(hook) {
      afterHooks.add(hook);
      return () => afterHooks.delete(hook);
    },

    /**
     * Number of logged commands, optionally only executed ones. Billing counts
     * each command in a request; add 2 per `/multi-exec` request for the
     * bracketed MULTI/EXEC figures.
     * @param {{executedOnly?: boolean}} [opts]
     * @returns {number}
     */
    commandCount(opts = {}) {
      return opts.executedOnly ? log.filter((e) => e.executed).length : log.length;
    },

    /**
     * Number of requests, per endpoint.
     * @returns {{pipeline: number, multiExec: number}}
     */
    requestCount() {
      const seqs = (/** @type {string} */ endpoint) => new Set(log.filter((e) => e.endpoint === endpoint).map((e) => e.seq)).size;
      return { pipeline: seqs('pipeline'), multiExec: seqs('multi-exec') };
    },

    /** Clears the log (the database is kept). */
    clearLog() {
      log.length = 0;
    },
  };
}

/** The ACL allowlist the core declares, for `users[].commands`. */
export { ALLOWED_COMMANDS as BOOKMARK_SYNC_COMMANDS } from '../../src/core/protocol.js';
