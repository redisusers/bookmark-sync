import { describe, it, expect } from 'vitest';
import {
  K, READ_RETRIES, ProtocolStop, claimPrefix, readMeta, createMeta, writeMeta, join, readHead, readSnapshot,
  readLatest, resolveEpoch, commit, settle, deleteSnapshots, registerDevice, listDevices, forgetDevice,
} from '../src/core/protocol.js';
import { buildMeta, serializeMeta, serializeEnvelope, hashTree, encodeEnvelope } from '../src/core/codec.js';
import { newKdfParams, deriveKey, makeCheck, snapshotCipher } from '../src/core/crypto.js';
import { RedisRestError } from '../src/core/redis-rest.js';
import { BOOKMARK_SYNC_COMMANDS } from './fakes/upstash.js';
import { P, EPOCH, gid, bm, tree, setup, context, plainEpoch, seedMeta, envelope, store } from './sync-helpers.js';

const T1 = tree({ toolbar: [bm('a', 'A')] });
const T2 = tree({ toolbar: [bm('a', 'A'), bm('b', 'B')] });

/**
 * Expects a ProtocolStop with `reason`.
 * @param {Promise<unknown>} promise
 * @param {string} reason
 * @returns {Promise<ProtocolStop>}
 */
async function expectStop(promise, reason) {
  const err = await promise.then(() => null, (e) => e);
  expect(err, `expected stop ${reason}`).toBeInstanceOf(ProtocolStop);
  expect(err.reason).toBe(reason);
  return /** @type {ProtocolStop} */ (err);
}

/**
 * Seeds meta and version 1 (`T1`), returning its envelope.
 * @param {ReturnType<typeof setup>['fake']} fake
 * @returns {Promise<import('../src/core/codec.js').Envelope>}
 */
async function seedV1(fake) {
  seedMeta(fake);
  const env = await envelope(T1, 1, '', { newEpoch: true });
  store(fake, env);
  return env;
}

/**
 * An envelope of `T2` at `v` from this device (devA).
 * @param {number} v
 * @param {string} parentHash
 * @returns {Promise<import('../src/core/codec.js').Envelope>}
 */
const own = (v, parentHash) => envelope(T2, v, parentHash, { dev: gid('devA'), ts: 5000 + v });

describe('prefix claim and meta', () => {
  it('claims a free prefix and refuses one that holds keys', async () => {
    const { fake, redis } = setup();
    const ctx = context(redis);
    expect(await claimPrefix(ctx)).toBe(true);
    fake.admin(['SET', `${P}snap:1`, 'x']);
    expect(await claimPrefix(ctx)).toBe(false);
    expect(fake.log.at(-1)).toMatchObject({ name: 'EXISTS', args: [`${P}head`, `${P}devices`, `${P}snap:1`] });
  });

  it('reads absent, foreign, update-needed and ok meta', async () => {
    const { fake, redis } = setup();
    const ctx = context(redis);
    expect(await readMeta(ctx)).toEqual({ state: 'absent' });
    fake.admin(['SET', `${P}meta`, 'not json']);
    expect((await readMeta(ctx)).state).toBe('foreign');
    fake.admin(['SET', `${P}meta`, JSON.stringify({ app: 'bookmark-sync', schema: 9, epoch: EPOCH, enc: 'none' })]);
    expect(await readMeta(ctx)).toEqual({ state: 'update-needed', schema: 9 });
    seedMeta(fake);
    expect(await readMeta(ctx)).toEqual({ state: 'ok', meta: plainEpoch().meta });
  });

  it('createMeta uses SET NX and re-reads when it loses', async () => {
    const { fake, redis } = setup();
    const ctx = context(redis);
    const mine = buildMeta({ epoch: EPOCH, enc: 'none' });
    expect(await createMeta(ctx, mine)).toEqual({ created: true, read: { state: 'ok', meta: mine } });
    const other = buildMeta({ epoch: '00000000-0000-4000-8000-000000000002', enc: 'none' });
    const res = await createMeta(ctx, other);
    expect(res).toEqual({ created: false, read: { state: 'ok', meta: mine } });
    await writeMeta(ctx, other);
    expect(fake.dump()[`${P}meta`]).toBe(serializeMeta(other));
  });
});

