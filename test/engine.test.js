import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { LOCK_NAME, backupTree, createEngine } from '../src/ext/engine.js';
import { DEFAULT_SETTINGS, createExtStore, loadSettings, saveSettings } from '../src/ext/store.js';
import { createFakeBookmarks } from './fakes/bookmarks.js';
import { createFakeUpstash } from './fakes/upstash.js';
import { createFakeStorage } from './helpers/storage.js';

/** @import { BrowserNode } from '../src/ext/roots.js' */

/* A non-re-entrant mutex like a Web Lock: a nested request would deadlock. */
function createLock() {
  let tail = Promise.resolve();
  const names = [];
  let held = false;
  return {
    names,
    /* @template T @param {string} name @param {() => Promise<T>} fn @returns {Promise<T>} */
    request(name, fn) {
      names.push(name);
      if (held) throw new Error('lock is not re-entrant');
      const run = tail.then(async () => {
        held = true;
        try {
          return await fn();
        } finally {
          held = false;
        }
      });
      tail = run.catch(() => {});
      return run;
    },
  };
}

/*
 * One device: its browser, storage and engine, on a shared fake Upstash.
 * @param {ReturnType<typeof createFakeUpstash>} upstash
 * @param {'chrome' | 'firefox'} mode
 * @param {Partial<import('../src/ext/store.js').Settings>} [settings]
 */
async function device(upstash, mode, settings = {}) {
  const browser = createFakeBookmarks({ mode });
  const storage = createFakeStorage();
  await saveSettings(storage, { ...DEFAULT_SETTINGS, endpoint: upstash.baseUrl, token: 'test-token', deviceName: mode, ...settings });
  const lock = createLock();
  const engine = createEngine({
    bookmarks: browser.api, storage, fetch: upstash.fetch, lock: (name, fn) => lock.request(name, fn),
  });
  const s = await loadSettings(storage);
  return { browser, storage, engine, lock, store: () => createExtStore(storage, s.endpoint, s.prefix) };
}

const roots = (mode) => (mode === 'chrome'
  ? { toolbar: '1', other: '2', mobile: '3' }
  : { toolbar: 'toolbar_____', other: 'unfiled_____', mobile: 'mobile______', menu: 'menu________' });

/* The synced roots as plain {title, url, children} trees, without ids. */
function shape(browser) {
  const top = browser.snapshot().children;
  /* @param {BrowserNode} n */
  const conv = (n) => (n.url !== undefined ? { n: n.title, u: n.url } : { n: n.title, c: (n.children ?? []).map(conv) });
  /* @param {string} id */
  const kids = (id) => (top.find((c) => c.id === id)?.children ?? []).map(conv);
  const r = roots(browser.mode);
  return { toolbar: kids(r.toolbar), other: kids(r.other) };
}

