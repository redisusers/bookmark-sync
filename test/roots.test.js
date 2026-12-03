import { describe, expect, it, vi } from 'vitest';
import { createFakeBookmarks } from './fakes/bookmarks.js';
import {
  CHROME_FOLDER_TYPES, FIREFOX_ROOT_IDS, MENU_PLACEHOLDER_TITLE, checkPinned, detectBrowser, ensureMenuPlaceholder,
  getExtensionApi, isUnrepresentable, pickRoots, project, rootLocalId, unrepresentableIn,
} from '../src/ext/roots.js';
import { dropNodes } from '../src/core/merge3.js';

vi.mock('../src/core/merge3.js', async (importOriginal) => ({
  ...(await importOriginal()),
  dropNodes: vi.fn(() => 'dropped'),
}));

/** @import { Tree } from '../src/core/codec.js' */

/**
 * A 16-character gid from a short name.
 * @param {string} name
 * @returns {string}
 */
const gid = (name) => name.padEnd(16, '_');

/**
 * Tree root of a fake.
 * @param {ReturnType<typeof createFakeBookmarks>} fake
 * @returns {Promise<import('../src/ext/roots.js').BrowserNode>}
 */
async function treeRoot(fake) {
  return (await fake.api.getTree())[0];
}

describe('getExtensionApi', () => {
  it('prefers browser, falls back to chrome, throws with neither', () => {
    const g = /** @type {Record<string, unknown>} */ (globalThis);
    const fakeBrowser = { id: 'b' };
    const fakeChrome = { id: 'c' };
    try {
      g.chrome = fakeChrome;
      expect(getExtensionApi()).toBe(fakeChrome);
      g.browser = fakeBrowser;
      expect(getExtensionApi()).toBe(fakeBrowser);
      delete g.browser;
      delete g.chrome;
      expect(() => getExtensionApi()).toThrow(/no extension API/);
    } finally {
      delete g.browser;
      delete g.chrome;
    }
  });
});

describe('detectBrowser', () => {
  it('detects both modes from the tree root', async () => {
    expect(detectBrowser(await treeRoot(createFakeBookmarks({ mode: 'chrome' })))).toBe('chrome');
    expect(detectBrowser(await treeRoot(createFakeBookmarks({ mode: 'firefox' })))).toBe('firefox');
  });
});

describe('pickRoots: Chrome', () => {
  it('pins the only (local) set on 134+', async () => {
    const pinned = pickRoots(await treeRoot(createFakeBookmarks()), null);
    expect(pinned).toEqual({ kind: 'chrome', set: 'only', toolbar: '1', menu: null, other: '2', mobile: '3', syncing: false });
  });

  it('pins the only set when it is the account set', async () => {
    const pinned = pickRoots(await treeRoot(createFakeBookmarks({ rootSets: 'account' })), 'local');
    expect(pinned).toMatchObject({ set: 'only', toolbar: '1', other: '2', mobile: '3', syncing: true });
  });

  it('defaults to the local set when both exist', async () => {
    const root = await treeRoot(createFakeBookmarks({ rootSets: 'both' }));
    expect(pickRoots(root, null)).toMatchObject({ set: 'local', toolbar: '1', other: '2', mobile: '3', syncing: false });
    expect(pickRoots(root, 'local')).toMatchObject({ set: 'local', toolbar: '1' });
  });

  it('honours an account preference when both exist', async () => {
    const root = await treeRoot(createFakeBookmarks({ rootSets: 'both' }));
    expect(pickRoots(root, 'account')).toEqual({
      kind: 'chrome', set: 'account', toolbar: '4', menu: null, other: '5', mobile: '6', syncing: true,
    });
  });

  it('falls back to legacy ids before 134', async () => {
    const pinned = pickRoots(await treeRoot(createFakeBookmarks({ chromeVersion: 133 })), 'account');
    expect(pinned).toEqual({ kind: 'chrome', set: 'legacy', toolbar: '1', menu: null, other: '2', mobile: '3' });
  });

  it('never pins a managed folder, modern or legacy', async () => {
    for (const chromeVersion of [133, 134]) {
      const root = await treeRoot(createFakeBookmarks({ chromeVersion, managed: true }));
      const pinned = pickRoots(root, null);
      const managedId = root.children.find((n) => n.unmodifiable === 'managed').id;
      expect(Object.values(pinned)).not.toContain(managedId);
      expect(pinned).toMatchObject({ toolbar: '1', other: '2', mobile: '3' });
    }
  });

  it('maps every folderType it knows', () => {
    expect(CHROME_FOLDER_TYPES).toEqual({ 'bookmarks-bar': 'toolbar', other: 'other', mobile: 'mobile' });
  });

  it('allows a missing mobile root and refuses a missing bar', () => {
    const base = { id: '0', title: '' };
    const noMobile = {
      ...base, children: [
        { id: '1', title: 'Bar', folderType: /** @type {const} */ ('bookmarks-bar'), syncing: false },
        { id: '2', title: 'Other', folderType: /** @type {const} */ ('other'), syncing: false },
      ],
    };
    expect(pickRoots(noMobile, null).mobile).toBeNull();
    const noBar = { ...base, children: [{ id: '2', title: 'Other', folderType: /** @type {const} */ ('other') }] };
    expect(() => pickRoots(noBar, null)).toThrow(/lacks/);
    expect(() => pickRoots({ ...base, children: [] }, null)).toThrow(/legacy/);
  });
});

