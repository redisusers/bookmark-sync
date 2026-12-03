import { describe, it, expect } from 'vitest';
import { resetProfileState, approveRemovals, COMMIT_RETRIES } from '../src/core/session.js';
import { K, PENDING_REKEY_POLLS, readHead } from '../src/core/protocol.js';
import { dropNodes } from '../src/core/merge3.js';
import { indexTree, parseMeta, parseEnvelope, hashTree, emptyTree } from '../src/core/codec.js';
import { BOOKMARK_SYNC_COMMANDS } from './fakes/upstash.js';
import { P, gid, bm, folder, sep, tree, setup, context, envelope, store, seedMeta, device } from './sync-helpers.js';

const T0 = tree({ toolbar: [bm('a', 'A'), folder('f', 'F', [bm('b', 'B')])], other: [bm('c', 'C')] });

/**
 * Meta currently stored in the fake.
 * @param {ReturnType<typeof setup>['fake']} fake
 * @returns {import('../src/core/codec.js').Meta}
 */
const storedMeta = (fake) => {
  const read = parseMeta(/** @type {string} */ (fake.dump()[`${P}meta`]));
  if (read.state !== 'ok') throw new Error('no meta');
  return read.meta;
};

/**
 * Envelope currently stored at `snap:<v>`.
 * @param {ReturnType<typeof setup>['fake']} fake
 * @param {number} v
 * @returns {import('../src/core/codec.js').Envelope}
 */
const storedEnvelope = (fake, v) => parseEnvelope(/** @type {string} */ (fake.dump()[`${P}snap:${v}`]), v);

/**
 * Two devices on one database: A creates the profile with T0, B joins empty.
 * @returns {Promise<{fake: ReturnType<typeof setup>['fake'], redis: ReturnType<typeof setup>['redis'], a: ReturnType<typeof device>, b: ReturnType<typeof device>}>}
 */
async function twoDevices() {
  const { fake, redis } = setup();
  const a = device(redis, { name: 'A', initial: T0 });
  const b = device(redis, { name: 'B' });
  expect((await a.run()).status).toBe('pushed');
  expect((await b.run()).status).toBe('pulled');
  fake.clearLog();
  return { fake, redis, a, b };
}

describe('first sync', () => {
  it('a new profile costs 8 commands and commits version 1', async () => {
    const { fake, redis } = setup();
    const a = device(redis, { name: 'A', initial: T0 });
    const res = await a.run();
    expect(res).toMatchObject({ status: 'pushed', v: 1, commands: 8 });
    expect(fake.log.map((e) => e.name)).toEqual(['GET', 'EXISTS', 'SET', 'ZSCORE', 'ZSCORE', 'SET', 'ZADD', 'HSET']);
    expect(a.state.lastV).toBe(1);
    expect(a.state.base).toEqual(T0);
    expect(a.state.pendingCommit).toBeNull();
    const env = storedEnvelope(fake, 1);
    expect(env.parentHash).toBe('');
    expect(env.newEpoch).toEqual({ enc: 'none' });
    expect(env.dev).toBe(a.state.deviceId);
    const devices = /** @type {Record<string, string>} */ (fake.dump()[`${P}devices`]);
    expect(JSON.parse(devices[a.state.deviceId])).toEqual({ name: 'A', kind: 'web', lastCommit: { v: 1, ts: env.ts } });
  });

  it('a joining device with nothing to push costs 4 commands and registers once', async () => {
    const { fake, redis } = setup();
    await device(redis, { initial: T0 }).run();
    fake.clearLog();
    const b = device(redis, { name: 'B' });
    const res = await b.run();
    expect(res).toMatchObject({ status: 'pulled', v: 1, commands: 4 });
    expect(fake.log.map((e) => e.name)).toEqual(['GET', 'ZSCORE', 'GET', 'HSET']);
    expect(b.working).toEqual(T0);
    const entry = JSON.parse(/** @type {Record<string, string>} */ (fake.dump()[`${P}devices`])[b.state.deviceId]);
    expect(entry).toEqual({ name: 'B', kind: 'web', lastCommit: null });
  });

  it('merge mode unions both sides and commits Rv + 1', async () => {
    const { fake, redis } = setup();
    await device(redis, { initial: T0 }).run();
    const b = device(redis, { initial: tree({ mobile: [bm('m', 'M')] }) });
    const res = await b.run();
    expect(res).toMatchObject({ status: 'pushed', v: 2 });
    const expected = tree({ ...T0.roots, mobile: [bm('m', 'M')] });
    expect(b.working).toEqual(expected);
    expect(storedEnvelope(fake, 2).parentHash).toBe(storedEnvelope(fake, 1).hash);
  });

  it('replace-local takes the remote tree, replace-remote commits the local one', async () => {
    const { fake, redis } = setup();
    await device(redis, { initial: tree({ other: [bm('x', 'X')] }) }).run();
    const b = device(redis, { initial: tree({ other: [bm('y', 'Y')] }) });
    expect((await b.run({ firstSync: 'replace-local' })).status).toBe('pulled');
    expect(b.working).toEqual(tree({ other: [bm('x', 'X')] }));
    const c = device(redis, { initial: tree({ other: [bm('z', 'Z')] }) });
    expect((await c.run({ firstSync: 'replace-remote' })).status).toBe('pushed');
    expect(storedEnvelope(fake, 2).hash).toBe(await hashTree(tree({ other: [bm('z', 'Z')] })));
  });

  it('a lost empty-server race re-reads the local tree against the winner', async () => {
    const { fake, redis } = setup();
    const a = device(redis, { name: 'A', initial: T0 });
    const b = device(redis, { name: 'B', initial: tree({ mobile: [bm('m', 'M')] }) });
    // A commits v1 after B saw an empty server and before B's own commit of v1 reaches the server.
    let raced = false;
    fake.before(async (req) => {
      if (!raced && req.endpoint === 'multi-exec') {
        raced = true;
        expect(await a.run()).toMatchObject({ status: 'pushed', v: 1 });
      }
    });
    const res = await b.run();
    expect(res).toMatchObject({ status: 'pushed', v: 2 });
    expect(b.working).toEqual(tree({ ...T0.roots, mobile: [bm('m', 'M')] }));
    expect(storedEnvelope(fake, 2).parentHash).toBe(storedEnvelope(fake, 1).hash);
  });
});

