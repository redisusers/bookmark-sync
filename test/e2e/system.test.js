/*
 * Whole-system scenarios across core, ext and UI: the lost-update regression,
 * the loop check through the real background, command budgets, prefix
 * isolation, the ACL allowlist (every scenario runs as a user holding exactly
 * the allowlist, and `afterEach` checks that nothing got NOPERM), the
 * pipeline fallback, encryption, and the UI-to-background message contract.
 */
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_COMMANDS, K } from '../../src/core/protocol.js';
import { parseEnvelope } from '../../src/core/codec.js';
import { registerListeners } from '../../src/ext/background.js';
import { DEFAULT_SETTINGS, createExtStore, loadSettings, saveSettings } from '../../src/ext/store.js';
import { createFakeBookmarks } from '../fakes/bookmarks.js';
import { createFakeStorage } from '../helpers/storage.js';
import { button, createRoot, findAll, flush, makeEvent, type } from '../ui/fake-dom.js';
import { P, TOKEN, browserUrls, createWorld, profileKeys } from './world.js';

let world;
afterEach(() => {
  try {
    world?.checkIsolation();
  } finally {
    world = undefined;
    vi.unstubAllGlobals();
  }
});

const names = () => world.upstash.log.map((e) => e.name);
const count = () => world.upstash.log.length;
/* The bracketed budget: MULTI and EXEC billed too. */
const countWithMultiExec = () => count() + 2 * world.upstash.requestCount().multiExec;
const sorted = (list) => [...list].sort();

/* Fake extension API (the parts background.js and the UI use) around a fake browser. */
function createExtensionApi(mode = 'chrome') {
  const browser = createFakeBookmarks({ mode });
  const event = () => {
    const listeners = [];
    return { listeners, addListener: (fn) => void listeners.push(fn), emit: (...a) => Promise.all(listeners.map((fn) => fn(...a))) };
  };
  const alarms = new Map();
  const api = {
    runtime: {
      id: 'e2e', onStartup: event(), onInstalled: event(), onMessage: event(),
      /* The UI's sendMessage: JSON round trips both ways, as structured messaging does. */
      sendMessage: (msg) => new Promise((resolve) => {
        const [listener] = api.runtime.onMessage.listeners;
        listener(JSON.parse(JSON.stringify(msg)), {}, (reply) => resolve(reply === undefined ? undefined : JSON.parse(JSON.stringify(reply))));
      }),
      openOptionsPage: async () => {},
    },
    alarms: {
      map: alarms,
      create: async (name, info) => void alarms.set(name, { name, ...info }),
      get: async (name) => alarms.get(name),
      clear: async (name) => alarms.delete(name),
      onAlarm: event(),
    },
    idle: { queryState: async () => 'active' },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    notifications: { create: async () => 'id' },
    permissions: { request: async () => true, remove: async () => true },
    storage: { local: createFakeStorage() },
    bookmarks: browser.api,
  };
  return { api, browser };
}

/* Serialises navigator.locks for code that uses the default Web Lock. */
function stubLocks() {
  let tail = Promise.resolve();
  vi.stubGlobal('navigator', {
    locks: {
      request: (_name, fn) => {
        const run = tail.then(fn);
        tail = run.catch(() => {});
        return run;
      },
    },
  });
}

