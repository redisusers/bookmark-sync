/**
 * The wire protocol: prefix claim, join and meta init, head read, snapshot
 * read with retries, commit at `Rv+1` (transaction or pipeline fallback),
 * settling a pending commit, epochs and epoch change, device registry.
 * Every key comes from `keys.js`; only {@link ALLOWED_COMMANDS} are sent.
 * @module core/protocol
 */

import { HEAD_MEMBER, metaKey, headKey, devicesKey, snapKey, parseVersion } from './keys.js';
import {
  ENCRYPTIONS, FormatError, buildMeta, parseMeta, serializeMeta, parseEnvelope, decodeEnvelope,
  serializeEnvelope, newEpochId, parseDeviceEntry, serializeDeviceEntry,
} from './codec.js';
import { newKdfParams, isAcceptableKdf, deriveKey, makeCheck, verifyCheck, snapshotCipher } from './crypto.js';
import { RedisRestError, ReplyFailure, unwrap } from './redis-rest.js';

/** @import { Tree, Meta, Envelope, DeviceEntry, Enc, NewEpoch, MetaParse } from './codec.js' */
/** @import { RedisClient, RedisCommand, RedisReply, RedisValue } from './redis-rest.js' */

/** Protocol constant: keep the last K versions; commit `v` deletes `snap:<v-K>` when `v > K`. */
export const K = 10;

/** Re-reads of the head when `GET snap:<H>` races pruning. */
export const READ_RETRIES = 3;

/** Polls a pending re-key is waited for before stopping to ask. */
export const PENDING_REKEY_POLLS = 3;

/**
 * Every command the core may send, lower case, as in the ACL allowlist
 * (`multi` and `exec` are used by the `/multi-exec` endpoint itself).
 */
export const ALLOWED_COMMANDS = Object.freeze([
  'get', 'set', 'del', 'exists', 'zscore', 'zadd', 'hset', 'hgetall', 'hdel', 'multi', 'exec', 'ping',
]);

/**
 * Commit transport. `multi-exec` is required; `pipeline` is the two-request fallback.
 * @typedef {'multi-exec' | 'pipeline'} CommitMode
 */

/**
 * @typedef {object} ProfileContext
 * @property {RedisClient} redis
 * @property {string} prefix Validated prefix `P`.
 * @property {string} deviceId
 * @property {CommitMode} commitMode
 */

/**
 * The epoch this client accepts, with its key.
 * @typedef {object} EpochState
 * @property {Meta} meta Cached meta naming the accepted epoch.
 * @property {CryptoKey | null} key Null when `meta.enc` is `none`.
 * @property {boolean} seenEncrypted True once this client has seen the profile encrypted.
 */

/**
 * Why a run stops and asks the user (or waits). Nothing is written after a stop.
 * - `prefix-in-use`: EXISTS > 0 on an absent meta, foreign meta, or WRONGTYPE.
 * - `update-needed`: unknown `schema`, `comp` or `enc`.
 * - `flushed`: nil head or `H < lastV` while `lastV > 0`.
 * - `noperm`: NOPERM reply; `detail` has the command and key.
 * - `auth`: HTTP 401.
 * - `needs-passphrase` / `wrong-passphrase`: encrypted profile without a usable key.
 * - `epoch-confirm`: an epoch change weakened or removed encryption.
 * - `bad-kdf`: KDF below the minimums or another alg.
 * - `pending-rekey`: an epoch neither meta nor the snapshot introduces; `detail.waiting`
 *   is true while the session still waits (fewer than 3 polls), false once it asks.
 * - `rekey-conflict`: another re-key won.
 * - `foreign-slot`: `snap:<v>` fails the chain check; `detail.v` may be offered for DEL.
 * - `invalid-snapshot`: reader validation or hash failure.
 * - `invariant`: a pipeline-fallback combination that breaks an invariant.
 * - `needs-confirm`: the mass-delete guard tripped.
 * - `roots-changed`: a pinned root vanished or its `syncing` flipped (client-reported).
 * - `backoff`: rate limit, quota, OOM or network; retry later.
 * @typedef {'prefix-in-use' | 'update-needed' | 'flushed' | 'noperm' | 'auth' | 'needs-passphrase' | 'wrong-passphrase' | 'epoch-confirm' | 'bad-kdf' | 'pending-rekey' | 'rekey-conflict' | 'foreign-slot' | 'invalid-snapshot' | 'invariant' | 'needs-confirm' | 'roots-changed' | 'no-access' | 'backoff'} StopReason
 */

