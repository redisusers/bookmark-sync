import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBookmarks } from './fakes/bookmarks.js';
import { createFakeStorage } from './helpers/storage.js';
import { createFakeUpstash } from './fakes/upstash.js';
import { DEFAULT_SETTINGS, createExtStore, loadSettings, saveSettings } from '../src/ext/store.js';
import { buildMeta, newEpochId } from '../src/core/codec.js';

/* The engine is replaced: these tests cover the background wiring only. */
const engine = vi.hoisted(() => ({
  run: /** @type {import('vitest').Mock} */ (null),
  applying: false,
}));
vi.mock('../src/ext/engine.js', () => ({
  LOCK_NAME: 'bookmark-sync',
  backupTree: async () => '[]',
  createEngine: () => ({
    run: (...args) => engine.run(...args),
    setApplying: (v) => void (engine.applying = v),
    isApplying: () => engine.applying,
  }),
}));

const { ALARM_DEBOUNCE, ALARM_POLL, backoffMinutes, debounceMinutes, registerListeners } = await import('../src/ext/background.js');

const NOW = 1_700_000_000_000;

/* Lets fire-and-forget listener tasks finish (the fake bookmarks events do not return them). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const EP = 'https://db.example.upstash.io';

function event() {
  /** @type {((...args: unknown[]) => unknown)[]} */
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => void listeners.push(fn),
    /* Calls every listener and waits for the tasks they return. */
    emit: (...args) => Promise.all(listeners.map((fn) => fn(...args))),
  };
}

/* @param {'chrome' | 'firefox'} mode */
function createExtension(mode = 'chrome') {
  const browser = createFakeBookmarks({ mode });
  const alarms = new Map();
  const api = {
    runtime: { id: 'test', onStartup: event(), onInstalled: event(), onMessage: event() },
    alarms: {
      map: alarms,
      create: vi.fn(async (name, info) => void alarms.set(name, { name, ...info })),
      get: async (name) => alarms.get(name),
      clear: vi.fn(async (name) => alarms.delete(name)),
      onAlarm: event(),
    },
    idle: { queryState: vi.fn(async () => 'active') },
    action: { setBadgeText: vi.fn(async () => {}), setBadgeBackgroundColor: vi.fn(async () => {}) },
    notifications: { create: vi.fn(async () => 'id') },
    storage: { local: createFakeStorage() },
    bookmarks: browser.api,
  };
  return { api, browser };
}

/* Configures the extension; `joined: false` leaves the scope before its first sync. */
async function configure(api, { joined = true, ...extra } = {}) {
  await saveSettings(api.storage.local, { ...DEFAULT_SETTINGS, endpoint: EP, token: 't', ...extra });
  const store = createExtStore(api.storage.local, EP, extra.prefix ?? 'bookmarks:');
  if (joined) await store.set('meta', buildMeta({ epoch: newEpochId(), enc: 'none' }));
  return store;
}

/* Debounce alarms created so far. */
const debounces = (api) => api.alarms.create.mock.calls.filter(([n]) => n === ALARM_DEBOUNCE);

/* Sends a UI message the way `runtime.sendMessage` does. */
function send(api, msg) {
  return new Promise((resolve) => {
    const [listener] = api.runtime.onMessage.listeners;
    expect(listener(msg, {}, resolve)).toBe(true);
  });
}

beforeEach(() => {
  engine.run = vi.fn(async () => ({ status: 'idle', v: 1, commands: 1 }));
  engine.applying = false;
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});
afterEach(() => vi.restoreAllMocks());

describe('debounceMinutes and backoffMinutes', () => {
  it('sizes the debounce by the compressed snapshot', () => {
    expect(debounceMinutes(0)).toBe(0.5);
    expect(debounceMinutes(250 * 1024 - 1)).toBe(0.5);
    expect(debounceMinutes(250 * 1024)).toBe(2);
    expect(debounceMinutes(1024 * 1024)).toBe(2);
    expect(debounceMinutes(1024 * 1024 + 1)).toBe(5);
  });

  it('grows the backoff monotonically up to 16 × the poll interval', () => {
    expect(backoffMinutes(0, 5)).toBe(0);
    let prev = 0;
    for (let f = 1; f <= 10; f++) {
      const m = backoffMinutes(f, 5);
      expect(m).toBeGreaterThanOrEqual(prev);
      expect(m).toBeLessThanOrEqual(80);
      prev = m;
    }
    expect(backoffMinutes(10, 5)).toBe(80);
    expect(backoffMinutes(10, 1)).toBe(16);
  });
});