describe('join', () => {
  it('creates a new plain profile: GET meta, EXISTS, SET NX', async () => {
    const { fake, redis } = setup();
    const state = await join(context(redis), { enc: 'none', register: null });
    expect(state.meta.enc).toBe('none');
    expect(state.key).toBeNull();
    expect(fake.log.map((e) => e.name)).toEqual(['GET', 'EXISTS', 'SET']);
    expect(fake.dump()[`${P}meta`]).toBe(serializeMeta(state.meta));
  });

  it('stops with prefix-in-use for a foreign key or meta', async () => {
    const { fake, redis } = setup();
    fake.admin(['HSET', `${P}devices`, 'x', 'y']);
    await expectStop(join(context(redis), { enc: 'none', register: null }), 'prefix-in-use');
    expect(fake.type(`${P}meta`)).toBe('none');
    fake.admin(['SET', `${P}meta`, JSON.stringify({ app: 'other' })]);
    await expectStop(join(context(redis), { enc: 'none', register: null }), 'prefix-in-use');
  });

  it('stops with update-needed for an unknown schema and writes nothing', async () => {
    const { fake, redis } = setup();
    const meta = JSON.stringify({ app: 'bookmark-sync', schema: 2, epoch: EPOCH, enc: 'none' });
    fake.admin(['SET', `${P}meta`, meta]);
    await expectStop(join(context(redis), { enc: 'none', register: { name: 'x', kind: 'web', lastCommit: null } }), 'update-needed');
    expect(fake.log.every((e) => e.name === 'GET')).toBe(true);
    expect(fake.dump()[`${P}meta`]).toBe(meta);
  });

  it('registers when asked', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    await join(context(redis), { enc: 'none', register: { name: 'Laptop', kind: 'web', lastCommit: null } });
    expect(fake.dump()[`${P}devices`]).toEqual({ [gid('devA')]: JSON.stringify({ name: 'Laptop', kind: 'web', lastCommit: null }) });
  });

  it('creates an encrypted profile and refuses a wrong or missing passphrase', async () => {
    const { redis } = setup();
    const ctx = context(redis);
    const created = await join(ctx, { enc: 'aes-gcm', passphrase: 'right horse', register: null });
    expect(created.meta.enc).toBe('aes-gcm');
    expect(created.key).toBeTruthy();
    expect(created.seenEncrypted).toBe(true);
    await expectStop(join(ctx, { enc: 'none', register: null }), 'needs-passphrase');
    await expectStop(join(ctx, { enc: 'none', passphrase: 'wrong', register: null }), 'wrong-passphrase');
    const again = await join(ctx, { enc: 'none', passphrase: 'right horse', register: null });
    expect(again.meta).toEqual(created.meta);
  });
});

