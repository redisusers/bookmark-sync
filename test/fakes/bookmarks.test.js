import { describe, expect, it } from 'vitest';
import { createFakeBookmarks } from './bookmarks.js';

/**
 * Titles of a folder's children.
 * @param {ReturnType<typeof createFakeBookmarks>} fake
 * @param {string} id
 * @returns {Promise<string[]>}
 */
async function titles(fake, id) {
  return (await fake.api.getChildren(id)).map((n) => n.title);
}

/**
 * Creates bookmarks a, b, c, d under `parentId`.
 * @param {ReturnType<typeof createFakeBookmarks>} fake
 * @param {string} parentId
 * @returns {Promise<string[]>} Ids of a, b, c, d.
 */
async function abcd(fake, parentId) {
  const ids = [];
  for (const t of ['a', 'b', 'c', 'd']) ids.push((await fake.api.create({ parentId, title: t, url: `https://${t}.example/` })).id);
  return ids;
}

describe('fake bookmarks: Chrome roots', () => {
  it('has folderType and syncing on 134+', async () => {
    const fake = createFakeBookmarks();
    const [root] = await fake.api.getTree();
    expect(root.id).toBe('0');
    expect(root.children.map((n) => [n.id, n.folderType, n.syncing])).toEqual([
      ['1', 'bookmarks-bar', false], ['2', 'other', false], ['3', 'mobile', false],
    ]);
    expect(root.children[0].type).toBeUndefined();
  });

  it('has legacy ids without folderType before 134', async () => {
    const fake = createFakeBookmarks({ chromeVersion: 133 });
    const [root] = await fake.api.getTree();
    expect(root.children.map((n) => [n.id, n.folderType, n.syncing])).toEqual([
      ['1', undefined, undefined], ['2', undefined, undefined], ['3', undefined, undefined],
    ]);
  });

  it('can show both local and account sets, and a managed folder', async () => {
    const fake = createFakeBookmarks({ rootSets: 'both', managed: true });
    const [root] = await fake.api.getTree();
    expect(root.children.map((n) => [n.id, n.folderType, n.syncing ?? null, n.unmodifiable ?? null])).toEqual([
      ['1', 'bookmarks-bar', false, null], ['2', 'other', false, null], ['3', 'mobile', false, null],
      ['4', 'bookmarks-bar', true, null], ['5', 'other', true, null], ['6', 'mobile', true, null],
      ['7', 'managed', false, 'managed'],
    ]);
    const [managedChild] = root.children[6].children;
    await expect(fake.api.update(managedChild.id, { title: 'x' })).rejects.toThrow(/managed/);
    await expect(fake.api.create({ parentId: '7', title: 'x', url: 'https://x.example/' })).rejects.toThrow(/managed/);
  });

  it('flips syncing and vanishes roots for pin tests', async () => {
    const fake = createFakeBookmarks({ rootSets: 'both' });
    fake.setSyncing('1', true);
    fake.vanish('4');
    const [root] = await fake.api.getTree();
    expect(root.children.map((n) => [n.id, n.syncing])).toEqual([
      ['1', true], ['2', false], ['3', false], ['5', true], ['6', true],
    ]);
  });
});

describe('fake bookmarks: Firefox roots', () => {
  it('uses root GUIDs and type fields; tags only when asked', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    const [root] = await fake.api.getTree();
    expect(root.id).toBe('root________');
    expect(root.children.map((n) => [n.id, n.type])).toEqual([
      ['menu________', 'folder'], ['toolbar_____', 'folder'], ['unfiled_____', 'folder'], ['mobile______', 'folder'],
    ]);
    const withTags = createFakeBookmarks({ mode: 'firefox', includeTags: true });
    expect((await withTags.api.getTree())[0].children.map((n) => n.id)).toContain('tags________');
  });

  it('creates separators and GUID-like ids', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    const sep = await fake.api.create({ parentId: 'toolbar_____', type: 'separator' });
    expect(sep).toMatchObject({ type: 'separator', title: '', parentId: 'toolbar_____', index: 0 });
    expect(sep.id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(sep.url).toBeUndefined();
  });
});