describe('registerListeners', () => {
  it('registers every listener synchronously, including Chrome import events', () => {
    const { api } = createExtension('chrome');
    const names = ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered', 'onImportBegan', 'onImportEnded'];
    const spies = names.map((name) => vi.spyOn(api.bookmarks[name], 'addListener'));
    registerListeners(api);
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);
    expect(api.alarms.onAlarm.listeners).toHaveLength(1);
    expect(api.runtime.onStartup.listeners).toHaveLength(1);
    expect(api.runtime.onInstalled.listeners).toHaveLength(1);
    expect(api.runtime.onMessage.listeners).toHaveLength(1);
  });

  it('works on Firefox, which lacks the reorder and import events', async () => {
    const { api, browser } = createExtension('firefox');
    registerListeners(api);
    const store = await configure(api);
    await browser.api.create({ parentId: 'toolbar_____', title: 'x', url: 'https://x.example/' });
    await settle();
    expect(await store.get('dirty')).toBe(true);
  });

  it('on install creates the poll alarm with the configured period and runs', async () => {
    const { api } = createExtension();
    registerListeners(api);
    await configure(api, { pollMinutes: 10 });
    await api.runtime.onInstalled.emit({ reason: 'install' });
    expect(api.alarms.map.get(ALARM_POLL)).toMatchObject({ periodInMinutes: 10 });
    expect(engine.run).toHaveBeenCalledWith('installed', undefined);
    await api.runtime.onStartup.emit();
    expect(engine.run).toHaveBeenLastCalledWith('startup', undefined);
    expect(api.alarms.create.mock.calls.filter(([n]) => n === ALARM_POLL)).toHaveLength(2);
  });

  it('checks the poll alarm on every background start, even without startup or install events', async () => {
    const { api } = createExtension();
    await configure(api, { pollMinutes: 7 });
    registerListeners(api);
    await settle();
    expect(api.alarms.map.get(ALARM_POLL)).toMatchObject({ periodInMinutes: 7 });
    registerListeners(api);
    await settle();
    expect(api.alarms.create.mock.calls.filter(([n]) => n === ALARM_POLL)).toHaveLength(1);
  });

  it('runs no automatic trigger before an explicit first sync, so encryption can be chosen first', async () => {
    const { api } = createExtension();
    registerListeners(api);
    const store = await configure(api, { joined: false });
    await api.runtime.onInstalled.emit({ reason: 'install' });
    await api.runtime.onStartup.emit();
    await api.alarms.onAlarm.emit({ name: ALARM_POLL });
    await api.alarms.onAlarm.emit({ name: ALARM_DEBOUNCE });
    expect(engine.run).not.toHaveBeenCalled();
    expect(await send(api, { type: 'status' })).toMatchObject({ started: false, encrypted: null });
    await send(api, { type: 'sync-now' });
    expect(engine.run).toHaveBeenCalledWith('manual', undefined);
    await store.set('meta', buildMeta({ epoch: newEpochId(), enc: 'none' }));
    await api.alarms.onAlarm.emit({ name: ALARM_POLL });
    expect(engine.run).toHaveBeenLastCalledWith('poll', undefined);
  });

  describe('bookmark events', () => {
    it('set dirty and arm a size-aware debounce', async () => {
      const { api } = createExtension();
      registerListeners(api);
      const store = await configure(api);
      api.bookmarks.onCreated.emit('9', {});
      await settle();
      expect(await store.get('dirty')).toBe(true);
      expect(api.alarms.map.get(ALARM_DEBOUNCE)).toMatchObject({ delayInMinutes: 0.5 });
      await store.setExt('lastSnapshotBytes', 500 * 1024);
      api.bookmarks.onMoved.emit('9', {});
      await settle();
      expect(api.alarms.map.get(ALARM_DEBOUNCE)).toMatchObject({ delayInMinutes: 2 });
    });

    it('do nothing while applying or when not configured', async () => {
      const { api } = createExtension();
      registerListeners(api);
      api.bookmarks.onCreated.emit('9', {});
      await settle();
      expect(debounces(api)).toHaveLength(0);
      const store = await configure(api);
      engine.applying = true;
      api.bookmarks.onChanged.emit('9', {});
      await settle();
      expect(await store.get('dirty')).toBe(false);
      expect(debounces(api)).toHaveLength(0);
    });

    it('during an apply arm the debounce once after the run, when the edit left dirty set', async () => {
      const { api } = createExtension();
      registerListeners(api);
      const store = await configure(api);
      engine.run = vi.fn(async () => {
        engine.applying = true;
        api.bookmarks.onChanged.emit('9', {});
        api.bookmarks.onMoved.emit('9', {});
        await settle();
        engine.applying = false;
        await store.set('dirty', true); // the post-apply check found the user's edit
        return { status: 'pulled', v: 2, commands: 3 };
      });
      await send(api, { type: 'sync-now' });
      expect(debounces(api)).toHaveLength(1);

      // Only our own apply's events: the run ends clean, so no extra run is armed.
      engine.run = vi.fn(async () => {
        engine.applying = true;
        api.bookmarks.onChanged.emit('9', {});
        await settle();
        engine.applying = false;
        await store.set('dirty', false);
        return { status: 'pulled', v: 3, commands: 3 };
      });
      await send(api, { type: 'sync-now' });
      expect(debounces(api)).toHaveLength(1);
    });

    it('are held during a Chrome import, which arms the debounce once it ends', async () => {
      const { api } = createExtension();
      registerListeners(api);
      const store = await configure(api);
      api.alarms.map.set(ALARM_DEBOUNCE, { name: ALARM_DEBOUNCE });
      api.bookmarks.onImportBegan.emit();
      await settle();
      expect(api.alarms.map.has(ALARM_DEBOUNCE)).toBe(false);
      api.bookmarks.onCreated.emit('9', {});
      await settle();
      expect(debounces(api)).toHaveLength(0);
      api.bookmarks.onImportEnded.emit();
      await settle();
      expect(await store.get('dirty')).toBe(true);
      expect(api.alarms.map.get(ALARM_DEBOUNCE)).toMatchObject({ delayInMinutes: 0.5 });
    });
  });

  describe('alarms', () => {
    it('skip the poll while the screen is locked, but not the debounce', async () => {
      const { api } = createExtension();
      registerListeners(api);
      await configure(api);
      api.idle.queryState.mockResolvedValue('locked');
      await api.alarms.onAlarm.emit({ name: ALARM_POLL });
      expect(engine.run).not.toHaveBeenCalled();
      await api.alarms.onAlarm.emit({ name: ALARM_DEBOUNCE });
      expect(engine.run).toHaveBeenCalledWith('debounce', undefined);
      api.idle.queryState.mockResolvedValue('idle');
      await api.alarms.onAlarm.emit({ name: ALARM_POLL });
      expect(engine.run).toHaveBeenLastCalledWith('poll', undefined);
    });

    it('do not run when not configured', async () => {
      const { api } = createExtension();
      registerListeners(api);
      await api.alarms.onAlarm.emit({ name: ALARM_POLL });
      expect(engine.run).not.toHaveBeenCalled();
    });

    it('back off only on a backoff stop, skip runs during it, and clear it on success', async () => {
      const { api } = createExtension();
      registerListeners(api);
      const store = await configure(api, { pollMinutes: 5 });
      engine.run.mockResolvedValue({ status: 'stopped', stop: 'backoff', message: 'rate limited', commands: 1 });
      await api.alarms.onAlarm.emit({ name: ALARM_POLL });
      expect(await store.getExt('backoff')).toEqual({ failures: 1, until: NOW + 5 * 60_000 });
      expect(api.action.setBadgeText).toHaveBeenLastCalledWith({ text: '…' });
      expect(api.notifications.create).not.toHaveBeenCalled();

      await api.alarms.onAlarm.emit({ name: ALARM_POLL });
      await api.alarms.onAlarm.emit({ name: ALARM_DEBOUNCE });
      expect(engine.run).toHaveBeenCalledTimes(1);

      vi.mocked(Date.now).mockReturnValue(NOW + 6 * 60_000);
      await api.alarms.onAlarm.emit({ name: ALARM_POLL });
      expect(await store.getExt('backoff')).toEqual({ failures: 2, until: NOW + 6 * 60_000 + 10 * 60_000 });

      vi.mocked(Date.now).mockReturnValue(NOW + 30 * 60_000);
      engine.run.mockResolvedValue({ status: 'stopped', stop: 'needs-confirm', message: 'confirm', commands: 2 });
      await api.alarms.onAlarm.emit({ name: ALARM_POLL });
      expect(await store.getExt('backoff')).toBeNull();
    });
  });

  describe('badge and notifications', () => {
    it('notify once per new stop reason and clear the badge on success', async () => {
      const { api } = createExtension();
      registerListeners(api);
      await configure(api);
      engine.run.mockResolvedValue({ status: 'stopped', stop: 'needs-confirm', message: 'confirm the removal', commands: 2 });
      await send(api, { type: 'sync-now' });
      expect(api.action.setBadgeText).toHaveBeenLastCalledWith({ text: '?' });
      expect(api.notifications.create).toHaveBeenCalledTimes(1);
      expect(api.notifications.create.mock.calls[0][1]).toMatchObject({ type: 'basic', message: 'confirm the removal' });
      expect(api.notifications.create.mock.calls[0][1].iconUrl).toMatch(/^data:image\/png/);
      await send(api, { type: 'sync-now' });
      expect(api.notifications.create).toHaveBeenCalledTimes(1);

      engine.run.mockResolvedValue({ status: 'stopped', stop: 'flushed', message: 'flushed', commands: 1 });
      await send(api, { type: 'sync-now' });
      expect(api.action.setBadgeText).toHaveBeenLastCalledWith({ text: '!' });
      expect(api.notifications.create).toHaveBeenCalledTimes(2);

      engine.run.mockResolvedValue({ status: 'pulled', v: 3, commands: 2 });
      await send(api, { type: 'sync-now' });
      expect(api.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
      engine.run.mockResolvedValue({ status: 'stopped', stop: 'flushed', message: 'flushed', commands: 1 });
      await send(api, { type: 'sync-now' });
      expect(api.notifications.create).toHaveBeenCalledTimes(3);
    });

    it('turn an engine exception into a stopped result', async () => {
      const { api } = createExtension();
      registerListeners(api);
      await configure(api);
      engine.run.mockRejectedValue(new Error('boom'));
      expect(await send(api, { type: 'sync-now' })).toMatchObject({ status: 'stopped', message: 'boom' });
      expect(api.action.setBadgeText).toHaveBeenLastCalledWith({ text: '!' });
      expect(api.notifications.create).not.toHaveBeenCalled();
    });
  });

  describe('messages', () => {
    it('status reports configuration, the last result, and the scoped state', async () => {
      const { api } = createExtension();
      registerListeners(api);
      expect(await send(api, { type: 'status' })).toMatchObject({ configured: false, last: null });
      const store = await configure(api);
      await store.set('lastV', 4);
      await store.set('needsConfirm', /** @type {never} */ ({ summary: [{ gid: 'g', t: 'b', n: 'x', count: 1, side: 'local' }], v: 4, ts: 1 }));
      await store.setExt('backoff', { failures: 1, until: 99 });
      await store.setExt('staleVersions', [1, 2]);
      await send(api, { type: 'sync-now' });
      expect(await send(api, { type: 'status' })).toEqual({
        configured: true,
        last: { status: 'idle', v: 1, commands: 1 },
        lastV: 4,
        needsConfirm: [{ gid: 'g', t: 'b', n: 'x', count: 1, side: 'local' }],
        conflicts: [],
        backoffUntil: null,
        started: true,
        encrypted: false,
        staleVersions: [1, 2],
      });
    });

    it('a last result from another endpoint or prefix is neither shown nor acted on', async () => {
      const upstash = createFakeUpstash({ baseUrl: EP, users: [{ token: 't' }] });
      vi.stubGlobal('fetch', upstash.fetch);
      try {
        const { api } = createExtension();
        registerListeners(api);
        await configure(api, { prefix: 'bookmarks-old:' });
        engine.run.mockResolvedValueOnce({ status: 'stopped', stop: 'foreign-slot', message: 'foreign', detail: { v: 7 }, commands: 2 });
        await send(api, { type: 'sync-now' });
        expect((await send(api, { type: 'status' })).last).toMatchObject({ stop: 'foreign-slot' });

        await configure(api, { prefix: 'bookmarks:' });
        upstash.admin(['SET', 'bookmarks:snap:7', 'valid']);
        expect(await send(api, { type: 'settings-changed' })).toEqual({ ok: true });
        expect(api.action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
        expect((await send(api, { type: 'status' })).last).toBeNull();
        expect(await send(api, { type: 'delete-foreign-slot' })).toEqual({ error: 'no foreign snapshot to delete' });
        expect(upstash.type('bookmarks:snap:7')).toBe('string');
        expect(await send(api, { type: 'confirm-weaken' })).toEqual({ error: expect.stringMatching(/no encryption change/) });
        expect(engine.run).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('delete-stale deletes the old-epoch snapshots of a won epoch change', async () => {
      const upstash = createFakeUpstash({ baseUrl: EP, users: [{ token: 't' }] });
      vi.stubGlobal('fetch', upstash.fetch);
      try {
        const { api } = createExtension();
        registerListeners(api);
        const store = await configure(api);
        expect(await send(api, { type: 'delete-stale' })).toEqual({ error: 'no old snapshots to delete' });
        upstash.admin(['SET', 'bookmarks:snap:1', 'old']);
        upstash.admin(['SET', 'bookmarks:snap:2', 'old']);
        upstash.admin(['SET', 'bookmarks:snap:3', 'new']);
        upstash.admin(['ZADD', 'bookmarks:head', '3', 'h']);
        await store.set('lastV', 3);
        await store.setExt('staleVersions', [1, 2]);
        expect(await send(api, { type: 'delete-stale' })).toEqual({ ok: true, deleted: 2 });
        expect(upstash.type('bookmarks:snap:1')).toBe('none');
        expect(upstash.type('bookmarks:snap:2')).toBe('none');
        expect(upstash.type('bookmarks:snap:3')).toBe('string');
        expect(await store.getExt('staleVersions')).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('route the run triggers and their options to the engine', async () => {
      const { api } = createExtension();
      registerListeners(api);
      await configure(api);
      await send(api, { type: 'approve' });
      expect(engine.run).toHaveBeenLastCalledWith('approve', undefined);
      await send(api, { type: 'replace-remote' });
      expect(engine.run).toHaveBeenLastCalledWith('replace-remote', undefined);
      await send(api, { type: 'epoch-change', enc: 'aes-gcm', passphrase: 'pw', reseed: true });
      expect(engine.run).toHaveBeenLastCalledWith('epoch-change', { epochChange: { enc: 'aes-gcm', passphrase: 'pw', reseed: true } });
      await send(api, { type: 'epoch-change', enc: 'none', allowWeaken: true });
      expect(engine.run).toHaveBeenLastCalledWith('epoch-change', { epochChange: { enc: 'none', allowWeaken: true } });
      // Unlock creates a new profile encrypted; the reply says whether the profile is encrypted.
      expect(await send(api, { type: 'set-passphrase', passphrase: 'pw2' })).toMatchObject({ status: 'idle', encrypted: false });
      expect(engine.run).toHaveBeenLastCalledWith('manual', { passphrase: 'pw2', enc: 'aes-gcm' });
      engine.run.mockResolvedValueOnce({ status: 'stopped', stop: 'epoch-confirm', message: 'weakened', commands: 2 });
      await send(api, { type: 'sync-now' });
      await send(api, { type: 'confirm-weaken' });
      expect(engine.run).toHaveBeenLastCalledWith('manual', { confirmWeaken: true });
    });

    it('delete-stale refuses after a flush, when the numbers may name another profile\'s snapshots', async () => {
      const upstash = createFakeUpstash({ baseUrl: EP, users: [{ token: 't' }] });
      vi.stubGlobal('fetch', upstash.fetch);
      try {
        const { api } = createExtension();
        registerListeners(api);
        const store = await configure(api);
        await store.set('lastV', 3);
        await store.setExt('staleVersions', [1, 2]);
        // Flushed, then another device created a new profile at version 1.
        upstash.admin(['SET', 'bookmarks:snap:1', 'live']);
        upstash.admin(['ZADD', 'bookmarks:head', '1', 'h']);
        expect(await send(api, { type: 'delete-stale' })).toEqual({ error: expect.stringMatching(/server changed/) });
        expect(upstash.type('bookmarks:snap:1')).toBe('string');
        expect(await store.getExt('staleVersions')).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('pick-roots before the first sync only saves the preference', async () => {
      const { api } = createExtension();
      registerListeners(api);
      const store = await configure(api, { joined: false });
      expect(await send(api, { type: 'pick-roots', rootSet: 'account' })).toEqual({ ok: true });
      expect((await loadSettings(api.storage.local)).rootSet).toBe('account');
      expect(await store.getExt('pinned')).toBeNull();
      expect(engine.run).not.toHaveBeenCalled();
    });

    it('pick-roots saves the preference, unpins the roots and syncs', async () => {
      const { api } = createExtension();
      registerListeners(api);
      const store = await configure(api);
      await store.setExt('pinned', /** @type {never} */ ({ kind: 'chrome', set: 'local', toolbar: '1', menu: null, other: '2', mobile: '3' }));
      await send(api, { type: 'pick-roots', rootSet: 'account' });
      expect((await loadSettings(api.storage.local)).rootSet).toBe('account');
      expect(await store.getExt('pinned')).toBeNull();
      expect(engine.run).toHaveBeenLastCalledWith('manual', undefined);
    });

    it('settings-changed re-creates the poll alarm with the new period', async () => {
      const { api } = createExtension();
      registerListeners(api);
      await configure(api, { pollMinutes: 5 });
      await send(api, { type: 'settings-changed' });
      await saveSettings(api.storage.local, { ...(await loadSettings(api.storage.local)), pollMinutes: 99 });
      expect(await send(api, { type: 'settings-changed' })).toEqual({ ok: true });
      expect(api.alarms.map.get(ALARM_POLL)).toMatchObject({ periodInMinutes: 15 });
    });

    it('backup always returns the current tree; the stored copy has its own message', async () => {
      const { api } = createExtension('firefox');
      registerListeners(api);
      expect(await send(api, { type: 'first-sync-backup' })).toEqual({ error: expect.stringMatching(/No backup/) });
      await api.storage.local.set({ backup: { scope: 's', ts: 1, json: '"saved"' } });
      const current = await send(api, { type: 'backup' });
      expect(JSON.parse(current.json)[0].id).toBe('root________');
      expect(await send(api, { type: 'first-sync-backup' })).toEqual({ json: '"saved"', ts: 1 });
    });

    it('lists and forgets devices through the registry', async () => {
      const upstash = createFakeUpstash({ baseUrl: EP, users: [{ token: 't' }] });
      vi.stubGlobal('fetch', upstash.fetch);
      try {
        const { api } = createExtension();
        registerListeners(api);
        const store = await configure(api);
        await store.set('deviceId', 'SELFSELFSELFSELF');
        const entry = JSON.stringify({ name: 'Laptop', kind: 'firefox', lastCommit: { v: 3, ts: 9 } });
        upstash.admin(['HSET', 'bookmarks:devices', 'OTHEROTHEROTHERX', entry]);
        expect(await send(api, { type: 'list-devices' })).toEqual({
          self: 'SELFSELFSELFSELF',
          devices: { OTHEROTHEROTHERX: { name: 'Laptop', kind: 'firefox', lastCommit: { v: 3, ts: 9 } } },
        });
        expect(await send(api, { type: 'forget-device', deviceId: 'OTHEROTHEROTHERX' })).toEqual({ ok: true });
        expect((await send(api, { type: 'list-devices' })).devices).toEqual({});
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('delete-foreign-slot deletes the slot the last run named, then syncs', async () => {
      const upstash = createFakeUpstash({ baseUrl: EP, users: [{ token: 't' }] });
      vi.stubGlobal('fetch', upstash.fetch);
      try {
        const { api } = createExtension();
        registerListeners(api);
        await configure(api);
        upstash.admin(['SET', 'bookmarks:snap:5', 'foreign']);
        engine.run.mockResolvedValueOnce({ status: 'stopped', stop: 'foreign-slot', message: 'foreign', detail: { v: 5 }, commands: 2 });
        await send(api, { type: 'sync-now' });
        await send(api, { type: 'delete-foreign-slot' });
        expect(upstash.type('bookmarks:snap:5')).toBe('none');
        expect(engine.run).toHaveBeenLastCalledWith('manual', undefined);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('answers errors for unknown messages, unconfigured registry calls and a missing foreign slot', async () => {
      const { api } = createExtension();
      registerListeners(api);
      expect(await send(api, { type: 'nope' })).toEqual({ error: 'unknown message' });
      expect(await send(api, { type: 'list-devices' })).toEqual({ error: expect.stringMatching(/not configured/) });
      await configure(api);
      expect(await send(api, { type: 'delete-foreign-slot' })).toEqual({ error: 'no foreign snapshot to delete' });
    });
  });
});