describe('idle and loop avoidance', () => {
  it('an idle poll costs exactly 1 command and writes nothing', async () => {
    const { fake, a, b } = await twoDevices();
    expect(await a.run()).toEqual({ status: 'idle', v: 1, commands: 1 });
    expect(await b.run()).toEqual({ status: 'idle', v: 1, commands: 1 });
    expect(fake.log.map((e) => e.name)).toEqual(['ZSCORE', 'ZSCORE']);
  });

  it('after an apply the next run issues 1 command, even when dirty', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.other.push(bm('n', 'N')));
    await a.run();
    await b.run();
    fake.clearLog();
    b.state.dirty = true; // events fired by the apply
    expect(await b.run()).toEqual({ status: 'idle', v: 2, commands: 1 });
    expect(b.state.dirty).toBe(false);
  });

  it('a change costs ZSCORE + commit + HSET on the origin and ZSCORE + GET elsewhere', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.other.push(bm('n', 'N')));
    expect(await a.run()).toMatchObject({ status: 'pushed', v: 2, commands: 5 });
    fake.clearLog();
    expect(await b.run()).toMatchObject({ status: 'pulled', v: 2, commands: 2 });
    expect(b.working).toEqual(a.working);
  });

  it('commits past K also delete snap:<v-K>', async () => {
    const { fake, a } = await twoDevices();
    for (let i = 0; i < K; i++) {
      a.edit((r) => r.mobile.push(bm(`k${i}`, `K${i}`)));
      await a.run();
    }
    expect(a.state.lastV).toBe(K + 1);
    expect(fake.type(`${P}snap:1`)).toBe('none');
    expect(fake.type(`${P}snap:2`)).toBe('string');
  });
});