describe('pickRoots: Firefox', () => {
  it('maps the root GUIDs and skips tags', async () => {
    const pinned = pickRoots(await treeRoot(createFakeBookmarks({ mode: 'firefox', includeTags: true })), 'account');
    expect(pinned).toEqual({
      kind: 'firefox', set: 'firefox',
      toolbar: FIREFOX_ROOT_IDS.toolbar, menu: FIREFOX_ROOT_IDS.menu, other: FIREFOX_ROOT_IDS.other, mobile: FIREFOX_ROOT_IDS.mobile,
    });
  });

  it('throws when a required root is missing', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    fake.vanish(FIREFOX_ROOT_IDS.toolbar);
    expect(() => pickRoots(fake.snapshot(), null)).toThrow(/toolbar_____/);
  });
});

describe('checkPinned', () => {
  it('accepts unchanged roots in every mode', async () => {
    for (const options of [{}, { rootSets: /** @type {const} */ ('both') }, { chromeVersion: 133 }, { mode: /** @type {const} */ ('firefox') }]) {
      const fake = createFakeBookmarks(options);
      const pinned = pickRoots(fake.snapshot(), null);
      expect(checkPinned(fake.snapshot(), pinned)).toEqual({ ok: true });
    }
  });

  it('reports a vanished root as missing', async () => {
    const fake = createFakeBookmarks({ rootSets: 'both' });
    const pinned = pickRoots(fake.snapshot(), 'account');
    fake.vanish('6');
    expect(checkPinned(fake.snapshot(), pinned)).toEqual({ ok: false, reason: 'missing' });
  });

  it('reports a vanished Firefox root, menu included', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    const pinned = pickRoots(fake.snapshot(), null);
    fake.vanish(FIREFOX_ROOT_IDS.menu);
    expect(checkPinned(fake.snapshot(), pinned)).toEqual({ ok: false, reason: 'missing' });
  });

  it('reports a syncing flip on any pinned root, including the only set', async () => {
    for (const [rootSets, flip, value] of [['local', '3', true], ['account', '1', false], ['both', '2', true]]) {
      const fake = createFakeBookmarks({ rootSets: /** @type {'local' | 'account' | 'both'} */ (rootSets) });
      const pinned = pickRoots(fake.snapshot(), null);
      fake.setSyncing(/** @type {string} */ (flip), /** @type {boolean} */ (value));
      expect(checkPinned(fake.snapshot(), pinned)).toEqual({ ok: false, reason: 'syncing-flipped' });
    }
  });

  it('ignores the Chrome menu placeholder', async () => {
    const fake = createFakeBookmarks();
    const pinned = pickRoots(fake.snapshot(), null);
    pinned.menu = await ensureMenuPlaceholder(fake.api, pinned);
    await fake.api.removeTree(pinned.menu);
    expect(checkPinned(fake.snapshot(), pinned)).toEqual({ ok: true });
  });
});

describe('rootLocalId', () => {
  it('returns the pinned id, or null', () => {
    const pinned = { kind: /** @type {const} */ ('chrome'), set: /** @type {const} */ ('legacy'), toolbar: '1', menu: null, other: '2', mobile: null };
    expect(rootLocalId(pinned, 'toolbar')).toBe('1');
    expect(rootLocalId(pinned, 'other')).toBe('2');
    expect(rootLocalId(pinned, 'menu')).toBeNull();
    expect(rootLocalId(pinned, 'mobile')).toBeNull();
  });
});

