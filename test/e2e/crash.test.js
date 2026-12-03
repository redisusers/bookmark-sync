/*
 * Crash injection at every step boundary. A kill switch wraps the device's
 * storage, bookmarks API and fetch, and from call N onward every call throws,
 * as if the worker died there; N sweeps every call of a clean run. In the
 * "after" variant call N itself runs first (a write lands, a request executes
 * and its reply is lost). A fresh engine then reruns on the same storage and
 * browser. There must be no duplicates, no false deletes, no lost edits and
 * no leaked keys, and the next poll must send exactly 1 command.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { K } from '../../src/core/protocol.js';
import { P, browserUrls, createWorld, profileKeys } from './world.js';

let world;
afterEach(() => world?.checkIsolation());

const PASS = 'test passphrase, not a secret';

/* Wraps storage, bookmarks and fetch with a switch that kills every call from `killAt` on. */
function killSwitch(dev, fetch) {
  const sw = { calls: 0, killAt: Infinity, after: false, killed: false };
  const tick = async (op) => {
    const i = sw.calls++;
    if (sw.killed || (i > sw.killAt) || (i === sw.killAt && !sw.after)) {
      sw.killed = true;
      throw new Error('worker killed');
    }
    const result = await op();
    if (i === sw.killAt) {
      sw.killed = true;
      throw new Error('worker killed');
    }
    return result;
  };
  const storage = {
    get: (k) => tick(() => dev.storage.get(k)),
    set: (items) => tick(() => dev.storage.set(items)),
    remove: (k) => tick(() => dev.storage.remove(k)),
  };
  const bookmarks = new Proxy(dev.browser.api, {
    get(target, prop) {
      const value = target[prop];
      return typeof value === 'function' ? (...args) => tick(() => value.apply(target, args)) : value;
    },
  });
  return { sw, deps: { storage, bookmarks, fetch: (input, init) => tick(() => fetch(input, init)) } };
}

/* Two devices in sync at v1, then A commits v2 and B holds local edits. */
async function scenario() {
  world = createWorld();
  const a = await world.extDevice('chrome');
  const b = await world.extDevice('firefox');
  const api = a.browser.api;
  const ids = {};
  for (const n of ['keep', 'renameA', 'renameB', 'delA', 'moveA']) {
    ids[n] = (await api.create({ parentId: '1', title: n, url: `https://${n}.example/` })).id;
  }
  const folder = await api.create({ parentId: '2', title: 'folder' });
  await api.create({ parentId: folder.id, title: 'inside', url: 'https://inside.example/' });
  expect(await a.run('installed')).toMatchObject({ status: 'pushed', v: 1 });
  expect(await b.run('installed')).toMatchObject({ status: 'pulled', v: 1 });

  await api.update(ids.renameA, { title: 'renamed by A' });
  await api.remove(ids.delA);
  await api.move(ids.moveA, { parentId: folder.id });
  await api.create({ parentId: '1', title: 'addA', url: 'https://adda.example/' });
  expect(await a.run('debounce')).toMatchObject({ status: 'pushed', v: 2 });

  const bApi = b.browser.api;
  const renameB = (await bApi.getChildren('toolbar_____')).find((n) => n.title === 'renameB');
  await bApi.update(renameB.id, { title: 'renamed by B' });
  await bApi.create({ parentId: 'unfiled_____', title: 'addB', url: 'https://addb.example/' });
  return { a, b };
}

/* Titles by URL in a browser. */
async function titles(dev) {
  const out = {};
  const stack = (await dev.browser.api.getTree())[0].children;
  while (stack.length) {
    const n = stack.pop();
    if (n.url) out[n.url] = [...(out[n.url] ?? []), n.title];
    stack.push(...(n.children ?? []));
  }
  return out;
}

/* Everything that must hold once the devices have recovered and converged. */
async function checkRecovered(a, b, label) {
  const urlsA = browserUrls(a.browser).sort();
  const urlsB = browserUrls(b.browser).sort();
  expect(urlsB, label).toEqual(urlsA);
  expect(new Set(urlsA).size, `${label}: duplicates`).toBe(urlsA.length);
  expect(urlsA, label).toEqual([
    'https://adda.example/', 'https://addb.example/', 'https://inside.example/', 'https://keep.example/',
    'https://movea.example/', 'https://renamea.example/', 'https://renameb.example/',
  ]);
  const t = await titles(b);
  expect(t['https://renamea.example/'], label).toEqual(['renamed by A']);
  expect(t['https://renameb.example/'], label).toEqual(['renamed by B']);
  expect(await titles(a), label).toEqual(t);

  const store = await b.store();
  for (const field of ['pendingCommit']) expect(await store.get(field), `${label}: ${field}`).toBeNull();
  for (const field of ['pendingApply', 'applyIntent']) expect(await store.getExt(field), `${label}: ${field}`).toBeNull();

  // No leaked keys: meta, head, devices and the snapshots inside the window, nothing above the head.
  const head = Number(world.upstash.admin(['ZSCORE', `${P}head`, 'h']));
  const snaps = [];
  for (let v = Math.max(1, head - K + 1); v <= head; v++) snaps.push(`${P}snap:${v}`);
  expect(profileKeys(world.upstash), label).toEqual([`${P}devices`, `${P}head`, `${P}meta`, ...snaps].sort());

  for (const dev of [a, b]) {
    await (await dev.store()).set('dirty', true);
    world.upstash.clearLog();
    expect(await dev.run('poll'), label).toMatchObject({ status: 'idle' });
    expect(world.upstash.log.map((e) => e.name), label).toEqual(['ZSCORE']);
  }
}