/** Thrown by protocol functions for any {@link StopReason}; the session turns it into a result. */
export class ProtocolStop extends Error {
  /**
   * @param {StopReason} reason
   * @param {string} message
   * @param {Record<string, unknown>} [detail]
   */
  constructor(reason, message, detail = {}) {
    super(message);
    this.name = 'ProtocolStop';
    /** @type {StopReason} */
    this.reason = reason;
    /** @type {Record<string, unknown>} */
    this.detail = detail;
  }
}

/**
 * @typedef {{state: 'absent'} | MetaParse} MetaRead
 */

/**
 * User input and key cache the epoch rules may need, passed down to every read
 * that can meet a new epoch.
 * @typedef {object} EpochOptions
 * @property {string} [passphrase] Passphrase for a new encrypted epoch.
 * @property {boolean} [confirmWeaken] User confirmed an epoch that weakens or removes encryption.
 * @property {(epoch: string) => Promise<CryptoKey | null>} [loadKey] Cached key of an epoch, tried before the passphrase.
 * @property {(epoch: string, key: CryptoKey) => Promise<void>} [saveKey] Caches a key derived for a new epoch.
 * @property {boolean} [refuseNewEpoch] Set while this device commits its own epoch change: a
 *   snapshot in any other epoch stops with `rekey-conflict` instead of being resolved.
 */

/**
 * @typedef {object} JoinOptions
 * @property {Enc} enc Encryption wanted when the profile is new.
 * @property {string} [passphrase] Required for an encrypted profile.
 * @property {DeviceEntry | null} register Entry to HSET, or null when this first sync will commit.
 */

/**
 * A remote snapshot that passed reader validation.
 * @typedef {object} Snapshot
 * @property {number} v
 * @property {Envelope} envelope
 * @property {Tree} tree
 */

/**
 * The commit a device persists as `pendingCommit` before sending.
 * @typedef {object} PendingCommit
 * @property {number} v `Rv + 1`.
 * @property {string} hash Envelope hash.
 * @property {number} ts Envelope ts.
 * @property {CommitMode} mode Transport used, so settling knows whether step 2 may be missing.
 */

/**
 * @typedef {object} CommitInput
 * @property {number} rv Version of the remote snapshot merged onto (0 for none).
 * @property {string} rHash Hash of that snapshot (`""` when `rv` is 0).
 * @property {Envelope} envelope Envelope of version `rv + 1`.
 * @property {EpochState} epoch Accepted epoch, to validate a winner's snapshot.
 * @property {EpochOptions} [epochOptions] For a winner in a new epoch.
 */

/**
 * Result of {@link commit}.
 * - `won`: the head is at `v` with this envelope.
 * - `adopt`: SET lost inside the window; `snapshot` is the winner at `v` (chain-checked) to
 *   re-merge onto, and `epoch` the epoch state accepted while reading it.
 * - `reread`: stale (slot pruned or a stray in it), or the winner was pruned; pull the head again.
 * - `reply-lost`: no reply; settle `pendingCommit` before anything else.
 * @typedef {{kind: 'won', v: number} | {kind: 'adopt', snapshot: Snapshot, epoch: EpochState} | {kind: 'reread'} | {kind: 'reply-lost'}} CommitOutcome
 */

/**
 * Result of {@link settle}. Every DEL it called for has succeeded when it returns.
 * @typedef {{kind: 'won', v: number} | {kind: 'not-won'}} SettleOutcome
 */

/**
 * Result of {@link resolveEpoch} for an envelope whose epoch differs from the accepted one.
 * - `accept`: new state; `writeMeta` is true when meta still names the superseded epoch (or is missing).
 * - `wait`: a pending re-key; retry at the next poll.
 * @typedef {{kind: 'accept', epoch: EpochState, writeMeta: boolean} | {kind: 'wait'}} EpochDecision
 */

// ---------------------------------------------------------------------------
// Transport helpers (module-private)

/**
 * Maps a transport or reply error to a {@link ProtocolStop}; returns other errors unchanged.
 * @param {unknown} err
 * @returns {unknown}
 */
function toStop(err) {
  if (err instanceof ProtocolStop) return err;
  if (err instanceof ReplyFailure) return replyStop(err.kind, err.message, err.command, err.key);
  if (err instanceof RedisRestError) {
    if (err.kind === 'auth') return new ProtocolStop('auth', 'the REST token was refused', { status: err.status });
    if (err.replyKind === 'noperm') return replyStop('noperm', err.message, err.command, err.key);
    if (err.replyKind === 'wrongtype') return replyStop('wrongtype', err.message, err.command, err.key);
    return new ProtocolStop('backoff', err.message, { kind: err.kind, status: err.status, replyKind: err.replyKind });
  }
  return err;
}

/**
 * @param {string} kind Reply error kind.
 * @param {string} message
 * @param {string} [command]
 * @param {string} [key]
 * @returns {ProtocolStop}
 */