describe('reads', () => {
  it('parses the head score and treats a non-version score as foreign', async () => {
    const { fake, redis } = setup();
    const ctx = context(redis);
    expect(await readHead(ctx)).toBeNull();
    fake.admin(['ZADD', `${P}head`, 42, 'h']);
    expect(await readHead(ctx)).toBe(42);
    fake.admin(['ZADD', `${P}head`, 1.5, 'h']);
    await expectStop(readHead(ctx), 'prefix-in-use');
  });

  it('maps WRONGTYPE to prefix-in-use', async () => {
    const { fake, redis } = setup();
    fake.admin(['SET', `${P}head`, 'mine']);
    const stop = await expectStop(readHead(context(redis)), 'prefix-in-use');
    expect(stop.detail.key).toBe(`${P}head`);
  });

  it('reads and validates a snapshot; null when absent', async () => {
    const { fake, redis } = setup();
    await seedV1(fake);
    const ctx = context(redis);
    const res = await readSnapshot(ctx, 1, plainEpoch());
    expect(res?.snapshot.tree).toEqual(T1);
    expect(await readSnapshot(ctx, 2, plainEpoch())).toBeNull();
  });

  it('refuses a corrupted or mis-numbered snapshot', async () => {
    const { fake, redis } = setup();
    const env = await seedV1(fake);
    fake.admin(['SET', `${P}snap:2`, serializeEnvelope(env)]);
    await expectStop(readSnapshot(context(redis), 2, plainEpoch()), 'invalid-snapshot');
    fake.admin(['SET', `${P}snap:1`, serializeEnvelope({ ...env, hash: 'f'.repeat(64) })]);
    await expectStop(readSnapshot(context(redis), 1, plainEpoch()), 'invalid-snapshot');
    fake.admin(['SET', `${P}snap:1`, serializeEnvelope({ ...env, comp: /** @type {import('../src/core/codec.js').Comp} */ (/** @type {unknown} */ ('zstd')) })]);
    await expectStop(readSnapshot(context(redis), 1, plainEpoch()), 'update-needed');
  });

  it('refuses a plaintext snapshot in an encrypted epoch', async () => {
    const { fake, redis } = setup();
    await seedV1(fake);
    const kdf = newKdfParams();
    const key = await deriveKey('pw', kdf);
    const meta = buildMeta({ epoch: EPOCH, enc: 'aes-gcm', kdf, check: await makeCheck(key, P, EPOCH) });
    await expectStop(readSnapshot(context(redis), 1, { meta, key, seenEncrypted: true }), 'invalid-snapshot');
  });

  it('readLatest re-reads the head when the GET races pruning', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const v2 = await envelope(T2, 2, v1.hash);
    store(fake, v2);
    fake.clearLog();
    // The idle check saw head 1, but snap:1 was pruned meanwhile and the head is now 2.
    fake.admin(['DEL', `${P}snap:1`]);
    const res = await readLatest(context(redis), 1, plainEpoch(), { lastV: 0, baseHash: '' });
    expect(res?.snapshot.v).toBe(2);
    expect(fake.log.map((e) => e.name)).toEqual(['GET', 'ZSCORE', 'GET']);
  });

  it('readLatest gives up after the retries with backoff', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.admin(['ZADD', `${P}head`, 3, 'h']);
    await expectStop(readLatest(context(redis), 3, plainEpoch(), { lastV: 0, baseHash: '' }), 'backoff');
    expect(fake.commandCount()).toBe(1 + READ_RETRIES * 2);
  });

  it('readLatest returns null when the re-read head is nil', async () => {
    const { redis } = setup();
    expect(await readLatest(context(redis), 3, plainEpoch(), { lastV: 0, baseHash: '' })).toBeNull();
  });

  it('readLatest checks parentHash against base when v - 1 is lastV', async () => {
    const { fake, redis } = setup();
    await seedV1(fake);
    store(fake, await envelope(T2, 2, 'a'.repeat(64)));
    await expectStop(readLatest(context(redis), 2, plainEpoch(), { lastV: 1, baseHash: await hashTree(T1) }), 'invalid-snapshot');
    const ok = await readLatest(context(redis), 2, plainEpoch(), { lastV: 0, baseHash: '' });
    expect(ok?.snapshot.v).toBe(2);
  });
});