describe('engine', () => {
  it('stops without a command when not configured', async () => {
    const engine = createEngine({ bookmarks: createFakeBookmarks().api, storage: createFakeStorage(), lock: vi.fn() });
    expect(await engine.run('poll')).toEqual({ status: 'stopped', message: expect.stringMatching(/not configured/), commands: 0 });
  });

  it('first sync on an empty server pushes v1, under the lock, and keeps a backup', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'Example', url: 'https://example.com/' });
    const result = await a.engine.run('installed');
    expect(result).toMatchObject({ status: 'pushed', v: 1 });
    expect(a.lock.names).toEqual([LOCK_NAME]);
    expect(upstash.type('bookmarks:snap:1')).toBe('string');
    const { backup } = await a.storage.get('backup');
    expect(JSON.parse(backup.json)[0].id).toBe('0');
    expect(await a.store().getExt('pendingApply')).toBeNull();
  });

  it('two devices converge (Chrome and Firefox) and an idle run sends exactly one command', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'firefox');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    const folder = await b.browser.api.create({ parentId: 'toolbar_____', title: 'Folder' });
    await b.browser.api.create({ parentId: folder.id, title: 'B', url: 'https://b.example/' });

    expect((await a.engine.run('startup')).status).toBe('pushed');
    expect((await b.engine.run('startup')).status).toBe('pushed');
    expect((await a.engine.run('poll')).status).toBe('pulled');
    expect(shape(a.browser)).toEqual(shape(b.browser));
    expect(shape(a.browser).toolbar).toHaveLength(2);

    upstash.clearLog();
    const idle = await a.engine.run('poll');
    expect(idle).toMatchObject({ status: 'idle', commands: 1 });
    expect(upstash.log.map((e) => e.name)).toEqual(['ZSCORE']);
    expect((await b.engine.run('poll')).commands).toBe(1);
  });

  it('a debounce run forces dirty, so an edit is pushed even after dirty was cleared', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'New', url: 'https://new.example/' });
    await a.store().set('dirty', false);
    expect((await a.engine.run('poll')).status).toBe('idle');
    expect(await a.engine.run('debounce')).toMatchObject({ status: 'pushed', v: 2 });
  });

  it('flags applying while it applies and clears it afterwards', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    await a.engine.run('installed');
    const seen = [];
    b.browser.api.onCreated.addListener(() => void seen.push(b.engine.isApplying()));
    await b.engine.run('installed');
    expect(seen).toEqual([true]);
    expect(b.engine.isApplying()).toBe(false);
  });

  it('an aborted apply leaves pendingApply and base untouched, and the rerun converges without duplicates', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    for (const n of ['one', 'two', 'three']) await a.browser.api.create({ parentId: '1', title: n, url: `https://${n}.example/` });
    await a.engine.run('installed');
    await b.engine.run('installed');

    for (const n of ['four', 'five']) await a.browser.api.create({ parentId: '1', title: n, url: `https://${n}.example/` });
    await a.engine.run('debounce');
    b.browser.failNext({ method: 'create', match: ([d]) => d.title === 'five' });
    const failed = await b.engine.run('poll');
    expect(failed.status).toBe('stopped');
    expect(await b.store().getExt('pendingApply')).toMatchObject({ v: 2 });
    expect(await b.store().get('lastV')).toBe(1);

    expect((await b.engine.run('poll')).status).not.toBe('stopped');
    expect(await b.store().getExt('pendingApply')).toBeNull();
    expect(shape(b.browser)).toEqual(shape(a.browser));
    expect(shape(b.browser).toolbar).toHaveLength(5);
  });

  it('a pending apply makes the next run skip the idle shortcut', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'X', url: 'https://x.example/' });
    await a.store().setExt('pendingApply', { v: 1, hash: 'h' });
    expect(await a.engine.run('poll')).toMatchObject({ status: 'pushed', v: 2 });
  });

  it('a pendingApply left by a worker killed after the apply finished is cleared by the next idle run', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'X', url: 'https://x.example/' });
    await a.engine.run('installed');
    await a.store().setExt('pendingApply', { v: 1, hash: 'h' });
    expect(await a.engine.run('poll')).toMatchObject({ status: 'idle', v: 1 });
    expect(await a.store().getExt('pendingApply')).toBeNull();
    expect(await a.store().get('dirty')).toBe(false);
  });

  it('stops with roots-changed when a pinned root vanishes', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.engine.run('installed');
    a.browser.vanish('3');
    await a.store().set('dirty', true);
    expect(await a.engine.run('poll')).toMatchObject({ status: 'stopped', stop: 'roots-changed' });
  });

  it('a prefix change clears the old scope and the next run is a first sync on the new prefix', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    await a.engine.run('installed');
    const oldStore = a.store();
    await oldStore.setExt('pendingApply', { v: 1, hash: 'h' });
    // Change the settings behind saveSettings' back: the engine's scope check still clears.
    await a.storage.set({ settings: { ...(await loadSettings(a.storage)), prefix: 'work:' } });
    expect(await a.engine.run('manual')).toMatchObject({ status: 'pushed', v: 1 });
    expect(upstash.type('work:snap:1')).toBe('string');
    expect(await oldStore.get('lastV')).toBe(0);
    expect(await oldStore.getExt('pendingApply')).toBeNull();
  });

  it('replace-local makes the local tree equal the remote one', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    const b = await device(upstash, 'firefox');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'A', url: 'https://a.example/' });
    await a.engine.run('installed');
    await b.engine.run('installed');
    await b.browser.api.create({ parentId: 'toolbar_____', title: 'local only', url: 'https://local.example/' });
    const result = await b.engine.run('replace-local');
    expect(result.status).not.toBe('stopped');
    expect(shape(b.browser)).toEqual(shape(a.browser));
  });

  it('logs conflicts in the conflict log', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    const b = await device(upstash, 'firefox');
    const mark = await a.browser.api.create({ parentId: 'toolbar_____', title: 'T', url: 'https://t.example/' });
    await a.engine.run('installed');
    await b.engine.run('installed');
    const [onB] = await b.browser.api.getChildren('toolbar_____');
    await a.browser.api.update(mark.id, { title: 'from A' });
    await b.browser.api.update(onB.id, { title: 'from B' });
    await a.engine.run('debounce');
    await b.engine.run('debounce');
    const log = await b.store().getExt('conflictLog');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ field: 'n', local: 'from B', remote: 'from A' });
  });

  it('holds a mass delete for confirmation, then applies it on the approve trigger', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    for (let i = 0; i < 60; i++) await a.browser.api.create({ parentId: '2', title: `n${i}`, url: `https://n${i}.example/` });
    await a.engine.run('installed');
    await b.engine.run('installed');
    for (const child of await a.browser.api.getChildren('2')) await a.browser.api.remove(child.id);
    const held = await a.engine.run('debounce');
    expect(held).toMatchObject({ status: 'stopped', stop: 'needs-confirm' });
    expect(await a.store().get('needsConfirm')).not.toBeNull();
    expect(await a.engine.run('approve')).toMatchObject({ status: 'pushed' });
    expect(await a.store().get('needsConfirm')).toBeNull();
    expect((await b.engine.run('poll')).status).toBe('pulled');
    expect(await b.browser.api.getChildren('2')).toEqual([]);
  });

  it('keeps a bookmark Chrome cannot sync (a place: URL) and never pushes or removes it', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'Smart', url: 'place:sort=8' });
    await a.browser.api.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    expect((await a.engine.run('installed')).status).toBe('pushed');
    expect((await a.browser.api.getChildren('1')).map((c) => c.title)).toEqual(['Smart', 'A']);
    const b = await device(upstash, 'firefox');
    await b.engine.run('installed');
    expect(shape(b.browser).toolbar).toEqual([{ n: 'A', u: 'https://a.example/' }]);
    upstash.clearLog();
    await a.store().set('dirty', true);
    expect(await a.engine.run('poll')).toMatchObject({ status: 'idle', commands: 1 });
  });

  it('keeps a replace choice across a guard stop, so approving replaces instead of merging', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    const b = await device(upstash, 'chrome');
    await a.browser.api.create({ parentId: '1', title: 'shared', url: 'https://shared.example/' });
    await a.engine.run('installed');
    await b.engine.run('installed');
    for (let i = 0; i < 25; i++) await b.browser.api.create({ parentId: '2', title: `local${i}`, url: `https://l${i}.example/` });
    expect(await b.engine.run('replace-local')).toMatchObject({ status: 'stopped', stop: 'needs-confirm' });
    expect(await b.store().getExt('replaceMode')).toBe('replace-local');
    const approved = await b.engine.run('approve');
    expect(approved, JSON.stringify(approved)).toMatchObject({ status: 'pulled' });
    expect(await b.store().getExt('replaceMode')).toBeNull();
    expect(shape(b.browser)).toEqual(shape(a.browser));
    await a.engine.run('poll');
    expect(shape(a.browser).other).toEqual([]);
  });

  it('a worker dying mid-batch (idMap write lost) is resumed from the intent without duplicates', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    for (let i = 0; i < 5; i++) await a.browser.api.create({ parentId: 'toolbar_____', title: `n${i}`, url: `https://n${i}.example/` });
    await a.engine.run('installed');

    const b = await device(upstash, 'firefox');
    const set = b.storage.set;
    let dead = false;
    b.storage.set = async (items) => {
      if (dead || Object.keys(items).some((k) => k.endsWith(':idMap') && b.engine.isApplying())) {
        dead = true;
        throw new Error('worker killed');
      }
      return set(items);
    };
    expect((await b.engine.run('installed')).status).toBe('stopped');
    expect((await b.browser.api.getChildren('toolbar_____'))).toHaveLength(5);
    expect(await b.store().getExt('applyIntent')).toHaveLength(5);

    b.storage.set = set;
    const fresh = createEngine({ bookmarks: b.browser.api, storage: b.storage, fetch: upstash.fetch, lock: (n, fn) => fn() });
    expect((await fresh.run('startup')).status).not.toBe('stopped');
    expect(shape(b.browser)).toEqual(shape(a.browser));
    expect(await b.store().getExt('applyIntent')).toBeNull();
    upstash.clearLog();
    await fresh.run('poll');
    expect(upstash.log.map((e) => e.name)).toEqual(['ZSCORE']);
  });

  it('resumes an interrupted first sync with duplicate-URL siblings without duplicating them', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'chrome');
    for (const title of ['dup', 'dup', 'dup', 'other']) {
      await a.browser.api.create({ parentId: '1', title, url: title === 'other' ? 'https://o.example/' : 'https://dup.example/' });
    }
    await a.engine.run('installed');
    const b = await device(upstash, 'chrome');
    await b.browser.api.create({ parentId: '1', title: 'dup', url: 'https://dup.example/' });
    let creates = 0;
    b.browser.failNext({ method: 'create', match: () => ++creates === 2 });
    expect((await b.engine.run('installed')).status).toBe('stopped');
    expect((await b.engine.run('poll')).status).not.toBe('stopped');
    expect(shape(b.browser)).toEqual(shape(a.browser));
    expect(shape(b.browser).toolbar).toHaveLength(4);
    await a.engine.run('poll');
    expect(shape(a.browser).toolbar).toHaveLength(4);
  });

  it('records the Chrome menu placeholder in idMap, so re-picking the roots keeps the menu items in Menu', async () => {
    const upstash = createFakeUpstash();
    const ff = await device(upstash, 'firefox');
    const cr = await device(upstash, 'chrome');
    for (const n of ['m1', 'm2']) await ff.browser.api.create({ parentId: 'menu________', title: n, url: `https://${n}.example/` });
    await ff.engine.run('installed');
    expect(await cr.engine.run('installed')).toMatchObject({ status: 'pulled', v: 1 });
    const pinned = await cr.store().getExt('pinned');
    const idMap = await cr.store().getExt('idMap');
    expect(pinned.menu).not.toBeNull();
    expect(idMap.byGid.get('menu')).toBe(pinned.menu);
    expect(idMap.byLocal.get(pinned.menu)).toBe('menu');

    // The user picks the roots again (as after roots-changed): pinned is cleared.
    await cr.store().setExt('pinned', null);
    await cr.store().set('dirty', true);
    expect(await cr.engine.run('manual')).toMatchObject({ status: 'idle', v: 1 });
    expect((await cr.store().getExt('pinned')).menu).toBe(pinned.menu);
    const placeholders = (await cr.browser.api.getChildren('2')).filter((n) => n.title === 'Bookmarks Menu');
    expect(placeholders).toHaveLength(1);
    expect(await ff.engine.run('poll')).toMatchObject({ status: 'idle', v: 1 });
    expect((await ff.browser.api.getChildren('menu________')).map((n) => n.title)).toEqual(['m1', 'm2']);
  });

  it('a deleted placeholder is recreated and recorded in idMap in place of the old one', async () => {
    const upstash = createFakeUpstash();
    const ff = await device(upstash, 'firefox');
    const cr = await device(upstash, 'chrome');
    await ff.browser.api.create({ parentId: 'menu________', title: 'm1', url: 'https://m1.example/' });
    await ff.engine.run('installed');
    await cr.engine.run('installed');
    const old = (await cr.store().getExt('pinned')).menu;
    await cr.browser.api.removeTree(old);
    // A new node makes the run build matching pools while idMap holds the root-key entry.
    await cr.browser.api.create({ parentId: '1', title: 'new', url: 'https://new.example/' });
    expect(await cr.engine.run('debounce')).toMatchObject({ status: 'pushed', v: 2 });
    await ff.browser.api.create({ parentId: 'menu________', title: 'm2', url: 'https://m2.example/' });
    expect(await ff.engine.run('debounce')).toMatchObject({ status: 'pushed', v: 3 });
    expect(await cr.engine.run('poll')).toMatchObject({ status: 'pulled', v: 3 });
    const idMap = await cr.store().getExt('idMap');
    const now = (await cr.store().getExt('pinned')).menu;
    expect(now).not.toBe(old);
    expect(idMap.byGid.get('menu')).toBe(now);
    expect(idMap.byLocal.has(old)).toBe(false);
    expect([...idMap.byGid.values()].filter((id) => id === now)).toHaveLength(1);
    expect((await ff.browser.api.getChildren('toolbar_____')).map((n) => n.title)).toEqual(['new']);
  });

  it('refreshes the stored backup before a replace', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    const first = (await a.storage.get('backup')).backup;
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'added later', url: 'https://later.example/' });
    await a.engine.run('replace-remote');
    const second = (await a.storage.get('backup')).backup;
    expect(first.json).not.toContain('https://later.example/');
    expect(second.json).toContain('https://later.example/');
  });

  it('keeps the old-epoch versions of a won epoch change for a confirmed deletion', async () => {
    const upstash = createFakeUpstash();
    const a = await device(upstash, 'firefox');
    await a.engine.run('installed');
    await a.browser.api.create({ parentId: 'toolbar_____', title: 'x', url: 'https://x.example/' });
    await a.engine.run('debounce');
    expect(await a.store().getExt('staleVersions')).toBeNull();
    const res = await a.engine.run('epoch-change', { epochChange: { enc: 'aes-gcm', passphrase: 'not a real passphrase' } });
    expect(res).toMatchObject({ status: 'pushed', v: 3, staleVersions: [1, 2] });
    expect(await a.store().getExt('staleVersions')).toEqual([1, 2]);
  });

  it('stops with no-access, not a backoff, when a network error meets a revoked host permission', async () => {
    const upstash = createFakeUpstash();
    const browser = createFakeBookmarks({ mode: 'firefox' });
    const storage = createFakeStorage();
    await saveSettings(storage, { ...DEFAULT_SETTINGS, endpoint: upstash.baseUrl, token: 'test-token' });
    let granted = true;
    const hasAccess = vi.fn(async () => granted);
    const failing = async () => {
      throw new TypeError('Failed to fetch');
    };
    const engine = createEngine({ bookmarks: browser.api, storage, fetch: failing, lock: (_n, fn) => fn(), hasAccess });
    expect(await engine.run('poll')).toMatchObject({ status: 'stopped', stop: 'backoff' });
    expect(hasAccess).toHaveBeenCalledWith(`${new URL(upstash.baseUrl).origin}/*`);
    granted = false;
    expect(await engine.run('poll')).toMatchObject({ status: 'stopped', stop: 'no-access', message: expect.stringMatching(/Save/) });
  });

  it('backupTree returns the full getTree JSON', async () => {
    const browser = createFakeBookmarks({ mode: 'firefox' });
    const json = await backupTree(browser.api);
    expect(JSON.parse(json)[0].id).toBe('root________');
  });
});