function replyStop(kind, message, command, key) {
  const detail = { command: command?.toUpperCase(), key, message };
  if (kind === 'noperm') {
    return new ProtocolStop('noperm', `the token is not allowed to run ${detail.command ?? 'a command'} on ${key ?? 'a key'}`, detail);
  }
  if (kind === 'wrongtype') return new ProtocolStop('prefix-in-use', `prefix in use: ${key ?? 'a key'} holds another type`, detail);
  return new ProtocolStop('backoff', message, { ...detail, replyKind: kind });
}

/**
 * Sends commands; request-level errors become stops, except a lost reply
 * (`network`) when `keepNetwork` is set, which is rethrown as is.
 * @param {ProfileContext} ctx
 * @param {RedisCommand[]} commands
 * @param {{mode?: CommitMode, keepNetwork?: boolean}} [opts]
 * @returns {Promise<RedisReply[]>}
 */
async function request(ctx, commands, opts = {}) {
  try {
    return opts.mode === 'multi-exec' ? await ctx.redis.multiExec(commands) : await ctx.redis.pipeline(commands);
  } catch (err) {
    if (err instanceof RedisRestError && err.kind === 'network' && opts.keepNetwork) throw err;
    if (err instanceof RedisRestError && err.kind === 'unsupported' && opts.mode === 'multi-exec') throw err;
    throw toStop(err);
  }
}

/**
 * Unwraps every reply; the first error reply becomes a stop.
 * @param {RedisReply[]} replies
 * @param {RedisCommand[]} commands
 * @returns {RedisValue[]}
 */
function values(replies, commands) {
  try {
    return replies.map((r, i) => unwrap(r, commands[i]));
  } catch (err) {
    throw toStop(err);
  }
}

/**
 * Sends commands through `/pipeline` and unwraps every reply.
 * @param {ProfileContext} ctx
 * @param {RedisCommand[]} commands
 * @returns {Promise<RedisValue[]>}
 */
async function run(ctx, commands) {
  return values(await request(ctx, commands), commands);
}

/**
 * Parses a ZSCORE reply. Null when there is no head; a score that is not a
 * version means the key is not ours.
 * @param {ProfileContext} ctx
 * @param {RedisValue} value
 * @returns {number | null}
 */
function parseHead(ctx, value) {
  if (value === null) return null;
  const v = parseVersion(String(value));
  if (v === null) {
    throw new ProtocolStop('prefix-in-use', `prefix in use: ${headKey(ctx.prefix)} has score ${String(value)}`, { key: headKey(ctx.prefix) });
  }
  return v;
}

/**
 * @param {ProfileContext} ctx
 * @returns {RedisCommand}
 */
const zscoreCmd = (ctx) => ['ZSCORE', headKey(ctx.prefix), HEAD_MEMBER];

/**
 * @param {ProfileContext} ctx
 * @param {number} v
 * @returns {RedisCommand}
 */
const zaddCmd = (ctx, v) => ['ZADD', headKey(ctx.prefix), 'GT', 'CH', v, HEAD_MEMBER];

/**
 * Converts a FormatError to a stop: unknown schema/comp/enc is "update
 * needed", anything else an invalid snapshot. Other errors pass through.
 * @param {unknown} err
 * @param {number} v
 * @returns {unknown}
 */
function formatStop(err, v) {
  if (!(err instanceof FormatError)) return err;
  if (err.code === 'unknown-schema' || err.code === 'unknown-comp' || err.code === 'unknown-enc') {
    return new ProtocolStop('update-needed', `update needed: ${err.message}`, { v, code: err.code });
  }
  return new ProtocolStop('invalid-snapshot', `snapshot ${v} failed validation: ${err.message}`, { v, code: err.code });
}

/**
 * Gets a key for an encrypted epoch: the cached key when it opens `check`,
 * else one derived from the passphrase. Throws a stop when neither works.
 * @param {ProfileContext} ctx
 * @param {string} epoch
 * @param {NewEpoch} params
 * @param {EpochOptions} opts
 * @returns {Promise<CryptoKey>}
 */
async function unlockEpoch(ctx, epoch, params, opts) {
  if (!isAcceptableKdf(params.kdf)) throw new ProtocolStop('bad-kdf', 'the key derivation is weaker than allowed', { epoch });
  const check = /** @type {import('./codec.js').Check} */ (params.check);
  const cached = opts.loadKey ? await opts.loadKey(epoch) : null;
  if (cached && await verifyCheck(cached, ctx.prefix, epoch, check)) return cached;
  if (!opts.passphrase) throw new ProtocolStop('needs-passphrase', 'this profile is encrypted: enter its passphrase', { epoch });
  const key = await deriveKey(opts.passphrase, params.kdf);
  if (!await verifyCheck(key, ctx.prefix, epoch, check)) {
    throw new ProtocolStop('wrong-passphrase', 'the passphrase does not open this profile', { epoch });
  }
  if (opts.saveKey) await opts.saveKey(epoch, key);
  return key;
}

