/**
 * One sync run, shared by the extension and the web app: restart checks,
 * settle `pendingCommit`, idle check, pull, merge3, guard, commit with
 * retries, then hand `M` to the client's `apply` and advance `base` only
 * after it resolves.
 * @module core/session
 */

import { assertPrefix } from './keys.js';
import {
  newGid, newEpochId, hashTree, indexTree, encodeEnvelope, buildMeta,
} from './codec.js';
import { newKdfParams, isAcceptableKdf, deriveKey, makeCheck, verifyCheck, snapshotCipher } from './crypto.js';
import { RedisRestError } from './redis-rest.js';
import { merge3, reinsertNodes, restrictTree } from './merge3.js';
import { checkGuard, confirmedFor } from './guard.js';
import {
  K, PENDING_REKEY_POLLS, ProtocolStop, join, readHead, readLatest, commit, settle, writeMeta,
  deleteSnapshots, registerDevice,
} from './protocol.js';

/** @import { Tree, Meta, Enc, DeviceKind, NewEpoch } from './codec.js' */
/** @import { RedisClient, RedisCommand } from './redis-rest.js' */
/** @import { PendingCommit, CommitMode, StopReason, ProfileContext, EpochState, EpochOptions, Snapshot } from './protocol.js' */
/** @import { Conflict } from './merge3.js' */
/** @import { RemovalSummary } from './guard.js' */

/** Commit attempts per run before waiting for the next trigger. */
export const COMMIT_RETRIES = 5;

/**
 * A held guard trip, shown on the confirm screen.
 * @typedef {object} NeedsConfirm
 * @property {RemovalSummary[]} summary
 * @property {number} v Remote version the held merge was made against.
 * @property {number} ts When it tripped.
 */

/**
 * Session state, scoped by the client to one (endpoint, prefix) pair. Each
 * field is null / 0 / false when unset.
 * @typedef {object} SessionState
 * @property {string | null} deviceId 16 base64url characters, created once per scope.
 * @property {Meta | null} meta Cached meta of the accepted epoch.
 * @property {number} lastV Remote version `base` equals; 0 before the first sync.
 * @property {Tree | null} base The tree at `lastV` (the store may keep it gzipped).
 * @property {PendingCommit | null} pendingCommit
 * @property {NeedsConfirm | null} needsConfirm
 * @property {string[] | null} approved Approved removal root gids, consumed by the next run.
 * @property {boolean} dirty Local edits since the last complete run. Clients set it on edits;
 *   the session clears it when the idle check finds no change or `apply` reports `clean`.
 * @property {number} pendingRekeyPolls Consecutive polls that met an unintroduced epoch; reset on accept.
 */

/**
 * Durable store interface. Each `set` is durable when it resolves.
 * @typedef {object} SessionStore
 * @property {<F extends keyof SessionState>(field: F) => Promise<SessionState[F]>} get
 * @property {<F extends keyof SessionState>(field: F, value: SessionState[F]) => Promise<void>} set
 * @property {(base: Tree, lastV: number) => Promise<void>} setBase Writes `base` and `lastV`
 *   in one atomic write: a crash between two writes would leave `base` at a version
 *   `lastV` does not name, and the next run's chain check would stop for good.
 */

/**
 * Context for reading the working copy. The extension uses `base` and
 * `remote` as matching pools; the web app ignores them.
 * @typedef {object} ReadLocalContext
 * @property {Tree | null} base
 * @property {Tree | null} remote `R` when the run pulled one.
 * @property {boolean} firstSync True when matching must run against the whole of `remote`.
 */

/**
 * What the session tells `apply` about `M`.
 * @typedef {object} ApplyInfo
 * @property {number} v Version `M` becomes (`Rv + 1` after a win, else `Rv`).
 * @property {string} hash Hash of `M`.
 */

/**
 * What `apply` reports back.
 * @typedef {object} ApplyReport
 * @property {boolean} clean True when the working copy re-read after the apply equals
 *   `project(M)`; the session then clears `dirty`. False keeps `dirty` so edits made
 *   during the run sync next time.
 */