/* Reruns a device after a crash until it settles, as later triggers would. */
async function rerun(dev, trigger, opts) {
  dev.restart();
  let result;
  for (let i = 0; i < 3; i++) {
    result = await dev.run(i === 0 ? trigger : 'poll', opts);
    if (result.status !== 'stopped') return result;
  }
  return result;
}

/* Calls a clean run makes, to bound the sweep. */
async function cleanCalls(trigger, opts) {
  const { b } = await scenario();
  const { sw, deps } = killSwitch(b, world.upstash.fetch);
  b.restart(deps);
  expect((await b.run(trigger, opts)).status).not.toBe('stopped');
  return sw.calls;
}

describe('crash injection', () => {
  it.each([['before'], ['after']])('a sync that pulls, merges, commits and applies, killed %s each call, recovers', async (variant) => {
    const total = await cleanCalls('debounce');
    expect(total).toBeGreaterThan(20);
    for (let n = 0; n <= total; n++) {
      const { a, b } = await scenario();
      const { sw, deps } = killSwitch(b, world.upstash.fetch);
      sw.killAt = n;
      sw.after = variant === 'after';
      b.restart(deps);
      await b.run('debounce').catch(() => {});
      const label = `killed ${variant} call ${n} of ${total}`;
      const result = await rerun(b, 'startup');
      expect(result.status, `${label}: ${JSON.stringify(result)}`).not.toBe('stopped');
      expect((await a.run('poll')).status, label).not.toBe('stopped');
      await checkRecovered(a, b, label);
      world.checkIsolation();
    }
  });

  it.each([['before'], ['after']])('an epoch change to encryption, killed %s each call, recovers', async (variant) => {
    const opts = { epochChange: { enc: 'aes-gcm', passphrase: PASS } };
    const total = await cleanCalls('epoch-change', opts);
    for (let n = 0; n <= total; n++) {
      const { a, b } = await scenario();
      const { sw, deps } = killSwitch(b, world.upstash.fetch);
      sw.killAt = n;
      sw.after = variant === 'after';
      b.restart(deps);
      await b.run('epoch-change', opts).catch(() => {});
      const label = `epoch change killed ${variant} call ${n} of ${total}`;
      // The rerun gives the passphrase, as the options page does after a stop.
      const result = await rerun(b, 'manual', { passphrase: PASS });
      expect(result.status, `${label}: ${JSON.stringify(result)}`).not.toBe('stopped');
      let ra = await a.run('poll');
      if (ra.stop === 'needs-passphrase') ra = await a.run('manual', { passphrase: PASS });
      expect(ra.status, `${label}: ${JSON.stringify(ra)}`).not.toBe('stopped');
      await checkRecoveredEpoch(a, b, label);
      world.checkIsolation();
    }
  });
});

/* As {@link checkRecovered}, but old-epoch snapshots may remain inside the window. */
async function checkRecoveredEpoch(a, b, label) {
  const urlsA = browserUrls(a.browser).sort();
  expect(browserUrls(b.browser).sort(), label).toEqual(urlsA);
  expect(new Set(urlsA).size, `${label}: duplicates`).toBe(urlsA.length);
  expect(urlsA, label).toContain('https://addb.example/');
  expect(urlsA, label).not.toContain('https://dela.example/');
  const head = Number(world.upstash.admin(['ZSCORE', `${P}head`, 'h']));
  const keys = profileKeys(world.upstash);
  expect(keys.filter((k) => /snap:/.test(k)).every((k) => {
    const v = Number(k.split(':').at(-1));
    return v >= 1 && v <= head && v > head - K;
  }), `${label}: ${keys}`).toBe(true);
  expect(keys, label).toContain(`${P}meta`);
  for (const dev of [a, b]) expect(await (await dev.store()).get('pendingCommit'), label).toBeNull();
  for (const dev of [a, b]) {
    world.upstash.clearLog();
    await (await dev.store()).set('dirty', true);
    expect(await dev.run('poll'), label).toMatchObject({ status: 'idle' });
    expect(world.upstash.log.map((e) => e.name), label).toEqual(['ZSCORE']);
  }
}