// ---------------------------------------------------------------------------
// Meta and join

/**
 * `EXISTS <P>head <P>devices <P>snap:1`; true when the prefix is free.
 * @param {ProfileContext} ctx
 * @returns {Promise<boolean>}
 */
export async function claimPrefix(ctx) {
  const p = ctx.prefix;
  const [count] = await run(ctx, [['EXISTS', headKey(p), devicesKey(p), snapKey(p, 1)]]);
  return count === 0;
}

/**
 * `GET <P>meta`, parsed.
 * @param {ProfileContext} ctx
 * @returns {Promise<MetaRead>}
 */
export async function readMeta(ctx) {
  const [value] = await run(ctx, [['GET', metaKey(ctx.prefix)]]);
  if (value === null) return { state: 'absent' };
  return parseMeta(/** @type {string} */ (value));
}

/**
 * `SET <P>meta <json> NX`; on a lost SET, GETs the meta again.
 * @param {ProfileContext} ctx
 * @param {Meta} meta
 * @returns {Promise<{created: boolean, read: MetaRead}>}
 */
export async function createMeta(ctx, meta) {
  const [reply] = await run(ctx, [['SET', metaKey(ctx.prefix), serializeMeta(meta), 'NX']]);
  if (reply === 'OK') return { created: true, read: { state: 'ok', meta } };
  return { created: false, read: await readMeta(ctx) };
}

/**
 * Plain `SET <P>meta`, only to record a won epoch change.
 * @param {ProfileContext} ctx
 * @param {Meta} meta
 * @returns {Promise<void>}
 */
export async function writeMeta(ctx, meta) {
  await run(ctx, [['SET', metaKey(ctx.prefix), serializeMeta(meta)]]);
}

/**
 * Stops unless the meta read is usable.
 * @param {MetaRead} read
 * @returns {Meta}
 */
function usableMeta(read) {
  if (read.state === 'foreign') throw new ProtocolStop('prefix-in-use', 'prefix in use: the meta key belongs to something else');
  if (read.state === 'update-needed') {
    throw new ProtocolStop('update-needed', `update needed: schema ${read.schema}`, { schema: read.schema });
  }
  if (read.state === 'absent') throw new ProtocolStop('flushed', 'the profile meta is missing');
  if (!ENCRYPTIONS.includes(read.meta.enc)) throw new ProtocolStop('update-needed', `update needed: enc ${read.meta.enc}`);
  return read.meta;
}

/**
 * Join: GET meta; when absent claim the prefix and create meta; refuse an
 * unknown schema or a foreign meta; derive the key and verify `check`;
 * register when `opts.register` is set. Throws {@link ProtocolStop}.
 * @param {ProfileContext} ctx
 * @param {JoinOptions} opts
 * @returns {Promise<EpochState>}
 */
export async function join(ctx, opts) {
  let read = await readMeta(ctx);
  /** @type {CryptoKey | null} */
  let key = null;
  if (read.state === 'absent') {
    if (!await claimPrefix(ctx)) throw new ProtocolStop('prefix-in-use', 'prefix in use: it already holds keys');
    const epoch = newEpochId();
    /** @type {Meta} */
    let meta;
    if (opts.enc === 'aes-gcm') {
      if (!opts.passphrase) throw new ProtocolStop('needs-passphrase', 'choose a passphrase for the new encrypted profile');
      const kdf = newKdfParams();
      key = await deriveKey(opts.passphrase, kdf);
      meta = buildMeta({ epoch, enc: 'aes-gcm', kdf, check: await makeCheck(key, ctx.prefix, epoch) });
    } else {
      meta = buildMeta({ epoch, enc: 'none' });
    }
    const created = await createMeta(ctx, meta);
    if (!created.created) key = null;
    read = created.read;
  }
  const meta = usableMeta(read);
  if (meta.enc === 'aes-gcm' && !key) key = await unlockEpoch(ctx, meta.epoch, meta, { passphrase: opts.passphrase });
  if (opts.register) await registerDevice(ctx, opts.register);
  return { meta, key, seenEncrypted: meta.enc === 'aes-gcm' };
}

// ---------------------------------------------------------------------------
// Reads

/**
 * `ZSCORE <P>head h`, parsed from its string score; null when no commits yet.
 * @param {ProfileContext} ctx
 * @returns {Promise<number | null>}
 */
export async function readHead(ctx) {
  const [value] = await run(ctx, [zscoreCmd(ctx)]);
  return parseHead(ctx, value);
}