describe('epochs', () => {
  const E2 = '00000000-0000-4000-8000-000000000002';

  it('waits on an epoch neither meta nor the snapshot introduces', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    const env = await envelope(T1, 2, 'a'.repeat(64), { epoch: E2 });
    expect(await resolveEpoch(context(redis), env, plainEpoch(), {})).toEqual({ kind: 'wait' });
    store(fake, env);
    const stop = await expectStop(readSnapshot(context(redis), 2, plainEpoch()), 'pending-rekey');
    expect(stop.detail.waiting).toBe(true);
  });

  it('accepts a newEpoch and completes a crashed re-key by writing meta', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    store(fake, await envelope(T2, 2, '', { epoch: E2, newEpoch: true }));
    const res = await readSnapshot(context(redis), 2, plainEpoch());
    expect(res?.epoch.meta.epoch).toBe(E2);
    expect(JSON.parse(/** @type {string} */ (fake.dump()[`${P}meta`])).epoch).toBe(E2);
  });

  it('never moves meta back to an older epoch', async () => {
    const { fake, redis } = setup();
    const E3 = '00000000-0000-4000-8000-000000000003';
    seedMeta(fake, E3);
    store(fake, await envelope(T2, 2, '', { epoch: E2, newEpoch: true }));
    const res = await readSnapshot(context(redis), 2, plainEpoch());
    expect(res?.epoch.meta.epoch).toBe(E2);
    expect(JSON.parse(/** @type {string} */ (fake.dump()[`${P}meta`])).epoch).toBe(E3);
  });

  it('accepts an epoch meta names without writing meta', async () => {
    const { fake, redis } = setup();
    seedMeta(fake, E2);
    const env = await envelope(T2, 2, 'a'.repeat(64), { epoch: E2 });
    const d = await resolveEpoch(context(redis), env, plainEpoch(), {});
    expect(d).toMatchObject({ kind: 'accept', writeMeta: false });
  });

  it('asks before encryption is removed, and refuses a weak KDF', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    const kdf = newKdfParams();
    const key = await deriveKey('pw', kdf);
    const encrypted = { meta: buildMeta({ epoch: EPOCH, enc: 'aes-gcm', kdf, check: await makeCheck(key, P, EPOCH) }), key, seenEncrypted: true };
    const plainNext = await envelope(T2, 2, '', { epoch: E2, newEpoch: true });
    await expectStop(resolveEpoch(context(redis), plainNext, encrypted, {}), 'epoch-confirm');
    const ok = await resolveEpoch(context(redis), plainNext, encrypted, { confirmWeaken: true });
    expect(ok).toMatchObject({ kind: 'accept', writeMeta: true });

    const weak = { alg: 'PBKDF2-SHA256', iter: 1000, salt: kdf.salt };
    const weakEnv = { ...plainNext, enc: /** @type {const} */ ('aes-gcm'), iv: 'AAAAAAAAAAAAAAAA', newEpoch: { enc: /** @type {const} */ ('aes-gcm'), kdf: weak, check: { iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAA' } } };
    await expectStop(resolveEpoch(context(redis), weakEnv, plainEpoch(), { passphrase: 'pw' }), 'bad-kdf');
  });

  it('opens a new encrypted epoch with the passphrase or a cached key', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    const kdf = newKdfParams();
    const key = await deriveKey('new pw', kdf);
    const check = await makeCheck(key, P, E2);
    const env = await encodeEnvelope({
      tree: T2, v: 2, parentHash: '', epoch: E2, dev: gid('other'), ts: 1, enc: 'aes-gcm',
      cipher: snapshotCipher(key, P, E2, 2), newEpoch: { enc: 'aes-gcm', kdf, check },
    });
    store(fake, env);
    const ctx = context(redis);
    await expectStop(readSnapshot(ctx, 2, plainEpoch()), 'needs-passphrase');
    await expectStop(readSnapshot(ctx, 2, plainEpoch(), { passphrase: 'nope' }), 'wrong-passphrase');
    const saved = new Map();
    const res = await readSnapshot(ctx, 2, plainEpoch(), { passphrase: 'new pw', saveKey: async (e, k) => { saved.set(e, k); } });
    expect(res?.snapshot.tree).toEqual(T2);
    expect(saved.has(E2)).toBe(true);
    const cached = await readSnapshot(ctx, 2, plainEpoch(), { loadKey: async () => key });
    expect(cached?.epoch.seenEncrypted).toBe(true);
  });

  it('refuses an encrypted snapshot replayed under another version or prefix', async () => {
    const { fake, redis } = setup();
    const kdf = newKdfParams();
    const key = await deriveKey('pw', kdf);
    const meta = buildMeta({ epoch: EPOCH, enc: 'aes-gcm', kdf, check: await makeCheck(key, P, EPOCH) });
    fake.admin(['SET', `${P}meta`, serializeMeta(meta)]);
    const env = await encodeEnvelope({
      tree: T2, v: 2, parentHash: '', epoch: EPOCH, dev: gid('other'), ts: 1, enc: 'aes-gcm',
      cipher: snapshotCipher(key, P, EPOCH, 2), newEpoch: { enc: 'aes-gcm', kdf, check: meta.check },
    });
    const state = { meta, key, seenEncrypted: true };
    store(fake, env);
    expect((await readSnapshot(context(redis), 2, state))?.snapshot.tree).toEqual(T2);
    // Same bytes relabelled as version 3: the AAD no longer matches.
    store(fake, { ...env, v: 3, parent: 2 });
    await expectStop(readSnapshot(context(redis), 3, state), 'invalid-snapshot');
    // Same bytes under another prefix.
    fake.admin(['SET', 'copy:snap:2', serializeEnvelope(env)]);
    await expectStop(readSnapshot(context(redis, { prefix: 'copy:' }), 2, state), 'invalid-snapshot');
  });

  it('refuses another epoch while committing its own epoch change', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    store(fake, await envelope(T2, 2, '', { epoch: E2, newEpoch: true }));
    await expectStop(readSnapshot(context(redis), 2, plainEpoch(), { refuseNewEpoch: true }), 'rekey-conflict');
  });
});