describe('concurrent commits', () => {
  it('a device never commits v + 2 without merging v + 1 (lost-update regression)', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.toolbar.push(bm('fromA', 'from A')));
    b.edit((r) => r.mobile.push(bm('fromB', 'from B')));
    // B commits v2 right after A read the head (1).
    const off = fake.after(async (req) => {
      if (req.commands.length === 1 && req.commands[0][0] === 'ZSCORE') {
        off();
        await b.run();
      }
    });
    const res = await a.run();
    expect(res).toMatchObject({ status: 'pushed', v: 3 });
    const v3 = storedEnvelope(fake, 3);
    expect(v3.parentHash).toBe(storedEnvelope(fake, 2).hash);
    const gids = indexTree(a.working);
    expect(gids.has(gid('fromA'))).toBe(true);
    expect(gids.has(gid('fromB'))).toBe(true);
    await b.run();
    expect(b.working).toEqual(a.working);
  });

  it('a stale device whose Rv + 1 slot was pruned deletes its stray key and re-pulls', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.toolbar.push(bm('fromA', 'from A')));
    // Right after A's idle check saw head 1, B commits K + 1 versions, pruning snap:2.
    const off = fake.after(async (req) => {
      if (req.commands.length === 1 && req.commands[0][0] === 'ZSCORE') {
        off();
        for (let i = 0; i <= K; i++) {
          b.edit((r) => r.mobile.push(bm(`b${i}`, `B${i}`)));
          await b.run();
        }
      }
    });
    const res = await a.run();
    expect(res).toMatchObject({ status: 'pushed', v: K + 3 });
    const zadds = fake.log.filter((e) => e.user === 'default' && e.name === 'ZADD' && e.args.includes('2'));
    expect(zadds.some((e) => /** @type {{result: unknown}} */ (e.reply).result === 0)).toBe(true);
    expect(fake.type(`${P}snap:2`)).toBe('none');
    expect(indexTree(a.working).has(gid('fromA'))).toBe(true);
    expect(indexTree(a.working).has(gid(`b${K}`))).toBe(true);
    await b.run();
    expect(b.working).toEqual(a.working);
  });

  it('a crash before the stray DEL keeps pendingCommit; the next run deletes the stray', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.toolbar.push(bm('fromA', 'from A')));
    const off = fake.after(async (req) => {
      if (req.commands.length === 1 && req.commands[0][0] === 'ZSCORE') {
        off();
        for (let i = 0; i <= K; i++) {
          b.edit((r) => r.mobile.push(bm(`b${i}`, `B${i}`)));
          await b.run();
        }
      }
    });
    fake.addFault({ kind: 'fail-request', match: (req) => req.commands.length === 1 && req.commands[0][0] === 'DEL' && req.commands[0][1] === `${P}snap:2` });
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(a.state.pendingCommit).toMatchObject({ v: 2 });
    expect(fake.type(`${P}snap:2`)).toBe('string');
    expect(await a.run()).toMatchObject({ status: 'pushed', v: K + 3 });
    expect(fake.type(`${P}snap:2`)).toBe('none');
    expect(a.state.pendingCommit).toBeNull();
  });

  it('stops with backoff after the commit retries, leaving no pendingCommit', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.toolbar.push(bm('fromA', 'from A')));
    let n = 0;
    let busy = false;
    // B commits first before every one of A's commit attempts.
    fake.before(async (req) => {
      if (req.endpoint === 'multi-exec' && n < COMMIT_RETRIES + 1 && !busy) {
        n++;
        busy = true;
        b.edit((r) => r.mobile.push(bm(`b${n}`, `B${n}`)));
        await b.run();
        busy = false;
      }
    });
    const res = await a.run();
    expect(res).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(a.state.pendingCommit).toBeNull();
    expect(a.state.lastV).toBe(1);
  });
});