/**
 * Validates and decodes envelope JSON read from `snap:<v>`, resolving an
 * epoch change and completing a crashed re-key's meta write.
 * @param {ProfileContext} ctx
 * @param {number} v
 * @param {string} json
 * @param {EpochState} epoch
 * @param {EpochOptions} opts
 * @returns {Promise<{snapshot: Snapshot, epoch: EpochState}>}
 */
async function openSnapshot(ctx, v, json, epoch, opts) {
  /** @type {Envelope} */
  let envelope;
  try {
    envelope = parseEnvelope(json, v);
  } catch (err) {
    throw formatStop(err, v);
  }
  let state = epoch;
  let metaToWrite = null;
  if (envelope.epoch !== epoch.meta.epoch) {
    if (opts.refuseNewEpoch) {
      throw new ProtocolStop('rekey-conflict', 'another device changed the profile epoch first', { v, epoch: envelope.epoch });
    }
    const decision = await resolveEpoch(ctx, envelope, epoch, opts);
    if (decision.kind === 'wait') {
      throw new ProtocolStop('pending-rekey', 'another device is changing the profile epoch', { v, epoch: envelope.epoch, waiting: true });
    }
    state = decision.epoch;
    if (decision.writeMeta) metaToWrite = state.meta;
  }
  if (envelope.schema !== state.meta.schema || envelope.enc !== state.meta.enc) {
    throw new ProtocolStop('invalid-snapshot', `snapshot ${v} does not match its epoch's encryption`, { v });
  }
  /** @type {import('./codec.js').Cipher | undefined} */
  let cipher;
  if (envelope.enc === 'aes-gcm') {
    if (!state.key) throw new ProtocolStop('needs-passphrase', 'this profile is encrypted: enter its passphrase', { epoch: envelope.epoch });
    cipher = snapshotCipher(state.key, ctx.prefix, envelope.epoch, v);
  }
  /** @type {Tree} */
  let tree;
  try {
    tree = await decodeEnvelope(envelope, cipher);
  } catch (err) {
    throw formatStop(err, v);
  }
  if (metaToWrite) await writeMeta(ctx, metaToWrite);
  return { snapshot: { v, envelope, tree }, epoch: state };
}

/**
 * GETs and validates `snap:<v>`; null when the key is absent. Epoch changes
 * go through {@link resolveEpoch}. Throws {@link ProtocolStop}.
 * @param {ProfileContext} ctx
 * @param {number} v
 * @param {EpochState} epoch
 * @param {EpochOptions} [epochOptions]
 * @returns {Promise<{snapshot: Snapshot, epoch: EpochState} | null>}
 */
export async function readSnapshot(ctx, v, epoch, epochOptions = {}) {
  const [json] = await run(ctx, [['GET', snapKey(ctx.prefix, v)]]);
  if (json === null) return null;
  return openSnapshot(ctx, v, /** @type {string} */ (json), epoch, epochOptions);
}

/**
 * GETs the snapshot at `head` (already read by the idle check, so no extra
 * ZSCORE), and on a nil GET re-reads the head and retries, up to
 * {@link READ_RETRIES} times. Applies the chain check against `lastV` and
 * `baseHash` when `v - 1 === lastV` in the same epoch. Throws {@link ProtocolStop}.
 * @param {ProfileContext} ctx
 * @param {number} head Head version from the idle check.
 * @param {EpochState} epoch
 * @param {{lastV: number, baseHash: string}} chain
 * @param {EpochOptions} [epochOptions]
 * @returns {Promise<{snapshot: Snapshot, epoch: EpochState} | null>} Null when a re-read head is nil.
 */
export async function readLatest(ctx, head, epoch, chain, epochOptions = {}) {
  let h = head;
  for (let attempt = 0; ; attempt++) {
    const res = await readSnapshot(ctx, h, epoch, epochOptions);
    if (res) {
      const env = res.snapshot.envelope;
      if (chain.lastV > 0 && env.v - 1 === chain.lastV && env.epoch === epoch.meta.epoch && env.parentHash !== chain.baseHash) {
        throw new ProtocolStop('invalid-snapshot', `snapshot ${env.v} does not follow version ${chain.lastV} this device holds`, { v: env.v });
      }
      return res;
    }
    if (attempt >= READ_RETRIES) break;
    const next = await readHead(ctx);
    if (next === null) return null;
    h = next;
  }
  throw new ProtocolStop('backoff', 'the head kept moving while reading it', { v: h });
}

/**
 * True when `params` weakens or removes the encryption of `current`.
 * @param {EpochState} current
 * @param {NewEpoch} params
 * @returns {boolean}
 */
function weakens(current, params) {
  if (!current.seenEncrypted) return false;
  if (params.enc !== 'aes-gcm') return true;
  const old = current.meta.kdf;
  return !!old && !!params.kdf && params.kdf.iter < old.iter;
}