describe('commit (multi-exec)', () => {
  it('wins version 1 with ZSCORE, SET NX, ZADD GT CH and no DEL', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    const env = await own(1, '');
    const out = await commit(context(redis), { rv: 0, rHash: '', envelope: env, epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'won', v: 1 });
    expect(fake.log.map((e) => e.name)).toEqual(['ZSCORE', 'SET', 'ZADD']);
    expect(fake.requestCount()).toEqual({ pipeline: 0, multiExec: 1 });
    expect(await readHead(context(redis))).toBe(1);
  });

  it('prunes snap:<v-K> when v > K', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    let prev = '';
    for (let v = 1; v <= K; v++) {
      const env = await envelope(T1, v, prev);
      store(fake, env);
      prev = env.hash;
    }
    const out = await commit(context(redis), { rv: K, rHash: prev, envelope: await own(K + 1, prev), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'won', v: K + 1 });
    expect(fake.log.at(-1)).toMatchObject({ name: 'DEL', args: [`${P}snap:1`] });
    expect(fake.type(`${P}snap:1`)).toBe('none');
    expect(fake.type(`${P}snap:2`)).toBe('string');
  });

  it('a stale device whose slot was pruned deletes its stray key and re-reads', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.admin(['ZADD', `${P}head`, 12, 'h']);
    const out = await commit(context(redis), { rv: 1, rHash: await hashTree(T1), envelope: await own(2, await hashTree(T1)), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'reread' });
    expect(fake.type(`${P}snap:2`)).toBe('none');
    expect(await readHead(context(redis))).toBe(12);
  });

  it('a loser below the window never adopts the stray in its slot', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.admin(['ZADD', `${P}head`, 15, 'h']);
    const stray = await envelope(T1, 2, 'b'.repeat(64));
    store(fake, stray, { head: false });
    const out = await commit(context(redis), { rv: 1, rHash: 'c'.repeat(64), envelope: await own(2, 'c'.repeat(64)), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'reread' });
    expect(fake.log.filter((e) => e.name === 'GET')).toHaveLength(0);
    expect(fake.dump()[`${P}snap:2`]).toBe(serializeEnvelope(stray));
  });

  it('a loser adopts a chained winner', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const winner = await envelope(tree({ other: [bm('w', 'W')] }), 2, v1.hash);
    store(fake, winner);
    const out = await commit(context(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() });
    expect(out.kind).toBe('adopt');
    expect(out.kind === 'adopt' && out.snapshot.envelope.hash).toBe(winner.hash);
  });

  it('a winner that does not chain onto Rv is a foreign slot, and nothing is deleted', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    store(fake, await envelope(T2, 2, 'd'.repeat(64)));
    const stop = await expectStop(commit(context(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() }), 'foreign-slot');
    expect(stop.detail.v).toBe(2);
    expect(fake.log.filter((e) => e.name === 'DEL')).toHaveLength(0);
    fake.admin(['SET', `${P}snap:2`, 'garbage']);
    await expectStop(commit(context(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() }), 'foreign-slot');
    expect(fake.dump()[`${P}snap:2`]).toBe('garbage');
  });

  it('a pruned winner means re-read', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const winner = await envelope(T2, 2, v1.hash);
    store(fake, winner);
    // The winner is pruned between the transaction and the GET.
    fake.after((req) => {
      if (req.endpoint === 'multi-exec') fake.admin(['DEL', `${P}snap:2`]);
    });
    const out = await commit(context(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'reread' });
  });

  it('WRONGTYPE: deletes its own key and stops with prefix-in-use', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.admin(['SET', `${P}head`, 'foreign']);
    await expectStop(commit(context(redis), { rv: 0, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() }), 'prefix-in-use');
    expect(fake.type(`${P}snap:1`)).toBe('none');
    expect(fake.dump()[`${P}head`]).toBe('foreign');
  });

  it('OOM is a backoff and leaves nothing behind', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.setOom(true);
    await expectStop(commit(context(redis), { rv: 0, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() }), 'backoff');
    expect(fake.type(`${P}snap:1`)).toBe('none');
  });

  it('a lost reply is reported, never re-sent', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.addFault({ kind: 'drop-reply' });
    const out = await commit(context(redis), { rv: 0, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'reply-lost' });
    expect(fake.requestCount().multiExec).toBe(1);
  });

  it('NOPERM in the transaction stops with the command named', async () => {
    const commands = BOOKMARK_SYNC_COMMANDS.filter((c) => c !== 'zadd');
    const { fake, redis } = setup({ users: [{ token: 't', commands, patterns: [`${P}*`] }] }, 't');
    seedMeta(fake);
    const stop = await expectStop(commit(context(redis), { rv: 0, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() }), 'noperm');
    expect(stop.detail.command).toBe('ZADD');
    expect(stop.message).toContain('ZADD');
    expect(fake.type(`${P}snap:1`)).toBe('none');
  });

  it('rethrows an unsupported /multi-exec so the caller can fall back', async () => {
    const { fake, redis } = setup({ endpoints: { multiExec: false } });
    seedMeta(fake);
    const err = await commit(context(redis), { rv: 0, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() }).catch((e) => e);
    expect(err).toBeInstanceOf(RedisRestError);
    expect(err.kind).toBe('unsupported');
  });

  it('rejects an envelope that is not at rv + 1', async () => {
    const { redis } = setup();
    await expect(commit(context(redis), { rv: 3, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() })).rejects.toThrow(RangeError);
  });
});