/**
 * What a client gives the session.
 * @typedef {object} SessionClient
 * @property {SessionStore} store
 * @property {RedisClient} redis
 * @property {string} prefix
 * @property {{name: string, kind: DeviceKind}} device For the registry entry.
 * @property {CommitMode} [commitMode] Defaults to `multi-exec`.
 * @property {<T>(fn: () => Promise<T>) => Promise<T>} withLock Runs `fn` under the client's lock (a Web Lock).
 * @property {(ctx: ReadLocalContext) => Promise<Tree>} readLocal Working copy as a canonical tree, gids assigned and persisted.
 * @property {(merged: Tree, info: ApplyInfo) => Promise<ApplyReport>} apply Resolves only when the working copy contains `M`; rejects to abort without advancing `base`.
 * @property {(tree: Tree) => Tree} [project] Drops nodes this client cannot hold; identity when absent.
 * @property {(epoch: string) => Promise<CryptoKey | null>} [loadKey] Cached key of an epoch (IndexedDB via `crypto.loadKey`).
 * @property {(epoch: string, key: CryptoKey) => Promise<void>} [saveKey] Caches a derived key.
 * @property {(conflicts: Conflict[]) => Promise<void>} [onConflicts] Conflict log sink.
 * @property {() => number} [now] Defaults to `Date.now`.
 */

/**
 * Requested epoch change (re-key, encryption on/off, re-seed).
 * @typedef {object} EpochChange
 * @property {Enc} enc
 * @property {string} [passphrase]
 * @property {boolean} [reseed] Re-seed after a flush, numbering from `lastV + 1`.
 * @property {boolean} [allowWeaken] The user explicitly confirmed removing the encryption of
 *   a profile this device has seen encrypted; without it such a change stops with
 *   `needs-passphrase`, so a plain re-seed never drops encryption by default.
 */

/**
 * @typedef {object} RunOptions
 * @property {'merge' | 'replace-local' | 'replace-remote'} [firstSync] Defaults to `merge`.
 * @property {Enc} [enc] Encryption for a new profile; defaults to `none`.
 * @property {string} [passphrase] Passphrase for an encrypted profile or a new epoch.
 * @property {boolean} [confirmWeaken] User confirmed an epoch that weakens encryption.
 * @property {EpochChange} [epochChange]
 */

/**
 * @typedef {object} RunResult
 * @property {'idle' | 'pulled' | 'pushed' | 'stopped'} status
 * @property {number} [v] Version the device is at after the run.
 * @property {StopReason} [stop] Set when `status` is `stopped`.
 * @property {string} [message]
 * @property {Record<string, unknown>} [detail]
 * @property {number} commands Commands sent in this run (for budget checks and the UI).
 * @property {CommitMode} [commitMode] Set when `/multi-exec` was refused and the run fell back
 *   to `pipeline`; the client should pass it as `commitMode` from now on.
 * @property {number[]} [staleVersions] After a won epoch change: the old-epoch versions still
 *   stored. The client deletes them with `deleteSnapshots` once the user confirms.
 */


/**
 * A remote version the run merges onto.
 * @typedef {object} Remote
 * @property {number} v
 * @property {Tree} tree
 * @property {string} hash
 * @property {string[] | undefined} confirmed
 */

/**
 * Runs one sync under `client.withLock`.
 * @param {SessionClient} client
 * @param {RunOptions} [opts]
 * @returns {Promise<RunResult>}
 */
export function runSession(client, opts = {}) {
  return client.withLock(() => runLocked(client, opts));
}

/**
 * Clears `pendingCommit`, `base`, `lastV`, `needsConfirm`, `approved` and
 * `meta`, before any remote command, when the endpoint or prefix changes.
 * @param {SessionStore} store
 * @returns {Promise<void>}
 */
export async function resetProfileState(store) {
  await store.set('pendingCommit', null);
  await store.set('base', null);
  await store.set('lastV', 0);
  await store.set('needsConfirm', null);
  await store.set('approved', null);
  await store.set('meta', null);
  await store.set('pendingRekeyPolls', 0);
}