/**
 * Epoch rules: re-GET meta, accept when meta names the epoch or the envelope
 * carries `newEpoch` with it (verifying `check`), refuse weak KDFs, ask before
 * weakening encryption, otherwise wait as a pending re-key. Throws {@link ProtocolStop}.
 * @param {ProfileContext} ctx
 * @param {Envelope} envelope
 * @param {EpochState} current
 * @param {EpochOptions} opts
 * @returns {Promise<EpochDecision>}
 */
export async function resolveEpoch(ctx, envelope, current, opts = {}) {
  const read = await readMeta(ctx);
  if (read.state === 'foreign' || read.state === 'update-needed') usableMeta(read);
  /** @type {NewEpoch} */
  let params;
  let writeMetaFlag;
  if (read.state === 'ok' && read.meta.epoch === envelope.epoch) {
    params = read.meta;
    writeMetaFlag = false;
  } else if (envelope.newEpoch) {
    params = envelope.newEpoch;
    // Complete a crashed re-key only when meta still names the epoch this one
    // supersedes (or is missing); never move meta back from a newer epoch.
    writeMetaFlag = read.state === 'absent' || (read.state === 'ok' && read.meta.epoch === current.meta.epoch);
  } else {
    return { kind: 'wait' };
  }
  if (!ENCRYPTIONS.includes(params.enc)) throw new ProtocolStop('update-needed', `update needed: enc ${params.enc}`);
  if (params.enc === 'aes-gcm' && !isAcceptableKdf(params.kdf)) {
    throw new ProtocolStop('bad-kdf', 'the new epoch uses a key derivation weaker than allowed', { epoch: envelope.epoch });
  }
  if (weakens(current, params) && !opts.confirmWeaken) {
    throw new ProtocolStop('epoch-confirm', 'the profile encryption was weakened or removed: confirm to continue', {
      epoch: envelope.epoch, enc: params.enc,
    });
  }
  const key = params.enc === 'aes-gcm' ? await unlockEpoch(ctx, envelope.epoch, params, opts) : null;
  const meta = buildMeta({ epoch: envelope.epoch, enc: params.enc, kdf: params.kdf, check: params.check });
  return {
    kind: 'accept',
    epoch: { meta, key, seenEncrypted: current.seenEncrypted || params.enc === 'aes-gcm' },
    writeMeta: writeMetaFlag,
  };
}

// ---------------------------------------------------------------------------
// Commit and settle

/**
 * `DEL <P>snap:<v>` of this device's own stray key.
 * @param {ProfileContext} ctx
 * @param {number} v
 * @returns {Promise<void>}
 */
async function delOwn(ctx, v) {
  await run(ctx, [['DEL', snapKey(ctx.prefix, v)]]);
}

/**
 * True when `snap:<v+1>` exists and chains onto version `v` with `hash`.
 * @param {ProfileContext} ctx
 * @param {number} v
 * @param {string} hash
 * @returns {Promise<boolean>}
 */
async function successorLinks(ctx, v, hash) {
  const [json] = await run(ctx, [['GET', snapKey(ctx.prefix, v + 1)]]);
  if (json === null) return false;
  try {
    const next = parseEnvelope(/** @type {string} */ (json), v + 1);
    return next.parent === v && next.parentHash === hash;
  } catch {
    return false;
  }
}

/**
 * Pipeline step 2 and its judgement: `ZADD GT CH`, `ZSCORE`, and `DEL v-K`.
 * A network error propagates as is (the caller treats it as a lost reply).
 * @param {ProfileContext} ctx
 * @param {number} v
 * @param {string} hash Hash of this device's snapshot at `v`.
 * @returns {Promise<'won' | 'stray'>}
 */
async function pipelineStep2(ctx, v, hash) {
  /** @type {RedisCommand[]} */
  const cmds = [zaddCmd(ctx, v), zscoreCmd(ctx)];
  if (v > K) cmds.push(['DEL', snapKey(ctx.prefix, v - K)]);
  const [added, score] = values(await request(ctx, cmds, { keepNetwork: true }), cmds);
  if (added === 1) return 'won';
  const after = parseHead(ctx, score) ?? 0;
  if (after === v) return 'won';
  if (await successorLinks(ctx, v, hash)) return 'won';
  if (after >= v + K) {
    await delOwn(ctx, v);
    return 'stray';
  }
  throw new ProtocolStop('invariant', `commit ${v}: the head is at ${after} and nothing chains onto this commit`, { v, head: after });
}

