/**
 * Upstash-compatible REST client: `POST <endpoint>/pipeline` and
 * `POST <endpoint>/multi-exec` with a Bearer token. Bodies are a JSON array of
 * commands; replies are an array of `{result}` or `{error}` per command. A
 * discarded transaction is a single `{error}` object (HTTP 400). 401 means a
 * bad token. Integers come back as numbers, nil as null, ZSCORE as a string.
 * @module core/redis-rest
 */

/**
 * A command: name followed by its arguments, e.g. `['ZSCORE', 'bookmarks:head', 'h']`.
 * @typedef {(string | number)[]} RedisCommand
 */

/**
 * @typedef {string | number | null | RedisValue[]} RedisValue
 */

/**
 * Error class of one command reply, from its message prefix
 * (`WRONGTYPE`, `OOM`, `NOPERM`, `EXECABORT`), or `quota` for a provider
 * request/bandwidth limit message (Upstash `ERR max ... limit exceeded`);
 * anything else is `other`.
 * @typedef {'wrongtype' | 'oom' | 'noperm' | 'execabort' | 'quota' | 'other'} ReplyErrorKind
 */

/**
 * @typedef {object} ReplyError
 * @property {ReplyErrorKind} kind
 * @property {string} message Server message, verbatim.
 */

/**
 * One reply, in command order.
 * @typedef {{ok: true, value: RedisValue} | {ok: false, error: ReplyError}} RedisReply
 */

/**
 * Request-level failure kinds.
 * - `network`: fetch rejected or the body was unreadable; the commands may or may
 *   not have run ("reply lost"), so never re-send blindly.
 * - `auth`: HTTP 401 or 403.
 * - `rate-limit`: HTTP 429, or a request-level quota / limit or `OOM` message
 *   (nothing ran; back off).
 * - `unsupported`: the endpoint does not exist (404 / 405 / 501); triggers the pipeline fallback.
 * - `aborted`: `/multi-exec` returned a single `{error}` (transaction discarded, nothing ran).
 *   A `NOPERM` abort has `replyKind: 'noperm'` and, when the message names it,
 *   the offending `command` and its `key`.
 * - `http`: any other non-2xx status.
 * - `bad-response`: 2xx with a body of the wrong shape or length.
 * @typedef {'network' | 'auth' | 'rate-limit' | 'unsupported' | 'aborted' | 'http' | 'bad-response'} RestErrorKind
 */

/**
 * The client every core module talks to.
 * @typedef {object} RedisClient
 * @property {(commands: RedisCommand[]) => Promise<RedisReply[]>} pipeline Non-atomic batch.
 * @property {(commands: RedisCommand[]) => Promise<RedisReply[]>} multiExec Atomic transaction
 *   (do not include MULTI/EXEC; the endpoint adds them).
 */

/**
 * @typedef {object} RedisClientOptions
 * @property {string} endpoint REST URL without a trailing slash, e.g. `https://<db>.upstash.io`.
 * @property {string} token Bearer token.
 * @property {typeof fetch} [fetch] Defaults to `globalThis.fetch`; tests pass the fake.
 */

/** Request-level failure of a REST call. */
export class RedisRestError extends Error {
  /**
   * @param {RestErrorKind} kind
   * @param {string} message
   * @param {number} [status] HTTP status when there was a response.
   * @param {{replyKind?: ReplyErrorKind, command?: string, key?: string}} [detail]
   *   Set when the response body carried a server `{error}` message.
   */
  constructor(kind, message, status, detail = {}) {
    super(message);
    this.name = 'RedisRestError';
    /** @type {RestErrorKind} */
    this.kind = kind;
    /** @type {number | undefined} */
    this.status = status;
    /** @type {ReplyErrorKind | undefined} Class of the server's `{error}` message, if any. */
    this.replyKind = detail.replyKind;
    /** @type {string | undefined} Command a `NOPERM` abort names, upper-case. */
    this.command = detail.command;
    /** @type {string | undefined} First key of that command in the request. */
    this.key = detail.key;
  }
}

/**
 * Creates a REST client.
 * @param {RedisClientOptions} options
 * @returns {RedisClient}
 */
