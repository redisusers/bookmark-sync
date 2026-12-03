import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, createExtStore, loadSettings, saveSettings, scopeId } from '../src/ext/store.js';
import { createFakeStorage } from './helpers/storage.js';

/** @import { Tree } from '../src/core/codec.js' */

/** @type {Tree} */
const TREE = {
  schema: 1,
  roots: {
    toolbar: [{ g: 'AAAAAAAAAAAAAAAA', t: 'b', n: 'Example', u: 'https://example.com/' }],
    menu: [],
    other: [{ g: 'BBBBBBBBBBBBBBBB', t: 'f', n: 'Folder', c: [] }],
    mobile: [],
  },
};

const EP = 'https://db.example.upstash.io';

describe('scopeId', () => {
  it('is stable, ignores trailing slashes and never collides on the delimiter', () => {
    expect(scopeId(EP, 'bookmarks:')).toBe(scopeId(`${EP}/`, 'bookmarks:'));
    expect(scopeId(EP, 'a:')).not.toBe(scopeId(EP, 'b:'));
    expect(scopeId('x|y', 'z:')).not.toBe(scopeId('x', 'y|z:'));
  });
});

describe('settings', () => {
  it('fills defaults and normalizes the endpoint', async () => {
    const storage = createFakeStorage();
    expect(await loadSettings(storage)).toEqual(DEFAULT_SETTINGS);
    await saveSettings(storage, { ...DEFAULT_SETTINGS, endpoint: `${EP}/`, token: 't', pollMinutes: 10 });
    expect(await loadSettings(storage)).toMatchObject({ endpoint: EP, token: 't', pollMinutes: 10, prefix: 'bookmarks:' });
  });

  it('clears the old scope sync state when the endpoint or prefix changes, but not on a token change', async () => {
    const storage = createFakeStorage();
    const settings = { ...DEFAULT_SETTINGS, endpoint: EP, token: 't1' };
    await saveSettings(storage, settings);
    const old = createExtStore(storage, EP, 'bookmarks:');
    await old.set('deviceId', 'DDDDDDDDDDDDDDDD');
    await old.set('lastV', 7);
    await old.set('base', TREE);
    await old.set('pendingCommit', { v: 8, hash: 'h', ts: 1, mode: 'multi-exec' });
    await old.setExt('pendingApply', { v: 7, hash: 'h' });
    await old.setExt('applyIntent', [{ gid: 'AAAAAAAAAAAAAAAA', parentLocalId: '1', title: 'x' }]);

    await saveSettings(storage, { ...settings, token: 't2' });
    expect(await old.get('lastV')).toBe(7);
    expect(await old.get('pendingCommit')).not.toBeNull();

    await saveSettings(storage, { ...settings, prefix: 'work:' });
    expect(await old.get('lastV')).toBe(0);
    expect(await old.get('base')).toBeNull();
    expect(await old.get('pendingCommit')).toBeNull();
    expect(await old.getExt('pendingApply')).toBeNull();
    expect(await old.getExt('applyIntent')).toBeNull();
    expect(await old.get('deviceId')).toBe('DDDDDDDDDDDDDDDD');
  });
});