describe('lost replies, crashes and settling', () => {
  it('a lost commit reply is settled on the next run as won (2 commands)', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.other.push(bm('n', 'N')));
    fake.addFault({ kind: 'drop-reply', match: (req) => req.endpoint === 'multi-exec' });
    const lost = await a.run();
    expect(lost).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(a.state.pendingCommit).toMatchObject({ v: 2, mode: 'multi-exec' });
    expect(a.state.lastV).toBe(1);
    fake.clearLog();
    const res = await a.run();
    expect(fake.log.slice(0, 2).map((e) => e.name)).toEqual(['ZSCORE', 'GET']);
    expect(res).toMatchObject({ status: 'pulled', v: 2 });
    expect(a.state.pendingCommit).toBeNull();
    // No duplicate commit: the head stays at the settled version.
    expect(await readHead(context(a.client.redis))).toBe(2);
    await b.run();
    expect(b.working).toEqual(a.working);
  });

  it('a lost reply that never executed is settled as not won and committed again', async () => {
    const { fake, a } = await twoDevices();
    a.edit((r) => r.other.push(bm('n', 'N')));
    fake.addFault({ kind: 'fail-request', match: (req) => req.endpoint === 'multi-exec' });
    await a.run();
    expect(a.state.pendingCommit).not.toBeNull();
    const res = await a.run();
    expect(res).toMatchObject({ status: 'pushed', v: 2 });
    expect(indexTree(a.working).has(gid('n'))).toBe(true);
  });

  it('a crash before the registry write leaves sync unaffected', async () => {
    const { fake, a, b } = await twoDevices();
    a.edit((r) => r.other.push(bm('n', 'N')));
    fake.addFault({ kind: 'fail-request', match: (req) => req.commands[0][0] === 'HSET' });
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(a.state.pendingCommit).toBeNull();
    expect(await a.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(await b.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(b.working).toEqual(a.working);
  });

  it('a failed apply does not advance base; the rerun converges', async () => {
    const { a, b } = await twoDevices();
    a.edit((r) => r.other.push(bm('n', 'N')));
    await a.run();
    b.failApply(true);
    await expect(b.run()).rejects.toThrow('apply failed');
    expect(b.state.lastV).toBe(1);
    b.failApply(false);
    expect(await b.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(b.working).toEqual(a.working);
  });
});

describe('pipeline fallback', () => {
  it('falls back when /multi-exec is refused and reports the mode', async () => {
    const { fake, redis } = setup({ endpoints: { multiExec: false } });
    const a = device(redis, { initial: T0 });
    const res = await a.run();
    expect(res).toMatchObject({ status: 'pushed', v: 1, commitMode: 'pipeline' });
    expect(fake.requestCount().multiExec).toBe(0);
    const b = device(redis, { initial: tree({ mobile: [bm('m', 'M')] }), commitMode: 'pipeline' });
    const r2 = await b.run();
    expect(r2).toMatchObject({ status: 'pushed', v: 2 });
    expect(r2.commitMode).toBeUndefined();
  });

  it('pipeline and multi-exec clients converge', async () => {
    const { redis } = setup();
    const a = device(redis, { initial: T0 });
    const b = device(redis, { commitMode: 'pipeline' });
    await a.run();
    await b.run();
    a.edit((r) => r.toolbar.push(bm('x', 'X')));
    b.edit((r) => r.mobile.push(bm('y', 'Y')));
    await a.run();
    expect(await b.run()).toMatchObject({ status: 'pushed', v: 3 });
    await a.run();
    expect(a.working).toEqual(b.working);
  });

  it('a pipeline commit whose step 2 was lost is settled by sending step 2', async () => {
    const { fake, redis } = setup();
    const a = device(redis, { initial: T0, commitMode: 'pipeline' });
    fake.addFault({ kind: 'fail-request', match: (req) => req.commands[0][0] === 'ZADD' });
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(await readHead(context(redis))).toBeNull();
    expect(await a.run()).toMatchObject({ status: 'pulled', v: 1 });
    expect(await readHead(context(redis))).toBe(1);
  });
});

describe('mass-delete guard', () => {
  const many = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => bm(`n${i}`, `N${i}`));

  it('trips on many removal roots, writes nothing, and commits after approval', async () => {
    const { fake, redis } = setup();
    const a = device(redis, { initial: tree({ other: many(100) }) });
    const b = device(redis);
    await a.run();
    await b.run();
    b.edit((r) => {
      r.other = r.other.slice(60);
    });
    fake.clearLog();
    const res = await b.run();
    expect(res).toMatchObject({ status: 'stopped', stop: 'needs-confirm' });
    expect(fake.log.map((e) => e.name)).toEqual(['ZSCORE']);
    expect(b.state.needsConfirm.summary).toHaveLength(60);
    expect(b.state.needsConfirm.v).toBe(1);

    await approveRemovals(b.client.store);
    expect(b.state.needsConfirm).toBeNull();
    expect(b.state.approved).toHaveLength(60);
    const pushed = await b.run();
    expect(pushed).toMatchObject({ status: 'pushed', v: 2 });
    expect(storedEnvelope(fake, 2).confirmed).toHaveLength(60);
    expect(b.state.approved).toBeNull();
    // A applies the confirmed removals without tripping.
    expect(await a.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(a.working.roots.other).toHaveLength(40);
  });

  it('one large folder delete passes', async () => {
    const { redis } = setup();
    const a = device(redis, { initial: tree({ other: [folder('big', 'Big', many(30)), ...many(0)], toolbar: many(100).slice(30) }) });
    await a.run();
    a.edit((r) => {
      r.other = [];
    });
    expect(await a.run()).toMatchObject({ status: 'pushed', v: 2 });
  });
});

describe('flush, re-seed and prefix ownership', () => {
  it('a flushed database stops; a re-seed starts numbering at lastV + 1', async () => {
    const { fake, a, b } = await twoDevices();
    fake.admin(['DEL', `${P}head`]);
    fake.admin(['DEL', `${P}meta`]);
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'flushed' });
    const res = await a.run({ epochChange: { enc: 'none', reseed: true } });
    expect(res).toMatchObject({ status: 'pushed', v: 2 });
    const env = storedEnvelope(fake, 2);
    expect(env.parentHash).toBe('');
    expect(env.newEpoch).toEqual({ enc: 'none' });
    expect(storedMeta(fake).epoch).toBe(env.epoch);
    expect(fake.type(`${P}snap:1`)).toBe('none');
    // The other device follows the new epoch.
    expect(await b.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(b.state.meta.epoch).toBe(env.epoch);
  });

  it('a re-seed of an encrypted profile without a passphrase stops instead of writing plain text', async () => {
    const { fake, redis } = setup();
    const a = device(redis, { initial: T0 });
    await a.run({ enc: 'aes-gcm', passphrase: 'pw' });
    fake.admin(['DEL', `${P}head`]);
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'flushed' });
    expect(await a.run({ epochChange: { enc: 'none', reseed: true } }))
      .toMatchObject({ status: 'stopped', stop: 'needs-passphrase', detail: { weaken: true } });
    expect(fake.type(`${P}snap:2`)).toBe('none');
    expect(await a.run({ epochChange: { enc: 'aes-gcm', passphrase: 'pw2', reseed: true } })).toMatchObject({ status: 'pushed', v: 2 });
    expect(storedEnvelope(fake, 2).enc).toBe('aes-gcm');
  });

  it('a foreign key in the prefix stops with prefix-in-use and nothing is written', async () => {
    const { fake, redis } = setup();
    fake.admin(['SET', `${P}head`, 'someone else']);
    const a = device(redis, { initial: T0 });
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'prefix-in-use' });
    expect(fake.dump()).toEqual({ [`${P}head`]: 'someone else' });
  });

  it('a WRONGTYPE head on an existing profile stops with prefix-in-use', async () => {
    const { fake, a } = await twoDevices();
    fake.admin(['DEL', `${P}head`]);
    fake.admin(['HSET', `${P}head`, 'x', 'y']);
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'prefix-in-use' });
  });

  it('an unknown schema stops with update-needed', async () => {
    const { fake, redis } = setup();
    fake.admin(['SET', `${P}meta`, JSON.stringify({ app: 'bookmark-sync', schema: 2, epoch: 'e', enc: 'none' })]);
    expect(await device(redis).run()).toMatchObject({ status: 'stopped', stop: 'update-needed' });
  });

  it('resetProfileState clears the scope so the next run is a first sync', async () => {
    const { a } = await twoDevices();
    a.state.pendingCommit = { v: 9, hash: 'x', ts: 1, mode: 'multi-exec' };
    const deviceId = a.state.deviceId;
    await resetProfileState(a.client.store);
    expect(a.state).toMatchObject({ pendingCommit: null, base: null, lastV: 0, meta: null, needsConfirm: null, approved: null, deviceId });
  });

  it('stays inside the prefix with a least-privilege ACL user', async () => {
    const { fake, redis } = setup({ users: [{ token: 't', commands: [...BOOKMARK_SYNC_COMMANDS], patterns: [`${P}*`] }] }, 't');
    fake.admin(['SET', 'other-service:key', 'v']);
    fake.admin(['SET', `${P}work:head`, 'second profile']);
    fake.admin(['SET', `${P}work:snap:1`, 'second profile']);
    const a = device(redis, { name: 'A', initial: T0 });
    const b = device(redis, { name: 'B', initial: tree({ mobile: [bm('m', 'M')] }), commitMode: 'pipeline' });
    await a.run();
    await b.run();
    for (let i = 0; i < K + 2; i++) {
      (i % 2 ? a : b).edit((r) => r.menu.push(bm(`i${i}`, `I${i}`)));
      expect(['pushed', 'pulled']).toContain((await (i % 2 ? a : b).run()).status);
      await (i % 2 ? b : a).run();
    }
    expect(a.working).toEqual(b.working);
    const shape = new RegExp(`^${P}(meta|head|devices|snap:[1-9][0-9]*)$`);
    for (const entry of fake.log) {
      expect(BOOKMARK_SYNC_COMMANDS).toContain(entry.name.toLowerCase());
      expect(entry.executed).toBe(true);
      for (const key of entry.keys) expect(key).toMatch(shape);
    }
    expect(fake.dump()['other-service:key']).toBe('v');
    expect(fake.dump()[`${P}work:head`]).toBe('second profile');
  });

  it('a token missing a command stops with noperm and the command name', async () => {
    const commands = BOOKMARK_SYNC_COMMANDS.filter((c) => c !== 'hset');
    const { redis } = setup({ users: [{ token: 't', commands, patterns: [`${P}*`] }] }, 't');
    const res = await device(redis, { initial: T0 }).run();
    expect(res).toMatchObject({ status: 'stopped', stop: 'noperm', detail: { command: 'HSET' } });
  });

  it('behind SRH, a command denied inside the commit transaction backs off and writes no snapshot', async () => {
    // SRH reports only EXECABORT, the same reply as OOM, so the cause cannot be named.
    const commands = BOOKMARK_SYNC_COMMANDS.filter((c) => c !== 'zadd');
    const { fake, redis } = setup({ srh: true, users: [{ token: 't', commands, patterns: [`${P}*`] }] }, 't');
    const res = await device(redis, { initial: T0 }).run();
    expect(res).toMatchObject({ status: 'stopped', stop: 'backoff', detail: { replyKind: 'execabort' } });
    expect(Object.keys(fake.dump()).filter((k) => k.startsWith(`${P}snap:`))).toEqual([]);
  });
});