export function createRedisClient(options) {
  const { endpoint, token } = options ?? /** @type {RedisClientOptions} */ ({});
  if (typeof endpoint !== 'string' || endpoint === '') throw new TypeError('endpoint is required');
  if (typeof token !== 'string' || token === '') throw new TypeError('token is required');
  const base = endpoint.replace(/\/+$/, '');
  const url = new URL(base);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('endpoint must be an http(s) URL');
  const doFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  /**
   * @param {'pipeline' | 'multi-exec'} path
   * @param {RedisCommand[]} commands
   * @returns {Promise<RedisReply[]>}
   */
  async function send(path, commands) {
    if (!Array.isArray(commands)) throw new TypeError('commands must be an array');
    if (commands.length === 0) return [];
    /** @type {Response} */
    let res;
    let text;
    try {
      res = await doFetch(`${base}/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(commands),
      });
      text = await res.text();
    } catch (err) {
      // The request may or may not have run: the reply is lost.
      throw new RedisRestError('network', `request to /${path} failed: ${errorText(err)}`);
    }
    const body = parseJson(text);
    const message = body !== null && typeof body === 'object' && !Array.isArray(body)
      && typeof (/** @type {{error?: unknown}} */ (body)).error === 'string'
      ? /** @type {{error: string}} */ (body).error : null;

    if (!res.ok) throw statusError(path, res.status, message, text, commands);
    if (message !== null && path === 'multi-exec') {
      // Some servers discard a transaction with a 2xx status; treat it like the 400.
      throw statusError(path, 400, message, text, commands);
    }
    if (!Array.isArray(body) || body.length !== commands.length) {
      throw new RedisRestError('bad-response',
        `/${path} returned ${Array.isArray(body) ? `${body.length} replies for ${commands.length} commands` : 'a body that is not a reply array'}`,
        res.status);
    }
    return body.map((item) => toReply(item, path, res.status));
  }

  return {
    pipeline: (commands) => send('pipeline', commands),
    multiExec: (commands) => send('multi-exec', commands),
  };
}

/** Provider limit messages, e.g. Upstash `ERR max daily request limit exceeded`. */
const QUOTA_RE = /limit exceeded|quota|too many requests/i;

/**
 * Builds the error for a non-2xx response (or a discarded 2xx transaction).
 * @param {'pipeline' | 'multi-exec'} path
 * @param {number} status
 * @param {string | null} message The server's `{error}` text, if the body had one.
 * @param {string} text Raw body.
 * @param {RedisCommand[]} commands
 * @returns {RedisRestError}
 */
function statusError(path, status, message, text, commands) {
  const replyKind = message === null ? undefined : classifyReplyError(message);
  const shown = message ?? (text.trim().slice(0, 200) || `HTTP ${status}`);
  const what = `/${path} HTTP ${status}: ${shown}`;
  if (status === 401 || status === 403) return new RedisRestError('auth', what, status, { replyKind });
  if (status === 429 || replyKind === 'quota' || replyKind === 'oom') {
    return new RedisRestError('rate-limit', what, status, { replyKind });
  }
  if (status === 404 || status === 405 || status === 501) {
    return new RedisRestError('unsupported', what, status, { replyKind });
  }
  if (path === 'multi-exec' && status === 400 && message !== null) {
    const culprit = replyKind === 'noperm' ? nopermCommand(message, commands) : undefined;
    return new RedisRestError('aborted', what, status, {
      replyKind,
      command: culprit ? String(culprit[0]).toUpperCase() : undefined,
      key: culprit && culprit.length > 1 ? String(culprit[1]) : undefined,
    });
  }
  return new RedisRestError('http', what, status, { replyKind });
}

/**
 * Finds the command a NOPERM message names (`... run the 'set' command ...`).
 * @param {string} message
 * @param {RedisCommand[]} commands
 * @returns {RedisCommand | undefined}
 */
function nopermCommand(message, commands) {
  const named = /'([^']+)' command/i.exec(message)?.[1]?.split('|')[0]?.toLowerCase();
  if (!named) return undefined;
  return commands.find((c) => String(c[0]).toLowerCase() === named) ?? [named];
}

/**
 * Converts one `{result}` / `{error}` item.
 * @param {unknown} item
 * @param {string} path
 * @param {number} status
 * @returns {RedisReply}
 */
function toReply(item, path, status) {
  if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
    const obj = /** @type {Record<string, unknown>} */ (item);
    if (typeof obj.error === 'string') {
      return { ok: false, error: { kind: classifyReplyError(obj.error), message: obj.error } };
    }
    if ('result' in obj && obj.error === undefined) {
      return { ok: true, value: /** @type {RedisValue} */ (obj.result ?? null) };
    }
  }
  throw new RedisRestError('bad-response', `/${path} returned a reply item that is neither {result} nor {error}`, status);
}

/**
 * @param {string} text
 * @returns {unknown} Parsed JSON, or undefined when it is not JSON.
 */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Classifies a reply error message by its prefix.
 * @param {string} message
 * @returns {ReplyErrorKind}
 */
export function classifyReplyError(message) {
  const text = String(message ?? '');
  const code = /^\s*(\S+)/.exec(text)?.[1]?.toUpperCase();
  if (code === 'WRONGTYPE') return 'wrongtype';
  if (code === 'OOM') return 'oom';
  if (code === 'NOPERM') return 'noperm';
  if (code === 'EXECABORT') return 'execabort';
  if (QUOTA_RE.test(text)) return 'quota';
  return 'other';
}

/**
 * Returns the value of an ok reply, or throws a {@link ReplyFailure} for an error reply.
 * @param {RedisReply} reply
 * @param {RedisCommand} command The command, for the error message.
 * @returns {RedisValue}
 */
export function unwrap(reply, command) {
  if (reply.ok) return reply.value;
  throw new ReplyFailure(reply.error, command);
}

/** An error reply raised by {@link unwrap}; carries the command and its first key. */
export class ReplyFailure extends Error {
  /**
   * @param {ReplyError} error
   * @param {RedisCommand} command
   */
  constructor(error, command) {
    super(error.message);
    this.name = 'ReplyFailure';
    /** @type {ReplyErrorKind} */
    this.kind = error.kind;
    /** @type {string} */
    this.command = String(command[0]);
    /** @type {string | undefined} */
    this.key = command.length > 1 ? String(command[1]) : undefined;
  }
}