/**
 * Records approval of the held guard trip: copies its removal roots into
 * `approved` and clears `needsConfirm`. The next run pulls and merges afresh.
 * @param {SessionStore} store
 * @returns {Promise<void>}
 */
export async function approveRemovals(store) {
  const held = await store.get('needsConfirm');
  if (!held) return;
  const approved = new Set(await store.get('approved') ?? []);
  for (const entry of held.summary) approved.add(entry.gid);
  await store.set('approved', [...approved].sort());
  await store.set('needsConfirm', null);
}

/**
 * Wraps the client to count every command sent.
 * @param {RedisClient} redis
 * @param {{n: number}} counter
 * @returns {RedisClient}
 */
function countingClient(redis, counter) {
  return {
    pipeline: (/** @type {RedisCommand[]} */ cmds) => {
      counter.n += cmds.length;
      return redis.pipeline(cmds);
    },
    multiExec: (/** @type {RedisCommand[]} */ cmds) => {
      counter.n += cmds.length;
      return redis.multiExec(cmds);
    },
  };
}

/**
 * The run, inside the lock: turns a {@link ProtocolStop} into a result.
 * @param {SessionClient} client
 * @param {RunOptions} opts
 * @returns {Promise<RunResult>}
 */
async function runLocked(client, opts) {
  assertPrefix(client.prefix);
  const { store } = client;
  const counter = { n: 0 };
  let deviceId = await store.get('deviceId');
  if (!deviceId) {
    deviceId = newGid();
    await store.set('deviceId', deviceId);
  }
  const initialMode = client.commitMode ?? 'multi-exec';
  /** @type {ProfileContext} */
  const ctx = { redis: countingClient(client.redis, counter), prefix: client.prefix, deviceId, commitMode: initialMode };
  /** @type {RunResult} */
  let result;
  try {
    result = { ...await sync(client, ctx, opts), commands: 0 };
  } catch (err) {
    const stop = err instanceof RedisRestError
      ? new ProtocolStop(err.kind === 'auth' ? 'auth' : 'backoff', err.message, { kind: err.kind, status: err.status })
      : err;
    if (!(stop instanceof ProtocolStop)) throw err;
    let detail = stop.detail;
    if (stop.reason === 'pending-rekey') {
      const polls = (await store.get('pendingRekeyPolls') ?? 0) + 1;
      await store.set('pendingRekeyPolls', polls);
      detail = { ...detail, polls, waiting: polls < PENDING_REKEY_POLLS };
    }
    result = { status: 'stopped', stop: stop.reason, message: stop.message, detail, commands: 0 };
  }
  result.commands = counter.n;
  if (ctx.commitMode !== initialMode) result.commitMode = ctx.commitMode;
  return result;
}

/**
 * Epoch state from cached meta: the cached key, or one derived from the passphrase.
 * @param {ProfileContext} ctx
 * @param {SessionClient} client
 * @param {Meta} meta
 * @param {string | undefined} passphrase
 * @returns {Promise<EpochState>}
 */
async function unlockCached(ctx, client, meta, passphrase) {
  if (meta.enc !== 'aes-gcm') return { meta, key: null, seenEncrypted: false };
  let key = client.loadKey ? await client.loadKey(meta.epoch) : null;
  if (!key) {
    if (!isAcceptableKdf(meta.kdf)) throw new ProtocolStop('bad-kdf', 'the key derivation is weaker than allowed');
    if (!passphrase) throw new ProtocolStop('needs-passphrase', 'this profile is encrypted: enter its passphrase', { epoch: meta.epoch });
    key = await deriveKey(passphrase, meta.kdf);
    if (!await verifyCheck(key, ctx.prefix, meta.epoch, /** @type {import('./codec.js').Check} */ (meta.check))) {
      throw new ProtocolStop('wrong-passphrase', 'the passphrase does not open this profile', { epoch: meta.epoch });
    }
    if (client.saveKey) await client.saveKey(meta.epoch, key);
  }
  return { meta, key, seenEncrypted: true };
}