describe('fake bookmarks: index semantics', () => {
  it('Chrome: same-parent move to a higher index lands at index - 1', async () => {
    const fake = createFakeBookmarks();
    const [a] = await abcd(fake, '1');
    await fake.api.move(a, { parentId: '1', index: 3 });
    expect(await titles(fake, '1')).toEqual(['b', 'c', 'a', 'd']);
  });

  it('Firefox: same-parent move to a higher index lands at index', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    const [a] = await abcd(fake, 'toolbar_____');
    await fake.api.move(a, { parentId: 'toolbar_____', index: 3 });
    expect(await titles(fake, 'toolbar_____')).toEqual(['b', 'c', 'd', 'a']);
  });

  it('both: moves to a lower index agree', async () => {
    for (const [mode, parentId] of [['chrome', '1'], ['firefox', 'toolbar_____']]) {
      const fake = createFakeBookmarks({ mode });
      const ids = await abcd(fake, parentId);
      await fake.api.move(ids[3], { parentId, index: 0 });
      expect(await titles(fake, parentId)).toEqual(['d', 'a', 'b', 'c']);
    }
  });

  it('index past the end: Chrome throws, Firefox appends', async () => {
    const chrome = createFakeBookmarks();
    await expect(chrome.api.create({ parentId: '1', title: 'x', url: 'https://x.example/', index: 5 })).rejects.toThrow('Index out of bounds.');
    const firefox = createFakeBookmarks({ mode: 'firefox' });
    await abcd(firefox, 'menu________');
    const x = await firefox.api.create({ parentId: 'menu________', title: 'x', url: 'https://x.example/', index: 99 });
    expect(x.index).toBe(4);
  });

  it('move to another parent reports old and new positions', async () => {
    const fake = createFakeBookmarks();
    const [, b] = await abcd(fake, '1');
    const seen = [];
    fake.api.onMoved.addListener((id, info) => seen.push([id, info]));
    await fake.api.move(b, { parentId: '2', index: 0 });
    expect(seen).toEqual([[b, { parentId: '2', index: 0, oldParentId: '1', oldIndex: 1 }]]);
  });
});

describe('fake bookmarks: URL and structure rules', () => {
  it('Chrome rejects unparsable URLs and normalizes others', async () => {
    const fake = createFakeBookmarks();
    await expect(fake.api.create({ parentId: '1', title: 'x', url: 'not a url' })).rejects.toThrow('Invalid URL.');
    const b = await fake.api.create({ parentId: '1', title: 'x', url: 'HTTP://Example.COM' });
    expect(b.url).toBe('http://example.com/');
    const js = await fake.api.create({ parentId: '1', title: 'js', url: 'javascript:void(0)' });
    expect(js.url).toBe('javascript:void(0)');
  });

  it('Firefox rejects privileged schemes', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    for (const url of ['javascript:void(0)', 'data:text/plain,x', 'file:///etc/hosts', 'about:config', 'chrome://browser/content/']) {
      await expect(fake.api.create({ parentId: 'menu________', title: 'x', url })).rejects.toThrow(/Invalid bookmark URL/);
    }
  });

  it('honours a custom rejectUrl', async () => {
    const fake = createFakeBookmarks({ rejectUrl: (u) => (u.startsWith('place:') ? 'Invalid URL.' : null) });
    await expect(fake.api.create({ parentId: '2', title: 'q', url: 'place:sort=8' })).rejects.toThrow('Invalid URL.');
  });

  it('Chrome rejects a type property', async () => {
    const fake = createFakeBookmarks();
    await expect(fake.api.create({ parentId: '1', type: 'separator' })).rejects.toThrow(/Unexpected property/);
  });

  it('protects roots, refuses non-empty remove, and moves into descendants', async () => {
    const fake = createFakeBookmarks();
    await expect(fake.api.remove('1')).rejects.toThrow(/root bookmark folders/);
    await expect(fake.api.update('2', { title: 'x' })).rejects.toThrow(/root bookmark folders/);
    await expect(fake.api.move('3', { parentId: '1' })).rejects.toThrow(/root bookmark folders/);
    await expect(fake.api.create({ parentId: '0', title: 'x' })).rejects.toThrow(/root bookmark folders/);
    const f = await fake.api.create({ parentId: '1', title: 'f' });
    const g = await fake.api.create({ parentId: f.id, title: 'g' });
    await expect(fake.api.move(f.id, { parentId: g.id })).rejects.toThrow(/itself or its descendant/);
    await expect(fake.api.remove(f.id)).rejects.toThrow(/non-empty folder/);
    await fake.api.removeTree(f.id);
    await expect(fake.api.get(g.id)).rejects.toThrow(/Can't find bookmark/);
  });

  it('refuses a URL on a folder', async () => {
    const fake = createFakeBookmarks();
    const f = await fake.api.create({ parentId: '1', title: 'f' });
    await expect(fake.api.update(f.id, { url: 'https://x.example/' })).rejects.toThrow(/folder/);
  });
});