/**
 * The SET-nil rule: a stray below the window is skipped, otherwise the slot
 * holds version `v`, which must chain onto `rv`. Repairs a lagging head.
 * @param {ProfileContext} ctx
 * @param {CommitInput} input
 * @param {number} headBefore
 * @param {boolean} repairHead Send `ZADD GT CH` when `headBefore < v` (the transaction already did it otherwise).
 * @returns {Promise<CommitOutcome>}
 */
async function adoptWinner(ctx, input, headBefore, repairHead) {
  const v = input.rv + 1;
  if (v <= headBefore - K) return { kind: 'reread' };
  const [json] = await run(ctx, [['GET', snapKey(ctx.prefix, v)]]);
  if (json === null) return { kind: 'reread' };
  /** @type {{snapshot: Snapshot, epoch: EpochState}} */
  let res;
  try {
    res = await openSnapshot(ctx, v, /** @type {string} */ (json), input.epoch, input.epochOptions ?? {});
  } catch (err) {
    if (err instanceof ProtocolStop && err.reason === 'invalid-snapshot') {
      throw new ProtocolStop('foreign-slot', `${snapKey(ctx.prefix, v)} holds data that is not a valid next version`, { v });
    }
    throw err;
  }
  const env = res.snapshot.envelope;
  const chained = env.parentHash === input.rHash || (!!env.newEpoch && env.parentHash === '');
  if (!chained) {
    throw new ProtocolStop('foreign-slot', `${snapKey(ctx.prefix, v)} does not follow version ${input.rv}`, { v });
  }
  if (repairHead && headBefore < v) await run(ctx, [zaddCmd(ctx, v)]);
  return { kind: 'adopt', snapshot: res.snapshot, epoch: res.epoch };
}

/**
 * Commits `input.envelope` at `rv + 1` by `ctx.commitMode`, applying the
 * outcome rules (won, stale slot, stray, adopt, error, reply lost) and the
 * pipeline-fallback head repair. Deletes its own stray key when the rules say
 * so. Throws {@link ProtocolStop} for foreign data, invariant breaks, NOPERM,
 * WRONGTYPE and backoff errors. The caller persists `pendingCommit` first.
 * In `multi-exec` mode a `RedisRestError` of kind `unsupported` is rethrown
 * as is (nothing ran), so the caller can switch to `pipeline` and re-persist
 * `pendingCommit.mode` before retrying.
 * @param {ProfileContext} ctx
 * @param {CommitInput} input
 * @returns {Promise<CommitOutcome>}
 */
export async function commit(ctx, input) {
  const v = input.rv + 1;
  if (input.envelope.v !== v) throw new RangeError(`envelope v ${input.envelope.v} is not rv + 1 = ${v}`);
  const snap = snapKey(ctx.prefix, v);
  /** @type {RedisCommand} */
  const setCmd = ['SET', snap, serializeEnvelope(input.envelope), 'NX'];
  try {
    return ctx.commitMode === 'pipeline' ? await commitPipeline(ctx, input, setCmd) : await commitTransaction(ctx, input, setCmd);
  } catch (err) {
    if (err instanceof RedisRestError && err.kind === 'network') return { kind: 'reply-lost' };
    throw err;
  }
}

/**
 * `/multi-exec`: ZSCORE, SET NX, ZADD GT CH, DEL v-K.
 * @param {ProfileContext} ctx
 * @param {CommitInput} input
 * @param {RedisCommand} setCmd
 * @returns {Promise<CommitOutcome>}
 */
async function commitTransaction(ctx, input, setCmd) {
  const v = input.rv + 1;
  /** @type {RedisCommand[]} */
  const cmds = [zscoreCmd(ctx), setCmd, zaddCmd(ctx, v)];
  if (v > K) cmds.push(['DEL', snapKey(ctx.prefix, v - K)]);
  const replies = await request(ctx, cmds, { mode: 'multi-exec', keepNetwork: true });
  const setOk = replies[1].ok && replies[1].value === 'OK';
  const failed = replies.findIndex((r) => !r.ok);
  if (failed !== -1) {
    if (setOk) await delOwn(ctx, v);
    values(replies, cmds);
  }
  const [score, set, added] = values(replies, cmds);
  const headBefore = parseHead(ctx, score) ?? 0;
  if (set === 'OK') {
    if (added === 1) return { kind: 'won', v };
    await delOwn(ctx, v);
    return { kind: 'reread' };
  }
  return adoptWinner(ctx, input, headBefore, false);
}

/**
 * Two `/pipeline` requests: (ZSCORE, SET NX), then (ZADD GT CH, ZSCORE, DEL v-K).
 * @param {ProfileContext} ctx
 * @param {CommitInput} input
 * @param {RedisCommand} setCmd
 * @returns {Promise<CommitOutcome>}
 */