/**
 * Builds the target epoch of a requested epoch change; caches its key first,
 * so a crash between the win and the meta write still opens the new head.
 * @param {ProfileContext} ctx
 * @param {SessionClient} client
 * @param {EpochChange} change
 * @param {EpochState} current
 * @returns {Promise<EpochState>}
 */
async function newEpochState(ctx, client, change, current) {
  if (change.enc !== 'aes-gcm' && current.seenEncrypted && !change.allowWeaken) {
    throw new ProtocolStop('needs-passphrase', 'this profile is encrypted: enter the passphrase to keep it encrypted, or confirm turning encryption off', { weaken: true });
  }
  const epoch = newEpochId();
  if (change.enc !== 'aes-gcm') return { meta: buildMeta({ epoch, enc: 'none' }), key: null, seenEncrypted: current.seenEncrypted };
  if (!change.passphrase) throw new ProtocolStop('needs-passphrase', 'choose a passphrase for the new epoch');
  const kdf = newKdfParams();
  const key = await deriveKey(change.passphrase, kdf);
  const meta = buildMeta({ epoch, enc: 'aes-gcm', kdf, check: await makeCheck(key, ctx.prefix, epoch) });
  if (client.saveKey) await client.saveKey(epoch, key);
  return { meta, key, seenEncrypted: true };
}

/**
 * @param {Snapshot} snapshot
 * @returns {Remote}
 */
function remoteOf(snapshot) {
  return { v: snapshot.v, tree: snapshot.tree, hash: snapshot.envelope.hash, confirmed: snapshot.envelope.confirmed };
}

/**
 * Gids present in `full` but not in `projected` (the unrepresentable nodes).
 * @param {Tree} full
 * @param {Tree} projected
 * @returns {Set<string>}
 */