describe('lost-update regression (engine, interleaved)', () => {
  it('A must not commit v3 without merging the v2 that B committed during A\'s commit', async () => {
    world = createWorld();
    const a = await world.extDevice('chrome');
    const b = await world.extDevice('firefox');
    const x = await a.browser.api.create({ parentId: '1', title: 'X', url: 'https://x.example/' });
    expect(await a.run('installed')).toMatchObject({ status: 'pushed', v: 1 });
    expect(await b.run('installed')).toMatchObject({ status: 'pulled', v: 1 });

    await a.browser.api.update(x.id, { title: 'X renamed on A' });
    await a.browser.api.create({ parentId: '1', title: 'Y', url: 'https://y.example/' });
    await b.browser.api.create({ parentId: 'toolbar_____', title: 'Z', url: 'https://z.example/' });
    await (await b.store()).set('dirty', true);

    let fired = false;
    const unhook = world.upstash.before(async (req) => {
      if (fired || req.endpoint !== 'multi-exec' || !req.commands.some((c) => c[0] === 'SET')) return;
      fired = true;
      expect(await b.run('manual')).toMatchObject({ status: 'pushed', v: 2 });
    });
    const result = await a.run('debounce');
    unhook();
    expect(fired).toBe(true);
    expect(result).toMatchObject({ status: 'pushed', v: 3 });

    const v2 = parseEnvelope(world.upstash.admin(['GET', `${P}snap:2`]), 2);
    const v3 = parseEnvelope(world.upstash.admin(['GET', `${P}snap:3`]), 3);
    expect(v3.parentHash).toBe(v2.hash);
    expect(sorted(browserUrls(a.browser))).toEqual(['https://x.example/', 'https://y.example/', 'https://z.example/']);
    expect(await b.run('poll')).toMatchObject({ status: 'pulled', v: 3 });
    expect((await b.browser.api.getChildren('toolbar_____')).map((n) => n.title).sort()).toEqual(['X renamed on A', 'Y', 'Z']);
  });
});

describe('loop check through the real background', () => {
  it('an apply arms no debounce, and the next poll and even a forced debounce each send exactly 1 command', async () => {
    world = createWorld();
    stubLocks();
    vi.stubGlobal('fetch', world.upstash.fetch);
    const a = await world.extDevice('firefox');
    for (const n of ['one', 'two', 'three']) await a.browser.api.create({ parentId: 'toolbar_____', title: n, url: `https://${n}.example/` });
    await a.browser.api.create({ parentId: 'menu________', title: 'menu item', url: 'https://menu.example/' });
    await a.run('installed');

    const { api, browser } = createExtensionApi('chrome');
    registerListeners(api);
    await saveSettings(api.storage.local, { ...DEFAULT_SETTINGS, endpoint: world.upstash.baseUrl, token: TOKEN, deviceName: 'laptop' });
    // Before its first sync a scope runs no automatic trigger; the first sync is explicit.
    await api.runtime.onInstalled.emit();
    expect(await createExtStore(api.storage.local, world.upstash.baseUrl, P).get('meta')).toBeNull();
    await api.runtime.sendMessage({ type: 'sync-now' });
    await flush();
    expect(sorted(browserUrls(browser))).toEqual(sorted(browserUrls(a.browser)));
    expect(api.alarms.map.has('debounce')).toBe(false);
    expect(api.alarms.map.has('poll')).toBe(true);

    world.upstash.clearLog();
    await api.alarms.onAlarm.emit({ name: 'poll' });
    expect(names()).toEqual(['ZSCORE']);

    // A pull applies changes; the events it fires must not schedule a push.
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'four', url: 'https://four.example/' });
    await a.run('debounce');
    world.upstash.clearLog();
    await api.alarms.onAlarm.emit({ name: 'poll' });
    await flush();
    expect(sorted(names())).toEqual(['GET', 'ZSCORE']);
    expect(api.alarms.map.has('debounce')).toBe(false);

    world.upstash.clearLog();
    await api.alarms.onAlarm.emit({ name: 'poll' });
    expect(names()).toEqual(['ZSCORE']);
    // A debounce firing anyway (forced dirty) compares hashes and still sends 1 command.
    world.upstash.clearLog();
    await api.alarms.onAlarm.emit({ name: 'debounce' });
    expect(names()).toEqual(['ZSCORE']);
  });
});