describe('fake bookmarks: events and hooks', () => {
  it('fires created, changed and removed events', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    const log = [];
    fake.api.onCreated.addListener((id, node) => log.push(['created', id, node.title]));
    fake.api.onChanged.addListener((id, info) => log.push(['changed', id, info]));
    fake.api.onRemoved.addListener((id, info) => log.push(['removed', id, info.parentId, info.index, info.node.title]));
    const b = await fake.api.create({ parentId: 'menu________', title: 't', url: 'https://t.example/' });
    await fake.api.update(b.id, { title: 'u' });
    await fake.api.remove(b.id);
    expect(log).toEqual([
      ['created', b.id, 't'],
      ['changed', b.id, { title: 'u', url: 'https://t.example/' }],
      ['removed', b.id, 'menu________', 0, 'u'],
    ]);
  });

  it('has Chrome-only events in Chrome mode only', async () => {
    const chrome = createFakeBookmarks();
    const firefox = createFakeBookmarks({ mode: 'firefox' });
    expect(chrome.api.onChildrenReordered).toBeDefined();
    expect(chrome.api.onImportBegan).toBeDefined();
    expect(firefox.api.onChildrenReordered).toBeUndefined();
    expect(firefox.api.onImportEnded).toBeUndefined();
    const phases = [];
    chrome.api.onImportBegan.addListener(() => phases.push('began'));
    chrome.importPhase('began');
    expect(phases).toEqual(['began']);
    expect(() => firefox.importPhase('began')).toThrow();
  });

  it('reorder fires onChildrenReordered in Chrome', async () => {
    const fake = createFakeBookmarks();
    const ids = await abcd(fake, '1');
    const seen = [];
    fake.api.onChildrenReordered.addListener((id, info) => seen.push([id, info.childIds]));
    fake.reorder('1', [...ids].reverse());
    expect(await titles(fake, '1')).toEqual(['d', 'c', 'b', 'a']);
    expect(seen).toEqual([['1', [...ids].reverse()]]);
  });

  it('beforeCall simulates a user edit during an apply, without recursion', async () => {
    const fake = createFakeBookmarks();
    const [a] = await abcd(fake, '1');
    const off = fake.beforeCall(async (method, args) => {
      if (method === 'update') await fake.api.update(args[0], { title: 'user' });
    });
    const [current] = await fake.api.get(a);
    expect(current.title).toBe('a');
    await fake.api.update(a, { title: 'sync' });
    off();
    expect((await fake.api.get(a))[0].title).toBe('sync');
    expect(fake.calls.filter((c) => c.method === 'update').map((c) => c.args[1].title)).toEqual(['sync', 'user']);
  });

  it('failNext injects a failure for one matching call', async () => {
    const fake = createFakeBookmarks();
    fake.failNext({ method: 'create', error: new Error('transient'), match: ([d]) => d.title === 'b' });
    await fake.api.create({ parentId: '1', title: 'a', url: 'https://a.example/' });
    await expect(fake.api.create({ parentId: '1', title: 'b', url: 'https://b.example/' })).rejects.toThrow('transient');
    await fake.api.create({ parentId: '1', title: 'b', url: 'https://b.example/' });
    expect(await titles(fake, '1')).toEqual(['a', 'b']);
  });

  it('snapshot returns the tree without logging a call', () => {
    const fake = createFakeBookmarks();
    expect(fake.snapshot().children).toHaveLength(3);
    expect(fake.calls).toHaveLength(0);
  });
});