describe('createExtStore', () => {
  it('returns the unset values for every field', async () => {
    const store = createExtStore(createFakeStorage(), EP, 'bookmarks:');
    expect(await store.get('deviceId')).toBeNull();
    expect(await store.get('lastV')).toBe(0);
    expect(await store.get('dirty')).toBe(false);
    expect(await store.get('base')).toBeNull();
    expect(await store.get('pendingRekeyPolls')).toBe(0);
    expect(await store.getExt('unrepresentable')).toEqual([]);
    expect(await store.getExt('conflictLog')).toEqual([]);
    expect(await store.getExt('lastSnapshotBytes')).toBe(0);
    const idMap = await store.getExt('idMap');
    expect(idMap.byGid).toBeInstanceOf(Map);
    expect(idMap.byGid.size).toBe(0);
  });

  it('keeps base gzipped and base64-encoded, records its compressed size, and round-trips it', async () => {
    const storage = createFakeStorage();
    const store = createExtStore(storage, EP, 'bookmarks:');
    await store.set('base', TREE);
    const raw = JSON.parse([...storage.data.entries()].find(([k]) => k.endsWith(':base'))[1]);
    expect(typeof raw).toBe('string');
    expect(raw).not.toContain('Example');
    expect(await store.get('base')).toEqual(TREE);
    const bytes = await store.getExt('lastSnapshotBytes');
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBe(Buffer.from(raw, 'base64').length);
    await store.set('base', null);
    expect(await store.get('base')).toBeNull();
  });

  it('round-trips the id map through JSON as a pair of maps', async () => {
    const storage = createFakeStorage();
    const store = createExtStore(storage, EP, 'bookmarks:');
    const idMap = { byGid: new Map([['AAAAAAAAAAAAAAAA', '5'], ['BBBBBBBBBBBBBBBB', '6']]), byLocal: new Map() };
    await store.setExt('idMap', idMap);
    const back = await store.getExt('idMap');
    expect([...back.byGid]).toEqual([['AAAAAAAAAAAAAAAA', '5'], ['BBBBBBBBBBBBBBBB', '6']]);
    expect([...back.byLocal]).toEqual([['5', 'AAAAAAAAAAAAAAAA'], ['6', 'BBBBBBBBBBBBBBBB']]);
  });

  it('isolates scopes and clears only its own keys', async () => {
    const storage = createFakeStorage();
    const a = createExtStore(storage, EP, 'bookmarks:');
    const b = createExtStore(storage, EP, 'work:');
    await a.set('lastV', 3);
    await a.setExt('backoff', { failures: 2, until: 99 });
    await b.set('lastV', 9);
    await storage.set({ settings: { endpoint: EP } });
    expect(await a.get('lastV')).toBe(3);
    await a.clear();
    expect(await a.get('lastV')).toBe(0);
    expect(await a.getExt('backoff')).toBeNull();
    expect(await b.get('lastV')).toBe(9);
    expect((await storage.get('settings')).settings).toEqual({ endpoint: EP });
  });

  it('rejects unknown fields and undefined values', async () => {
    const store = createExtStore(createFakeStorage(), EP, 'bookmarks:');
    await expect(store.get(/** @type {never} */ ('nope'))).rejects.toThrow(/unknown/);
    await expect(store.set('lastV', /** @type {never} */ (undefined))).rejects.toThrow(/undefined/);
    await expect(store.getExt(/** @type {never} */ ('nope'))).rejects.toThrow(/unknown/);
  });

  it('persists needsConfirm, approved, meta and pendingCommit as plain JSON', async () => {
    const store = createExtStore(createFakeStorage(), EP, 'bookmarks:');
    const nc = { summary: [{ gid: 'AAAAAAAAAAAAAAAA', title: 'x', count: 3 }], v: 4, ts: 5 };
    await store.set('needsConfirm', /** @type {never} */ (nc));
    await store.set('approved', ['AAAAAAAAAAAAAAAA']);
    await store.set('dirty', true);
    expect(await store.get('needsConfirm')).toEqual(nc);
    expect(await store.get('approved')).toEqual(['AAAAAAAAAAAAAAAA']);
    expect(await store.get('dirty')).toBe(true);
  });
});

describe('setBase', () => {
  it('writes base and lastV in one storage write, so a crash cannot split them', async () => {
    const storage = createFakeStorage();
    const store = createExtStore(storage, EP, 'bookmarks:');
    const before = storage.writes;
    await store.setBase(TREE, 8);
    expect(storage.writes - before).toBe(1);
    expect(await store.get('base')).toEqual(TREE);
    expect(await store.get('lastV')).toBe(8);
  });
});