describe('command budgets (design "Limits and command budget")', () => {
  it('matches the table for first syncs, idle polls, changes, pulls and settling', async () => {
    world = createWorld();
    const a = await world.extDevice('chrome');
    const b = await world.extDevice('firefox');
    const c = await world.extDevice('chrome');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });

    // First sync, new profile: GET meta + EXISTS + SET meta NX + ZSCORE + commit v1 (3) + HSET = 8 [10].
    world.upstash.clearLog();
    expect(await a.run('installed')).toMatchObject({ status: 'pushed', v: 1 });
    expect(count()).toBe(8);
    expect(countWithMultiExec()).toBe(10);
    expect(sorted(names())).toEqual(sorted(['GET', 'EXISTS', 'SET', 'ZSCORE', 'ZSCORE', 'SET', 'ZADD', 'HSET']));

    // First sync, joining device with nothing to push: GET meta + ZSCORE + GET snap + HSET = 4.
    world.upstash.clearLog();
    expect(await b.run('installed')).toMatchObject({ status: 'pulled', v: 1 });
    expect(count()).toBe(4);

    // Joining device with something to push: GET meta + ZSCORE + GET snap + commit (3, no DEL below K) + HSET = 7 [9].
    await c.browser.api.create({ parentId: '2', title: 'C', url: 'https://c.example/' });
    world.upstash.clearLog();
    expect(await c.run('installed')).toMatchObject({ status: 'pushed', v: 2 });
    expect(count()).toBe(7);
    expect(countWithMultiExec()).toBe(9);

    // Idle poll: 1.
    for (const dev of [a, b, c]) {
      await dev.run('poll');
      world.upstash.clearLog();
      expect(await dev.run('poll')).toMatchObject({ status: 'idle' });
      expect(names()).toEqual(['ZSCORE']);
    }

    // One change on the origin: ZSCORE + commit + HSET = 5 [7] below K, 6 [8] once DEL v-K is sent.
    for (let i = 0; ; i++) {
      await a.browser.api.create({ parentId: '1', title: `n${i}`, url: `https://n${i}.example/` });
      world.upstash.clearLog();
      const result = await a.run('debounce');
      expect(result.status).toBe('pushed');
      const withDel = result.v > K;
      expect(count()).toBe(withDel ? 6 : 5);
      expect(countWithMultiExec()).toBe(withDel ? 8 : 7);
      if (withDel) {
        expect(names()).toContain('DEL');
        break;
      }
    }

    // Each other open device: ZSCORE + 1 GET.
    world.upstash.clearLog();
    expect(await b.run('poll')).toMatchObject({ status: 'pulled' });
    expect(sorted(names())).toEqual(['GET', 'ZSCORE']);
  });

  it('a commit conflict costs +1 GET + the commit again; a lost reply settles with 2 commands', async () => {
    world = createWorld();
    const a = await world.extDevice('chrome');
    const b = await world.extDevice('chrome');
    await a.run('installed');
    await b.run('installed');
    await a.browser.api.create({ parentId: '1', title: 'from A', url: 'https://from-a.example/' });
    await b.browser.api.create({ parentId: '1', title: 'from B', url: 'https://from-b.example/' });
    await (await b.store()).set('dirty', true);

    let fired = false;
    const unhook = world.upstash.before(async (req) => {
      if (fired || req.endpoint !== 'multi-exec') return;
      fired = true;
      await b.run('manual');
    });
    const conflicted = await a.run('debounce');
    unhook();
    // ZSCORE + commit (3, lost) + GET winner + commit (3) + HSET = 5 + 1 + 3.
    expect(conflicted).toMatchObject({ status: 'pushed', v: 3, commands: 9 });

    // Lost reply: the commit executes but the reply is dropped.
    await a.browser.api.create({ parentId: '1', title: 'lost', url: 'https://lost.example/' });
    world.upstash.addFault({ kind: 'drop-reply', match: (req) => req.endpoint === 'multi-exec' });
    expect(await a.run('debounce')).toMatchObject({ status: 'stopped', stop: 'backoff' });
    world.upstash.clearLog();
    expect(await a.run('poll')).not.toMatchObject({ status: 'stopped' });
    // Settling is ZSCORE + GET snap:<v>, and the commit is never re-sent. The
    // run then pulls the settled version as an ordinary head read (another
    // ZSCORE + GET), which the table's settling row does not count.
    expect(names().slice(0, 2)).toEqual(['ZSCORE', 'GET']);
    expect(names()).not.toContain('SET');
    expect(await (await a.store()).get('pendingCommit')).toBeNull();
    world.upstash.clearLog();
    expect(await a.run('poll')).toMatchObject({ status: 'idle' });
    expect(count()).toBe(1);
  });
});