describe('serverless-redis-http replies', () => {
  it('an HTTP 500 after the commit ran is settled on the next run and its stray deleted', async () => {
    const { fake, redis } = setup({ srh: true });
    const a = device(redis, { name: 'A', initial: T0 });
    // An error reply inside EXEC: SET ran, ZADD did not, and SRH answers HTTP 500 with no body.
    fake.addFault({ kind: 'reply-error', match: (req) => req.endpoint === 'multi-exec', command: (c) => c[0] === 'ZADD' });
    expect(await a.run()).toMatchObject({ status: 'stopped', stop: 'backoff', detail: { status: 500 } });
    expect(a.state.pendingCommit).toMatchObject({ v: 1 });
    expect(fake.dump()).toHaveProperty([`${P}snap:1`]);
    fake.clearLog();
    expect(await a.run()).toMatchObject({ status: 'pushed', v: 1 });
    // Settling read the stray, deleted it, then the commit ran again.
    expect(fake.log.map((e) => e.name).slice(0, 3)).toEqual(['ZSCORE', 'GET', 'DEL']);
    expect(a.state.pendingCommit).toBeNull();
    expect(storedEnvelope(fake, 1).dev).toBe(a.state.deviceId);
  });
});

describe('encryption and epochs', () => {
  it('creates an encrypted profile; a joining device needs the right passphrase', async () => {
    const { fake, redis } = setup();
    const a = device(redis, { initial: T0 });
    expect(await a.run({ enc: 'aes-gcm', passphrase: 'pw one' })).toMatchObject({ status: 'pushed', v: 1 });
    expect(storedEnvelope(fake, 1).enc).toBe('aes-gcm');
    expect(a.keys.size).toBe(1);
    // A's later runs use the cached key, no passphrase.
    a.edit((r) => r.mobile.push(bm('m', 'M')));
    expect(await a.run()).toMatchObject({ status: 'pushed', v: 2 });

    const b = device(redis);
    expect(await b.run()).toMatchObject({ status: 'stopped', stop: 'needs-passphrase' });
    expect(await b.run({ passphrase: 'nope' })).toMatchObject({ status: 'stopped', stop: 'wrong-passphrase' });
    expect(await b.run({ passphrase: 'pw one' })).toMatchObject({ status: 'pulled', v: 2 });
    expect(b.working).toEqual(a.working);
  });

  it('a re-key is a forced commit; others ask for the new passphrase', async () => {
    const { fake, redis } = setup();
    const a = device(redis, { initial: T0 });
    const b = device(redis);
    await a.run({ enc: 'aes-gcm', passphrase: 'old' });
    await b.run({ passphrase: 'old' });
    const oldEpoch = storedMeta(fake).epoch;
    const res = await a.run({ epochChange: { enc: 'aes-gcm', passphrase: 'new' } });
    expect(res).toMatchObject({ status: 'pushed', v: 2, staleVersions: [1] });
    const meta = storedMeta(fake);
    expect(meta.epoch).not.toBe(oldEpoch);
    expect(storedEnvelope(fake, 2).newEpoch?.enc).toBe('aes-gcm');
    expect(storedEnvelope(fake, 2).hash).toBe(storedEnvelope(fake, 1).hash);
    expect(await b.run()).toMatchObject({ status: 'stopped', stop: 'needs-passphrase' });
    expect(await b.run({ passphrase: 'new' })).toMatchObject({ status: 'pulled', v: 2 });
    expect(b.state.meta.epoch).toBe(meta.epoch);
  });

  it('turning encryption off needs confirmation on other devices', async () => {
    const { redis } = setup();
    const a = device(redis, { initial: T0 });
    const b = device(redis);
    await a.run({ enc: 'aes-gcm', passphrase: 'pw' });
    await b.run({ passphrase: 'pw' });
    expect(await a.run({ epochChange: { enc: 'none' } })).toMatchObject({ status: 'stopped', stop: 'needs-passphrase' });
    expect(await a.run({ epochChange: { enc: 'none', allowWeaken: true } })).toMatchObject({ status: 'pushed', v: 2 });
    expect(await b.run()).toMatchObject({ status: 'stopped', stop: 'epoch-confirm' });
    expect(await b.run({ confirmWeaken: true })).toMatchObject({ status: 'pulled', v: 2 });
    expect(b.state.meta.enc).toBe('none');
  });

  it('a crash between an epoch-change win and the meta SET is completed by another device', async () => {
    const { fake, a, b } = await twoDevices();
    const oldEpoch = storedMeta(fake).epoch;
    fake.addFault({ kind: 'fail-request', match: (req) => req.commands[0][0] === 'SET' && req.commands[0][1] === `${P}meta` });
    expect(await a.run({ epochChange: { enc: 'none' } })).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(storedMeta(fake).epoch).toBe(oldEpoch);
    const newEpoch = storedEnvelope(fake, 2).epoch;
    expect(await b.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(storedMeta(fake).epoch).toBe(newEpoch);
    // A follows its own commit on the next run.
    expect(await a.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(a.state.meta.epoch).toBe(newEpoch);
  });

  it('two concurrent re-keys: the loser stops with rekey-conflict', async () => {
    const { fake, a, b } = await twoDevices();
    let raced = false;
    fake.before(async (req) => {
      if (!raced && req.endpoint === 'multi-exec') {
        raced = true;
        expect(await b.run({ epochChange: { enc: 'none' } })).toMatchObject({ status: 'pushed', v: 2 });
      }
    });
    expect(await a.run({ epochChange: { enc: 'none' } })).toMatchObject({ status: 'stopped', stop: 'rekey-conflict' });
    expect(await readHead(context(a.client.redis))).toBe(2);
    // A stopped commit keeps pendingCommit; the next run settles it as not won and follows B's epoch.
    expect(a.state.pendingCommit).toMatchObject({ v: 2 });
    expect(await a.run()).toMatchObject({ status: 'pulled', v: 2 });
    expect(a.state.pendingCommit).toBeNull();
    expect(a.state.meta.epoch).toBe(b.state.meta.epoch);
  });

  it('a re-key that loses to an ordinary commit re-merges and wins the next version', async () => {
    const { fake, a, b } = await twoDevices();
    const oldEpoch = storedMeta(fake).epoch;
    a.edit((r) => r.toolbar.push(bm('fromA', 'from A')));
    b.edit((r) => r.mobile.push(bm('fromB', 'from B')));
    let raced = false;
    fake.before(async (req) => {
      if (!raced && req.endpoint === 'multi-exec') {
        raced = true;
        expect(await b.run()).toMatchObject({ status: 'pushed', v: 2 });
      }
    });
    expect(await a.run({ epochChange: { enc: 'none' } })).toMatchObject({ status: 'pushed', v: 3 });
    const v3 = storedEnvelope(fake, 3);
    expect(storedEnvelope(fake, 2).epoch).toBe(oldEpoch);
    expect(v3.epoch).not.toBe(oldEpoch);
    expect(v3.newEpoch).toEqual({ enc: 'none' });
    expect(v3.parentHash).toBe('');
    expect(indexTree(a.working).has(gid('fromB'))).toBe(true);
    expect(await b.run()).toMatchObject({ status: 'pulled', v: 3 });
    expect(b.working).toEqual(a.working);
  });

  it('an ordinary commit that loses to a re-key continues in the new epoch', async () => {
    const { fake, a, b } = await twoDevices();
    b.edit((r) => r.mobile.push(bm('fromB', 'from B')));
    let raced = false;
    fake.before(async (req) => {
      if (!raced && req.endpoint === 'multi-exec') {
        raced = true;
        expect(await a.run({ epochChange: { enc: 'none' } })).toMatchObject({ status: 'pushed', v: 2 });
      }
    });
    expect(await b.run()).toMatchObject({ status: 'pushed', v: 3 });
    const v2 = storedEnvelope(fake, 2);
    const v3 = storedEnvelope(fake, 3);
    expect(v3.epoch).toBe(v2.epoch);
    expect(v3.parentHash).toBe(v2.hash);
    expect(v3.newEpoch).toBeUndefined();
    expect(b.state.meta.epoch).toBe(v2.epoch);
    expect(await a.run()).toMatchObject({ status: 'pulled', v: 3 });
    expect(a.working).toEqual(b.working);
  });

  it('a pending re-key waits for 3 polls, then asks', async () => {
    const { fake, a } = await twoDevices();
    const v1 = storedEnvelope(fake, 1);
    store(fake, await envelope(T0, 2, v1.hash, { epoch: '00000000-0000-4000-8000-0000000000ff' }));
    for (let i = 1; i <= PENDING_REKEY_POLLS; i++) {
      const res = await a.run();
      expect(res).toMatchObject({ status: 'stopped', stop: 'pending-rekey', detail: { polls: i, waiting: i < PENDING_REKEY_POLLS } });
    }
    expect(a.state.lastV).toBe(1);
  });
});

describe('unrepresentable nodes', () => {
  it('a device that cannot hold separators carries them through', async () => {
    const { redis } = setup();
    const noSeparators = (/** @type {import('../src/core/codec.js').Tree} */ t) => {
      const drop = new Set([...indexTree(t)].filter(([, e]) => e.node.t === 's').map(([g]) => g));
      return dropNodes(t, drop);
    };
    const ff = device(redis, { initial: tree({ toolbar: [bm('a', 'A'), sep('s1'), bm('b', 'B')] }) });
    const ch = device(redis, { project: noSeparators });
    await ff.run();
    await ch.run();
    expect(ch.working).toEqual(tree({ toolbar: [bm('a', 'A'), bm('b', 'B')] }));
    ch.edit((r) => r.toolbar.push(bm('c', 'C')));
    expect(await ch.run()).toMatchObject({ status: 'pushed', v: 2 });
    await ff.run();
    expect(ff.working).toEqual(tree({ toolbar: [bm('a', 'A'), sep('s1'), bm('b', 'B'), bm('c', 'C')] }));
    // And the projected device is idle afterwards.
    ch.state.dirty = true;
    expect(await ch.run()).toMatchObject({ status: 'idle', commands: 1 });
  });
});

describe('conflicts', () => {
  it('reports field conflicts to onConflicts; the head wins', async () => {
    const { a, b } = await twoDevices();
    a.edit((r) => {
      r.toolbar[0].n = 'from A';
    });
    b.edit((r) => {
      r.toolbar[0].n = 'from B';
    });
    await a.run();
    await b.run();
    expect(b.working.roots.toolbar[0].n).toBe('from A');
    expect(b.conflicts).toEqual([expect.objectContaining({ gid: gid('a'), field: 'n', local: 'from B', remote: 'from A' })]);
  });
});

describe('empty tree', () => {
  it('commits an empty tree as version 1', async () => {
    const { redis } = setup();
    expect(await device(redis).run()).toMatchObject({ status: 'pushed', v: 1 });
  });

  it('seeded meta with no head: joins and commits version 1', async () => {
    const { fake, redis } = setup();
    seedMeta(fake);
    const res = await device(redis, { initial: emptyTree() }).run();
    expect(res).toMatchObject({ status: 'pushed', v: 1 });
  });
});

describe('base and lastV', () => {
  it('advance only through the atomic setBase, never as two separate writes', async () => {
    const { redis } = setup();
    const a = device(redis, { name: 'A', initial: T0 });
    const { set } = a.client.store;
    a.client.store.set = async (f, v) => {
      if ((f === 'base' && v !== null) || (f === 'lastV' && v !== 0)) throw new Error(`separate write of ${f}`);
      return set(f, v);
    };
    expect(await a.run()).toMatchObject({ status: 'pushed', v: 1 });
    expect(a.state.lastV).toBe(1);
    expect(a.state.base).toEqual(T0);
  });
});