describe('commit (pipeline fallback)', () => {
  const pctx = (/** @type {import('../src/core/redis-rest.js').RedisClient} */ redis) => context(redis, { commitMode: 'pipeline' });

  it('wins in two pipeline requests', async () => {
    const { fake, redis } = setup({ endpoints: { multiExec: false } });
    seedMeta(fake);
    const out = await commit(pctx(redis), { rv: 0, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'won', v: 1 });
    expect(fake.requestCount()).toEqual({ pipeline: 2, multiExec: 0 });
    expect(fake.log.map((e) => e.name)).toEqual(['ZSCORE', 'SET', 'ZADD', 'ZSCORE']);
  });

  it('a loser sends no ZADD when the head already reached the winner', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    store(fake, await envelope(T2, 2, v1.hash));
    const out = await commit(pctx(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() });
    expect(out.kind).toBe('adopt');
    expect(fake.log.filter((e) => e.name === 'ZADD')).toHaveLength(0);
  });

  it('a loser repairs a lagging head after the chain check', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    // A pipeline writer stopped between its two steps: snap:2 is set, the head is still 1.
    store(fake, await envelope(T2, 2, v1.hash), { head: false });
    const out = await commit(pctx(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() });
    expect(out.kind).toBe('adopt');
    expect(await readHead(context(redis))).toBe(2);
  });

  it('does not repair the head for a slot that fails the chain check', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    store(fake, await envelope(T2, 2, 'e'.repeat(64)), { head: false });
    await expectStop(commit(pctx(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() }), 'foreign-slot');
    expect(await readHead(context(redis))).toBe(1);
  });

  it('a stale writer (head past an empty slot) deletes its key before step 2', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.admin(['ZADD', `${P}head`, 12, 'h']);
    const out = await commit(pctx(redis), { rv: 1, rHash: 'c'.repeat(64), envelope: await own(2, 'c'.repeat(64)), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'reread' });
    expect(fake.type(`${P}snap:2`)).toBe('none');
    expect(fake.log.filter((e) => e.name === 'ZADD')).toHaveLength(0);
  });

  /**
   * Runs `hook` right before this device's step 2 reaches the server.
   * @param {ReturnType<typeof setup>['fake']} fake
   * @param {() => unknown} hook
   */
  const beforeStep2 = (fake, hook) => {
    const off = fake.before(async (req) => {
      if (req.commands[0][0] === 'ZADD') {
        off();
        await hook();
      }
    });
  };

  it('ZADD = 0 because a multi-exec loser raised the head to v: won', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    beforeStep2(fake, () => fake.admin(['ZADD', `${P}head`, 'GT', 2, 'h']));
    const out = await commit(pctx(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'won', v: 2 });
  });

  it('ZADD = 0 because a later commit chained onto it: won, nothing deleted', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const mine = await own(2, v1.hash);
    const next = await envelope(T1, 3, mine.hash);
    beforeStep2(fake, () => store(fake, next));
    const out = await commit(pctx(redis), { rv: 1, rHash: v1.hash, envelope: mine, epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'won', v: 2 });
    expect(fake.type(`${P}snap:2`)).toBe('string');
  });

  it('ZADD = 0 with the head K past it and no successor: a stray', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    beforeStep2(fake, () => fake.admin(['ZADD', `${P}head`, 'GT', 2 + K, 'h']));
    const out = await commit(pctx(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'reread' });
    expect(fake.type(`${P}snap:2`)).toBe('none');
  });

  it('any other ZADD = 0 combination is an invariant break, deleting nothing', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    beforeStep2(fake, () => fake.admin(['ZADD', `${P}head`, 'GT', 5, 'h']));
    await expectStop(commit(pctx(redis), { rv: 1, rHash: v1.hash, envelope: await own(2, v1.hash), epoch: plainEpoch() }), 'invariant');
    expect(fake.type(`${P}snap:2`)).toBe('string');
  });

  it('a lost step-2 reply is reported as reply-lost', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    fake.addFault({ kind: 'drop-reply', match: (req) => req.commands[0][0] === 'ZADD' });
    const out = await commit(pctx(redis), { rv: 0, rHash: '', envelope: await own(1, ''), epoch: plainEpoch() });
    expect(out).toEqual({ kind: 'reply-lost' });
  });
});