describe('prefix isolation', () => {
  it('a foreign key in the prefix stops with prefix-in-use and nothing is written', async () => {
    world = createWorld();
    world.upstash.admin(['SET', `${P}devices`, 'someone else']);
    const before = world.upstash.dump();
    const a = await world.extDevice('firefox');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'A', url: 'https://a.example/' });
    expect(await a.run('installed')).toMatchObject({ status: 'stopped', stop: 'prefix-in-use' });
    expect(world.upstash.dump()).toEqual(before);
  });

  it('a foreign head on an existing profile stops with prefix-in-use and deletes only its own key', async () => {
    world = createWorld();
    const a = await world.extDevice('chrome');
    await a.run('installed');
    world.upstash.admin(['DEL', `${P}head`]);
    world.upstash.admin(['SET', `${P}head`, 'a string, not a sorted set']);
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    expect(await a.run('debounce')).toMatchObject({ status: 'stopped', stop: 'prefix-in-use' });
    expect(world.upstash.admin(['GET', `${P}head`])).toBe('a string, not a sorted set');
    expect(profileKeys(world.upstash)).toEqual(sorted([`${P}devices`, `${P}head`, `${P}meta`, `${P}snap:1`]));
  });

  it('an invalid prefix is refused before any command', async () => {
    world = createWorld();
    for (const prefix of ['', 'bad prefix:', 'b*:', 'x'.repeat(65)]) {
      const a = await world.extDevice('chrome', { prefix });
      const result = await a.run('installed').catch((error) => ({ status: 'stopped', message: String(error) }));
      expect(result.status).toBe('stopped');
    }
    expect(world.upstash.log).toEqual([]);
  });

  it('changing the prefix with a pendingCommit sends nothing of the old commit to the new profile', async () => {
    world = createWorld();
    world.prefixes.add(`${P}alt:`);
    const a = await world.extDevice('chrome');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    world.upstash.addFault({ kind: 'drop-reply', match: (req) => req.endpoint === 'multi-exec' });
    expect(await a.run('installed')).toMatchObject({ status: 'stopped', stop: 'backoff' });
    const oldStore = await a.store();
    expect(await oldStore.get('pendingCommit')).not.toBeNull();

    // The options page saves through saveSettings, which resets the old scope.
    await saveSettings(a.storage, { ...(await loadSettings(a.storage)), prefix: `${P}alt:` });
    expect(await oldStore.get('pendingCommit')).toBeNull();
    world.upstash.clearLog();
    expect(await a.run('manual')).toMatchObject({ status: 'pushed', v: 1 });
    // A first sync on the new profile: it starts with GET meta, never with a settle, and deletes nothing.
    expect(world.upstash.log[0]).toMatchObject({ name: 'GET', keys: [`${P}alt:meta`] });
    expect(names()).not.toContain('DEL');
    expect(world.upstash.log.every((e) => e.keys.every((k) => k.startsWith(`${P}alt:`)))).toBe(true);
  });
});