describe('ensureMenuPlaceholder', () => {
  it('creates the placeholder at the end of Other bookmarks without mutating pinned', async () => {
    const fake = createFakeBookmarks();
    await fake.api.create({ parentId: '2', title: 'x', url: 'https://x.example/' });
    const pinned = pickRoots(fake.snapshot(), null);
    const id = await ensureMenuPlaceholder(fake.api, pinned);
    expect(pinned.menu).toBeNull();
    const [node] = await fake.api.get(id);
    expect(node).toMatchObject({ parentId: '2', index: 1, title: MENU_PLACEHOLDER_TITLE });
    expect(node.url).toBeUndefined();
  });

  it('reuses the pinned placeholder after a rename or a move', async () => {
    const fake = createFakeBookmarks();
    const pinned = pickRoots(fake.snapshot(), null);
    pinned.menu = await ensureMenuPlaceholder(fake.api, pinned);
    await fake.api.update(pinned.menu, { title: 'Renamed' });
    await fake.api.move(pinned.menu, { parentId: '1' });
    const before = fake.calls.filter((c) => c.method === 'create').length;
    expect(await ensureMenuPlaceholder(fake.api, pinned)).toBe(pinned.menu);
    expect(fake.calls.filter((c) => c.method === 'create')).toHaveLength(before);
  });

  it('recreates a deleted placeholder under a new id', async () => {
    const fake = createFakeBookmarks();
    const pinned = pickRoots(fake.snapshot(), null);
    const first = await ensureMenuPlaceholder(fake.api, pinned);
    pinned.menu = first;
    await fake.api.removeTree(first);
    const second = await ensureMenuPlaceholder(fake.api, pinned);
    expect(second).not.toBe(first);
    expect((await fake.api.get(second))[0].parentId).toBe('2');
  });

  it('does not reuse a pinned id that became a bookmark', async () => {
    const pinned = { kind: /** @type {const} */ ('chrome'), set: /** @type {const} */ ('only'), toolbar: '1', menu: '9', other: '2', mobile: '3' };
    const api = {
      get: vi.fn(async () => [{ id: '9', title: 'b', url: 'https://b.example/' }]),
      create: vi.fn(async () => ({ id: '10', title: MENU_PLACEHOLDER_TITLE })),
    };
    expect(await ensureMenuPlaceholder(/** @type {import('../src/ext/roots.js').BookmarksApi} */ (/** @type {unknown} */ (api)), pinned)).toBe('10');
  });

  it('returns the Firefox menu root with no API calls', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    const pinned = pickRoots(fake.snapshot(), null);
    expect(await ensureMenuPlaceholder(fake.api, pinned)).toBe(FIREFOX_ROOT_IDS.menu);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('unrepresentable nodes', () => {
  const sep = { g: gid('sep'), t: /** @type {const} */ ('s'), n: /** @type {const} */ ('') };
  const place = { g: gid('place'), t: /** @type {const} */ ('b'), n: 'Recent', u: 'place:sort=8' };
  const plain = { g: gid('plain'), t: /** @type {const} */ ('b'), n: 'A', u: 'https://a.example/' };
  const folder = { g: gid('folder'), t: /** @type {const} */ ('f'), n: 'F', c: [] };

  it('flags separators and place: URLs on Chrome only', () => {
    expect([sep, place, plain, folder].map((n) => isUnrepresentable(n, 'chrome'))).toEqual([true, true, false, false]);
    expect([sep, place, plain, folder].map((n) => isUnrepresentable(n, 'firefox'))).toEqual([false, false, false, false]);
  });

  /** @type {Tree} */
  const tree = {
    schema: 1,
    roots: {
      toolbar: [plain, sep],
      menu: [{ g: gid('stored'), t: 'f', n: 'S', c: [{ g: gid('child'), t: 'b', n: 'c', u: 'https://c.example/' }, { ...sep, g: gid('sep2') }] }],
      other: [place],
      mobile: [],
    },
  };

  it('collects policy nodes plus the stored set, with descendants', () => {
    const stored = new Set([gid('stored')]);
    expect(unrepresentableIn(tree, 'chrome', stored)).toEqual(new Set([gid('sep'), gid('stored'), gid('child'), gid('sep2'), gid('place')]));
    expect(unrepresentableIn(tree, 'firefox', stored)).toEqual(new Set([gid('stored'), gid('child'), gid('sep2')]));
    expect(unrepresentableIn(tree, 'firefox', new Set())).toEqual(new Set());
  });

  it('project delegates to dropNodes with that set', () => {
    const stored = new Set([gid('plain')]);
    expect(project(tree, 'chrome', stored)).toBe('dropped');
    expect(dropNodes).toHaveBeenCalledWith(tree, new Set([gid('plain'), gid('sep'), gid('sep2'), gid('place')]));
  });
});