function droppedGids(full, projected) {
  const kept = indexTree(projected);
  return new Set([...indexTree(full).keys()].filter((g) => !kept.has(g)));
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The run itself. Throws {@link ProtocolStop}.
 * @param {SessionClient} client
 * @param {ProfileContext} ctx
 * @param {RunOptions} opts
 * @returns {Promise<Omit<RunResult, 'commands'>>}
 */
async function sync(client, ctx, opts) {
  const { store } = client;
  const project = client.project ?? ((/** @type {Tree} */ t) => t);
  const now = client.now ?? Date.now;
  /** @type {EpochOptions} */
  const epochOptions = {
    passphrase: opts.passphrase, confirmWeaken: opts.confirmWeaken, loadKey: client.loadKey, saveKey: client.saveKey,
  };

  // Restart: settle a commit whose reply was lost, before anything else.
  const pending = await store.get('pendingCommit');
  if (pending) {
    await settle({ ...ctx, commitMode: pending.mode }, pending);
    await store.set('pendingCommit', null);
  }

  let base = await store.get('base');
  const firstSync = base === null;
  const lastV = firstSync ? 0 : (await store.get('lastV') ?? 0);
  const baseHash = base ? await hashTree(base) : '';
  const cachedMeta = await store.get('meta');
  /** @type {EpochState} */
  let epoch;
  if (cachedMeta) {
    epoch = await unlockCached(ctx, client, cachedMeta, opts.passphrase);
  } else {
    epoch = await join(ctx, { enc: opts.enc ?? 'none', passphrase: opts.passphrase, register: null });
    await store.set('meta', epoch.meta);
    if (epoch.key && client.saveKey) await client.saveKey(epoch.meta.epoch, epoch.key);
  }

  /**
   * Accepts the epoch a read resolved, persisting a changed meta.
   * @param {EpochState} next
   */
  const acceptEpoch = async (next) => {
    if (next.meta.epoch !== epoch.meta.epoch) await store.set('meta', next.meta);
    epoch = next;
  };

  // A. Idle check.
  const head = await readHead(ctx);
  const change = opts.epochChange;
  const flushed = lastV > 0 && (head === null || head < lastV);
  if (flushed && !change?.reseed) {
    throw new ProtocolStop('flushed', 'the database was flushed or swapped: re-seed or join', { head, lastV });
  }
  const approved = new Set(await store.get('approved') ?? []);
  /** @type {Tree | null} */
  let local = null;
  if (!firstSync && head === lastV && !change && approved.size === 0) {
    if (!await store.get('dirty')) return { status: 'idle', v: lastV };
    local = await client.readLocal({ base, remote: null, firstSync: false });
    if (await hashTree(local) === await hashTree(project(/** @type {Tree} */ (base)))) {
      await store.set('dirty', false);
      return { status: 'idle', v: lastV };
    }
  }

  // B1. Pull.
  /** @type {Remote | null} */
  let remote = null;
  if (flushed) {
    // Re-seed: clear the versions this device knows, then commit at lastV + 1.
    const versions = [];
    for (let v = Math.max(1, lastV - K + 1); v <= lastV; v++) versions.push(v);
    await deleteSnapshots(ctx, versions);
    remote = { v: lastV, tree: /** @type {Tree} */ (base), hash: baseHash, confirmed: undefined };
  } else if (head !== null && head > lastV) {
    const res = await readLatest(ctx, head, epoch, { lastV, baseHash }, epochOptions);
    if (res) {
      remote = remoteOf(res.snapshot);
      await acceptEpoch(res.epoch);
    } else if (lastV > 0) {
      throw new ProtocolStop('flushed', 'the head vanished while reading it', { lastV });
    }
  } else if (base) {
    remote = { v: lastV, tree: base, hash: baseHash, confirmed: undefined };
  }
  if (await store.get('pendingRekeyPolls')) await store.set('pendingRekeyPolls', 0);

  // B2. Local tree.
  /** @type {Tree | null} */
  let localFor = remote ? remote.tree : null;
  if (!local || firstSync) local = await client.readLocal({ base, remote: localFor, firstSync });

  const target = change ? await newEpochState(ctx, client, change, epoch) : null;
  const commitOptions = { ...epochOptions, refuseNewEpoch: !!target };
  const mode = opts.firstSync ?? 'merge';
  /** @type {number | null} */
  let won = null;
  /** @type {Tree} */
  let merged;
  for (let attempt = 0; ; attempt++) {
    if (firstSync && remote && localFor !== remote.tree) {
      // A lost empty-server commit: match the local tree against the winner.
      localFor = remote.tree;
      local = await client.readLocal({ base: null, remote: localFor, firstSync: true });
    }
    const L = /** @type {Tree} */ (local);

    // B3. Merge.
    /** @type {Conflict[]} */
    let conflicts = [];
    if (!remote) {
      merged = L;
    } else if (firstSync && mode === 'replace-local') {
      merged = remote.tree;
    } else if (firstSync && mode === 'replace-remote') {
      merged = L;
    } else {
      const projected = project(remote.tree);
      let B;
      if (firstSync) {
        const inRemote = indexTree(remote.tree);
        B = restrictTree(L, new Set([...indexTree(L).keys()].filter((g) => inRemote.has(g))));
      } else {
        B = project(/** @type {Tree} */ (base));
      }
      const res = merge3(B, L, projected);
      conflicts = res.conflicts;
      const dropped = droppedGids(remote.tree, projected);
      merged = dropped.size > 0 ? reinsertNodes(res.tree, remote.tree, dropped) : res.tree;
    }
    if (conflicts.length > 0 && client.onConflicts) await client.onConflicts(conflicts);

    // B4. Mass-delete guard.
    /** @type {string[] | undefined} */
    let confirmed;
    if (remote) {
      const guard = checkGuard({ local: L, remote: remote.tree, merged, approved, confirmed: remote.confirmed });
      if (guard.tripped) {
        await store.set('needsConfirm', { summary: guard.summary, v: remote.v, ts: now() });
        throw new ProtocolStop('needs-confirm', 'this sync would remove many bookmarks: confirm to continue', {
          removalRoots: guard.removalRoots, removedCount: guard.removedCount,
        });
      }
      if (approved.size > 0) {
        const list = confirmedFor(guard, approved);
        if (list.length > 0) confirmed = list;
      }
    }

    // C. Push, when M differs from R or an epoch change is due.
    const mergedHash = await hashTree(merged);
    if (remote && mergedHash === remote.hash && !target) break;
    if (attempt >= COMMIT_RETRIES) throw new ProtocolStop('backoff', 'other devices kept committing first; retrying later');
    if (attempt > 0) await sleep(Math.random() * 20 * attempt);

    const rv = remote?.v ?? 0;
    const v = rv + 1;
    const writing = target ?? epoch;
    const firstOfEpoch = !!target || rv === 0;
    const envelope = await encodeEnvelope({
      tree: merged,
      v,
      parentHash: firstOfEpoch ? '' : /** @type {Remote} */ (remote).hash,
      epoch: writing.meta.epoch,
      dev: ctx.deviceId,
      ts: now(),
      enc: writing.meta.enc,
      cipher: writing.key ? snapshotCipher(writing.key, ctx.prefix, writing.meta.epoch, v) : undefined,
      newEpoch: firstOfEpoch ? epochParams(writing.meta) : undefined,
      confirmed,
    });
    /** @type {PendingCommit} */
    let pc = { v, hash: envelope.hash, ts: envelope.ts, mode: ctx.commitMode };
    await store.set('pendingCommit', pc);
    const input = { rv, rHash: remote?.hash ?? '', envelope, epoch, epochOptions: commitOptions };
    let outcome;
    try {
      outcome = await commit(ctx, input);
    } catch (err) {
      if (!(err instanceof RedisRestError && err.kind === 'unsupported' && ctx.commitMode === 'multi-exec')) throw err;
      // `/multi-exec` refused (nothing ran): fall back to two pipelines, persisting the mode first.
      ctx.commitMode = 'pipeline';
      pc = { ...pc, mode: 'pipeline' };
      await store.set('pendingCommit', pc);
      outcome = await commit(ctx, input);
    }
    if (outcome.kind === 'reply-lost') {
      throw new ProtocolStop('backoff', 'the commit reply was lost; it is settled on the next run', { v });
    }
    await store.set('pendingCommit', null);
    if (outcome.kind === 'won') {
      won = outcome.v;
      await registerDevice(ctx, { name: client.device.name, kind: client.device.kind, lastCommit: { v: won, ts: envelope.ts } });
      break;
    }
    if (outcome.kind === 'adopt') {
      remote = remoteOf(outcome.snapshot);
      await acceptEpoch(outcome.epoch);
      continue;
    }
    // Stale: pull the head again and re-merge with the same base and L.
    const again = await readHead(ctx);
    const res = again === null ? null : await readLatest(ctx, again, epoch, { lastV, baseHash }, commitOptions);
    if (!res) throw new ProtocolStop('flushed', 'the head vanished during a commit', { lastV });
    remote = remoteOf(res.snapshot);
    await acceptEpoch(res.epoch);
  }

  /** @type {number[] | undefined} */
  let staleVersions;
  if (won !== null && target) {
    await writeMeta(ctx, target.meta);
    await store.set('meta', target.meta);
    epoch = target;
    staleVersions = [];
    for (let v = Math.max(1, won - K + 1); v < won; v++) staleVersions.push(v);
  }
  if (firstSync && won === null) {
    await registerDevice(ctx, { name: client.device.name, kind: client.device.kind, lastCommit: null });
  }

  // D. Apply, then advance base only after it resolves.
  const v = won ?? /** @type {Remote} */ (remote).v;
  const report = await client.apply(merged, { v, hash: await hashTree(merged) });
  await store.setBase(merged, v);
  if (report.clean) await store.set('dirty', false);
  if (await store.get('needsConfirm')) await store.set('needsConfirm', null);
  if (approved.size > 0) await store.set('approved', null);

  const status = won !== null ? 'pushed' : (firstSync || v !== lastV ? 'pulled' : 'idle');
  return staleVersions ? { status, v, staleVersions } : { status, v };
}

/**
 * The `newEpoch` parameters of an epoch's meta.
 * @param {Meta} meta
 * @returns {NewEpoch}
 */
function epochParams(meta) {
  return meta.enc === 'aes-gcm' ? { enc: meta.enc, kdf: meta.kdf, check: meta.check } : { enc: meta.enc };
}