describe('ACL allowlist', () => {
  /* A scenario that uses every allowlisted command the extension needs. */
  async function scenario(w) {
    const results = [];
    const a = await w.extDevice('chrome');
    const b = await w.extDevice('firefox');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    results.push(await a.run('installed'), await b.run('installed'));
    for (let i = 0; i < K + 1; i++) {
      await a.browser.api.create({ parentId: '1', title: `n${i}`, url: `https://n${i}.example/` });
      results.push(await a.run('debounce'));
    }
    results.push(await b.run('poll'));
    return results;
  }

  it('every command the extension sends is in the allowlist, and removing any one stops with noperm, not a backoff', async () => {
    world = createWorld();
    const ok = await scenario(world);
    expect(ok.every((r) => r.status !== 'stopped')).toBe(true);
    const used = new Set(names().map((n) => n.toLowerCase()));
    used.add('multi').add('exec');
    world.checkIsolation();

    for (const command of ALLOWED_COMMANDS.filter((c) => used.has(c))) {
      const w = createWorld({ commands: ALLOWED_COMMANDS.filter((c) => c !== command) });
      const results = await scenario(w);
      const stops = results.filter((r) => r.status === 'stopped').map((r) => r.stop);
      expect(stops.length, `without ${command}`).toBeGreaterThan(0);
      expect(stops[0], `without ${command}: ${JSON.stringify(stops)}`).toBe('noperm');
    }
  });
});

describe('pipeline fallback and encryption, under the exact allowlist', () => {
  it('a server without /multi-exec falls back to pipeline commits and the devices converge', async () => {
    world = createWorld({ endpoints: { multiExec: false } });
    const a = await world.extDevice('chrome');
    const b = await world.extDevice('firefox');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    await b.browser.api.create({ parentId: 'toolbar_____', title: 'B', url: 'https://b.example/' });
    expect((await a.run('installed')).status).toBe('pushed');
    expect((await loadSettings(a.storage)).commitMode).toBe('pipeline');
    expect((await b.run('installed')).status).toBe('pushed');
    expect((await a.run('poll')).status).toBe('pulled');
    expect(sorted(browserUrls(a.browser))).toEqual(sorted(browserUrls(b.browser)));
    expect(world.upstash.requestCount().multiExec).toBe(0);
  });

  it('an encrypted profile: the second device needs the passphrase, then converges; turning it off asks the other device', async () => {
    world = createWorld();
    const a = await world.extDevice('chrome');
    const b = await world.extDevice('firefox');
    await a.browser.api.create({ parentId: '1', title: 'secret', url: 'https://secret.example/' });
    await a.run('installed');
    expect(await a.run('epoch-change', { epochChange: { enc: 'aes-gcm', passphrase: 'not a real passphrase' } }))
      .toMatchObject({ status: 'pushed' });
    expect(world.upstash.admin(['GET', `${P}meta`])).toContain('aes-gcm');

    expect(await b.run('installed')).toMatchObject({ status: 'stopped', stop: 'needs-passphrase' });
    expect(await b.run('manual', { passphrase: 'wrong one' })).toMatchObject({ status: 'stopped', stop: 'wrong-passphrase' });
    expect(await b.run('manual', { passphrase: 'not a real passphrase' })).toMatchObject({ status: 'pulled' });
    expect(browserUrls(b.browser)).toEqual(['https://secret.example/']);

    expect(await a.run('epoch-change', { epochChange: { enc: 'none' } })).toMatchObject({ status: 'stopped', stop: 'needs-passphrase' });
    expect(await a.run('epoch-change', { epochChange: { enc: 'none', allowWeaken: true } })).toMatchObject({ status: 'pushed' });
    expect(await b.run('poll')).toMatchObject({ status: 'stopped', stop: 'epoch-confirm' });
    expect(await b.run('manual', { confirmWeaken: true })).not.toMatchObject({ status: 'stopped' });
  });
});