describe('settle', () => {
  /**
   * @param {import('../src/core/codec.js').Envelope} env
   * @param {'multi-exec' | 'pipeline'} [mode]
   * @returns {import('../src/core/protocol.js').PendingCommit}
   */
  const pendingOf = (env, mode = 'multi-exec') => ({ v: env.v, hash: env.hash, ts: env.ts, mode });

  it('own snapshot inside the window that the head reached: won (2 commands)', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const mine = await own(2, v1.hash);
    store(fake, mine);
    fake.clearLog();
    expect(await settle(context(redis), pendingOf(mine))).toEqual({ kind: 'won', v: 2 });
    expect(fake.commandCount()).toBe(2);
  });

  it('own snapshot below the window: a stray, deleted', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const mine = await own(2, v1.hash);
    store(fake, mine);
    fake.admin(['ZADD', `${P}head`, 'GT', 2 + K, 'h']);
    expect(await settle(context(redis), pendingOf(mine))).toEqual({ kind: 'not-won' });
    expect(fake.type(`${P}snap:2`)).toBe('none');
  });

  it('absent, or another device\'s snapshot: not won, nothing deleted', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const mine = await own(2, v1.hash);
    expect(await settle(context(redis), pendingOf(mine))).toEqual({ kind: 'not-won' });
    const theirs = await envelope(T2, 2, v1.hash);
    store(fake, theirs);
    expect(await settle(context(redis), pendingOf(mine))).toEqual({ kind: 'not-won' });
    expect(fake.type(`${P}snap:2`)).toBe('string');
  });

  it('a transaction whose head never reached its snapshot: stray, deleted', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const mine = await own(2, v1.hash);
    store(fake, mine, { head: false });
    expect(await settle(context(redis), pendingOf(mine))).toEqual({ kind: 'not-won' });
    expect(fake.type(`${P}snap:2`)).toBe('none');
  });

  it('pipeline mode with only step 1 done: sends step 2 and wins', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const mine = await own(2, v1.hash);
    store(fake, mine, { head: false });
    expect(await settle(context(redis), pendingOf(mine, 'pipeline'))).toEqual({ kind: 'won', v: 2 });
    expect(await readHead(context(redis))).toBe(2);
  });

  it('a failed DEL throws, so the caller keeps pendingCommit', async () => {
    const { fake, redis } = setup();
    const v1 = await seedV1(fake);
    const mine = await own(2, v1.hash);
    store(fake, mine, { head: false });
    fake.addFault({ kind: 'fail-request', match: (req) => req.commands[0][0] === 'DEL' });
    await expectStop(settle(context(redis), pendingOf(mine)), 'backoff');
    expect(fake.type(`${P}snap:2`)).toBe('string');
  });
});

describe('snapshots and devices', () => {
  it('deleteSnapshots deletes computed keys and refuses versions below 1', async () => {
    const { fake, redis } = setup();
    fake.admin(['SET', `${P}snap:3`, 'x']);
    fake.admin(['SET', `${P}snap:4`, 'x']);
    await deleteSnapshots(context(redis), [3, 4]);
    expect(fake.dump()).toEqual({});
    await expect(deleteSnapshots(context(redis), [0])).rejects.toThrow(RangeError);
    fake.clearLog();
    await deleteSnapshots(context(redis), []);
    expect(fake.commandCount()).toBe(0);
  });

  it('registers, lists and forgets devices, skipping invalid entries', async () => {
    const { fake, redis } = setup();
    const ctx = context(redis);
    const entry = { name: 'Laptop', kind: 'firefox', lastCommit: { v: 3, ts: 9 } };
    await registerDevice(ctx, entry);
    fake.admin(['HSET', `${P}devices`, 'broken', 'not json']);
    const list = await listDevices(ctx);
    expect([...list]).toEqual([[gid('devA'), entry]]);
    await forgetDevice(ctx, gid('devA'));
    expect((await listDevices(ctx)).size).toBe(0);
  });
});