async function commitPipeline(ctx, input, setCmd) {
  const v = input.rv + 1;
  /** @type {RedisCommand[]} */
  const cmds = [zscoreCmd(ctx), setCmd];
  const replies = await request(ctx, cmds, { keepNetwork: true });
  const setOk = replies[1].ok && replies[1].value === 'OK';
  if (!replies[0].ok && setOk) await delOwn(ctx, v);
  const [score, set] = values(replies, cmds);
  const headBefore = parseHead(ctx, score) ?? 0;
  if (set !== 'OK') return adoptWinner(ctx, input, headBefore, true);
  if (headBefore >= v) {
    // The slot was empty while the head had passed it: pruned, so this device is stale.
    await delOwn(ctx, v);
    return { kind: 'reread' };
  }
  const outcome = await pipelineStep2(ctx, v, input.envelope.hash);
  return outcome === 'won' ? { kind: 'won', v } : { kind: 'reread' };
}

/**
 * Settles a pending commit with `ZSCORE` + `GET snap:<v>` (and pipeline step
 * 2 when needed), deleting a stray key before returning. Never re-sends the commit.
 * @param {ProfileContext} ctx
 * @param {PendingCommit} pending
 * @returns {Promise<SettleOutcome>}
 */
export async function settle(ctx, pending) {
  const { v } = pending;
  const [score, json] = await run(ctx, [zscoreCmd(ctx), ['GET', snapKey(ctx.prefix, v)]]);
  const head = parseHead(ctx, score) ?? 0;
  if (json === null || !isOwn(/** @type {string} */ (json), ctx, pending)) return { kind: 'not-won' };
  if (head >= v && v > head - K) return { kind: 'won', v };
  if (head < v && pending.mode === 'pipeline') {
    let outcome;
    try {
      outcome = await pipelineStep2(ctx, v, pending.hash);
    } catch (err) {
      throw err instanceof RedisRestError ? toStop(err) : err;
    }
    return outcome === 'won' ? { kind: 'won', v } : { kind: 'not-won' };
  }
  // Below the window (pruning would have removed it), or a transaction whose
  // head never reached it: a stray.
  await delOwn(ctx, v);
  return { kind: 'not-won' };
}

/**
 * True when the envelope JSON is this device's pending commit (`hash`, `dev` and `ts` equal).
 * @param {string} json
 * @param {ProfileContext} ctx
 * @param {PendingCommit} pending
 * @returns {boolean}
 */
function isOwn(json, ctx, pending) {
  try {
    const env = parseEnvelope(json, pending.v);
    return env.hash === pending.hash && env.dev === ctx.deviceId && env.ts === pending.ts;
  } catch {
    return false;
  }
}

/**
 * `DEL <P>snap:<v>` for each listed version (each ≥ 1), by computed key.
 * Used for epoch-change cleanup, re-seed and a confirmed foreign slot.
 * @param {ProfileContext} ctx
 * @param {number[]} versions
 * @returns {Promise<void>}
 */
export async function deleteSnapshots(ctx, versions) {
  const cmds = versions.map((v) => /** @type {RedisCommand} */ (['DEL', snapKey(ctx.prefix, v)]));
  if (cmds.length > 0) await run(ctx, cmds);
}

// ---------------------------------------------------------------------------
// Device registry

/**
 * `HSET <P>devices <ctx.deviceId> <json>`.
 * @param {ProfileContext} ctx
 * @param {DeviceEntry} entry
 * @returns {Promise<void>}
 */
export async function registerDevice(ctx, entry) {
  await run(ctx, [['HSET', devicesKey(ctx.prefix), ctx.deviceId, serializeDeviceEntry(entry)]]);
}

/**
 * `HGETALL <P>devices`; invalid entries are skipped.
 * @param {ProfileContext} ctx
 * @returns {Promise<Map<string, DeviceEntry>>}
 */
export async function listDevices(ctx) {
  const [reply] = await run(ctx, [['HGETALL', devicesKey(ctx.prefix)]]);
  /** @type {[string, unknown][]} */
  let pairs = [];
  if (Array.isArray(reply)) {
    for (let i = 0; i + 1 < reply.length; i += 2) pairs.push([String(reply[i]), reply[i + 1]]);
  } else if (reply !== null && typeof reply === 'object') {
    pairs = Object.entries(reply);
  }
  /** @type {Map<string, DeviceEntry>} */
  const out = new Map();
  for (const [id, json] of pairs) {
    const entry = parseDeviceEntry(/** @type {string} */ (json));
    if (entry) out.set(id, entry);
  }
  return out;
}

/**
 * `HDEL <P>devices <deviceId>`.
 * @param {ProfileContext} ctx
 * @param {string} deviceId
 * @returns {Promise<void>}
 */
export async function forgetDevice(ctx, deviceId) {
  await run(ctx, [['HDEL', devicesKey(ctx.prefix), deviceId]]);
}