describe('UI to background contract', () => {
  it('the options page lists the registry by device id, marks this device, and forgets the right one', async () => {
    world = createWorld();
    stubLocks();
    vi.stubGlobal('fetch', world.upstash.fetch);
    const other = await world.extDevice('firefox', { deviceName: 'desktop' });
    await other.run('installed');
    const otherId = await (await other.store()).get('deviceId');

    const { api } = createExtensionApi('chrome');
    registerListeners(api);
    await saveSettings(api.storage.local, { ...DEFAULT_SETTINGS, endpoint: world.upstash.baseUrl, token: TOKEN, deviceName: 'laptop' });
    // Before its first sync a scope runs no automatic trigger; the first sync is explicit.
    await api.runtime.onInstalled.emit();
    expect(await createExtStore(api.storage.local, world.upstash.baseUrl, P).get('meta')).toBeNull();
    await api.runtime.sendMessage({ type: 'sync-now' });
    const selfId = await createExtStore(api.storage.local, world.upstash.baseUrl, P).get('deviceId');

    vi.stubGlobal('chrome', api);
    const { renderOptions } = await import('../../ui/options.js');
    const root = createRoot();
    await renderOptions(root);
    await flush();
    const section = findAll(root, (el) => el.tagName === 'SECTION' && el.getAttribute('aria-labelledby') === 'dev-h')[0];
    const items = findAll(section, (el) => el.tagName === 'LI').map((li) => li.textContent);
    expect(items.some((t) => t.includes('laptop (chrome, this device)'))).toBe(true);
    expect(items.some((t) => t.includes('desktop (firefox)') && !t.includes('this device'))).toBe(true);

    const otherItem = findAll(section, (el) => el.tagName === 'LI' && el.textContent.includes('desktop'))[0];
    button(otherItem, 'Forget').click();
    button(otherItem, 'Yes, forget it').click();
    await flush();
    const registry = world.upstash.dump()[`${P}devices`];
    expect(Object.keys(registry)).toEqual([selfId]);
    expect(otherId).not.toBe(selfId);

    // The status reply renders the last run.
    const status = findAll(root, (el) => el.getAttribute('class') === 'status-text')[0].textContent;
    expect(status).toMatch(/Pulled changes|Up to date|Pushed changes/);
  });

  it('the Connection form saves through the real store, and Sync now and a local edit reach the server', async () => {
    world = createWorld();
    stubLocks();
    vi.stubGlobal('fetch', world.upstash.fetch);
    const { api, browser } = createExtensionApi('chrome');
    registerListeners(api);
    await browser.api.create({ parentId: '1', title: 'first', url: 'https://first.example/' });
    vi.stubGlobal('chrome', api);
    const { renderOptions } = await import('../../ui/options.js');
    const root = createRoot();
    await renderOptions(root);
    await flush();

    const field = (name) => findAll(root, (el) => el.tagName === 'INPUT' && el.getAttribute('name') === name)[0];
    type(field('endpoint'), world.upstash.baseUrl);
    type(field('token'), TOKEN);
    type(field('deviceName'), 'laptop');
    type(field('pollMinutes'), '3');
    findAll(root, (el) => el.tagName === 'FORM')[0].dispatchEvent(makeEvent('submit'));
    await flush();
    expect(await loadSettings(api.storage.local)).toMatchObject({
      endpoint: world.upstash.baseUrl, token: TOKEN, prefix: P, deviceName: 'laptop', pollMinutes: 3, commitMode: 'multi-exec',
    });
    expect(api.alarms.map.get('poll')).toMatchObject({ periodInMinutes: 3 });

    button(root, 'Sync now').click();
    await flush();
    expect(world.upstash.type(`${P}snap:1`)).toBe('string');
    expect(findAll(root, (el) => el.getAttribute('class') === 'status-text')[0].textContent).toBe('Pushed changes.');

    // A local edit through the real listeners: dirty, a debounce alarm, then a push another device pulls.
    await browser.api.create({ parentId: '1', title: 'second', url: 'https://second.example/' });
    await flush();
    const store = createExtStore(api.storage.local, world.upstash.baseUrl, P);
    expect(await store.get('dirty')).toBe(true);
    expect(api.alarms.map.has('debounce')).toBe(true);
    await api.alarms.onAlarm.emit({ name: 'debounce' });
    expect(world.upstash.admin(['ZSCORE', `${P}head`, 'h'])).toBe('2');
    const other = await world.extDevice('firefox');
    expect(await other.run('installed')).toMatchObject({ status: 'pulled', v: 2 });
    expect(sorted(browserUrls(other.browser))).toEqual(['https://first.example/', 'https://second.example/']);
  });
});
