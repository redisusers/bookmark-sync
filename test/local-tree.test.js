import { describe, expect, it } from 'vitest';
import { createFakeBookmarks } from './fakes/bookmarks.js';
import { ensureMenuPlaceholder, pickRoots } from '../src/ext/roots.js';
import { assignGids, collectUnmapped, emptyIdMap, readLocalTree, toCanonical } from '../src/ext/local-tree.js';

/** @import { IdMap, LocalTree, LocalNode } from '../src/ext/local-tree.js' */
/** @import { BookmarksApi, PinnedRoots } from '../src/ext/roots.js' */

/**
 * A 16-character gid from a short name.
 * @param {string} name
 * @returns {string}
 */
const gid = (name) => name.padEnd(16, '_');

/**
 * Maps localId → gid in both directions.
 * @param {IdMap} idMap
 * @param {string} localId
 * @param {string} g
 */
function map(idMap, localId, g) {
  idMap.byGid.set(g, localId);
  idMap.byLocal.set(localId, g);
}

/**
 * Strips local nodes to `[title, gid, children?]` for compact assertions.
 * @param {LocalNode[]} nodes
 * @returns {unknown[]}
 */
function shape(nodes) {
  return nodes.map((n) => (n.c ? [n.n, n.gid, shape(n.c)] : [n.t === 's' ? '---' : n.n, n.gid]));
}

/**
 * Sets up a Chrome fake with a small tree under the bar and Other bookmarks.
 * @param {object} [options]
 * @returns {Promise<{fake: ReturnType<typeof createFakeBookmarks>, pinned: PinnedRoots, ids: Record<string, string>}>}
 */
async function chromeSetup(options = {}) {
  const fake = createFakeBookmarks({ managed: true, ...options });
  const api = fake.api;
  const pinned = pickRoots(fake.snapshot(), null);
  const ids = {};
  ids.a = (await api.create({ parentId: pinned.toolbar, title: 'A', url: 'https://a.example/' })).id;
  ids.f = (await api.create({ parentId: pinned.toolbar, title: 'F' })).id;
  ids.b = (await api.create({ parentId: ids.f, title: 'B', url: 'https://b.example/' })).id;
  ids.o = (await api.create({ parentId: pinned.other, title: 'O', url: 'https://o.example/' })).id;
  pinned.menu = await ensureMenuPlaceholder(api, pinned);
  ids.m = (await api.create({ parentId: pinned.menu, title: 'M', url: 'https://m.example/' })).id;
  return { fake, pinned, ids };
}

describe('emptyIdMap', () => {
  it('returns two empty maps', () => {
    const idMap = emptyIdMap();
    expect(idMap.byGid).toBeInstanceOf(Map);
    expect(idMap.byLocal).toBeInstanceOf(Map);
    expect(idMap.byGid.size + idMap.byLocal.size).toBe(0);
  });
});

describe('readLocalTree: Chrome', () => {
  it('reads the pinned roots, the placeholder as menu, and skips managed nodes', async () => {
    const { fake, pinned, ids } = await chromeSetup();
    const idMap = emptyIdMap();
    map(idMap, ids.a, gid('a'));
    map(idMap, ids.b, gid('b'));
    const local = await readLocalTree(fake.api, pinned, idMap);
    expect(shape(local.roots.toolbar)).toEqual([['A', gid('a')], ['F', null, [['B', gid('b')]]]]);
    expect(shape(local.roots.other)).toEqual([['O', null]]);
    expect(shape(local.roots.menu)).toEqual([['M', null]]);
    expect(local.roots.mobile).toEqual([]);
    expect(local.rootIds).toEqual({ toolbar: '1', menu: pinned.menu, other: '2', mobile: '3' });
    expect(local.roots.toolbar[0]).toEqual({ localId: ids.a, gid: gid('a'), t: 'b', n: 'A', u: 'https://a.example/' });
    expect(JSON.stringify(local)).not.toContain('Intranet');
  });

  it('skips the placeholder wherever it was moved', async () => {
    const { fake, pinned } = await chromeSetup();
    await fake.api.move(/** @type {string} */ (pinned.menu), { parentId: pinned.toolbar, index: 0 });
    const local = await readLocalTree(fake.api, pinned, emptyIdMap());
    expect(shape(local.roots.toolbar).map((n) => /** @type {unknown[]} */ (n)[0])).toEqual(['A', 'F']);
    expect(shape(local.roots.menu)).toEqual([['M', null]]);
  });

  it('reads a deleted or unpinned placeholder as an empty menu', async () => {
    const { fake, pinned } = await chromeSetup();
    await fake.api.removeTree(/** @type {string} */ (pinned.menu));
    const deleted = await readLocalTree(fake.api, pinned, emptyIdMap());
    expect(deleted.roots.menu).toEqual([]);
    expect(deleted.rootIds.menu).toBeNull();
    const unpinned = await readLocalTree(fake.api, { ...pinned, menu: null }, emptyIdMap());
    expect(unpinned.roots.menu).toEqual([]);
  });

  it('finds the placeholder through idMap when pinned.menu is unset, and never emits a root key gid', async () => {
    const { fake, pinned, ids } = await chromeSetup();
    const idMap = emptyIdMap();
    map(idMap, /** @type {string} */ (pinned.menu), 'menu');
    const local = await readLocalTree(fake.api, { ...pinned, menu: null }, idMap);
    expect(shape(local.roots.menu)).toEqual([['M', null]]);
    expect(shape(local.roots.other)).toEqual([['O', null]]);
    expect(local.rootIds.menu).toBe(pinned.menu);
    map(idMap, ids.a, 'toolbar');
    const again = await readLocalTree(fake.api, pinned, idMap);
    expect(shape(again.roots.toolbar).map((n) => /** @type {unknown[]} */ (n)[0])).toEqual(['F']);
  });

  it('reads the account set when that set is pinned', async () => {
    const fake = createFakeBookmarks({ rootSets: 'both' });
    await fake.api.create({ parentId: '1', title: 'local', url: 'https://l.example/' });
    await fake.api.create({ parentId: '4', title: 'account', url: 'https://acc.example/' });
    const local = await readLocalTree(fake.api, pickRoots(fake.snapshot(), 'account'), emptyIdMap());
    expect(shape(local.roots.toolbar)).toEqual([['account', null]]);
  });

  it('skips managed nodes at any depth', async () => {
    /** @type {BookmarksApi} */
    const api = /** @type {BookmarksApi} */ (/** @type {unknown} */ ({
      getSubTree: async (id) => [{
        id, title: '', children: id !== '1' ? [] : [
          { id: '10', title: 'keep', url: 'https://k.example/' },
          { id: '11', title: 'managed', url: 'https://m.example/', unmodifiable: 'managed' },
          { id: '12', title: 'F', children: [{ id: '13', title: 'm2', unmodifiable: 'managed', children: [] }] },
        ],
      }],
    }));
    const pinned = { kind: /** @type {const} */ ('chrome'), set: /** @type {const} */ ('legacy'), toolbar: '1', menu: null, other: '2', mobile: null };
    const local = await readLocalTree(api, pinned, emptyIdMap());
    expect(shape(local.roots.toolbar)).toEqual([['keep', null], ['F', null, []]]);
  });

  it('throws when a pinned root other than the placeholder is gone', async () => {
    const { fake, pinned } = await chromeSetup();
    fake.vanish('3');
    await expect(readLocalTree(fake.api, pinned, emptyIdMap())).rejects.toThrow();
  });
});

describe('readLocalTree: Firefox', () => {
  it('reads all four roots, separators included, and never tags', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox', includeTags: true });
    const api = fake.api;
    const pinned = pickRoots(fake.snapshot(), null);
    await api.create({ parentId: 'menu________', title: 'M', url: 'https://m.example/' });
    const sep = await api.create({ parentId: 'menu________', type: 'separator' });
    await api.create({ parentId: 'toolbar_____', title: 'T', url: 'https://t.example/' });
    await api.create({ parentId: 'unfiled_____', title: 'Empty' });
    await api.create({ parentId: 'mobile______', title: 'P', url: 'https://p.example/' });
    await api.create({ parentId: 'tags________', title: 'tag' });
    const local = await readLocalTree(api, pinned, emptyIdMap());
    expect(shape(local.roots.menu)).toEqual([['M', null], ['---', null]]);
    expect(local.roots.menu[1]).toEqual({ localId: sep.id, gid: null, t: 's', n: '' });
    expect(shape(local.roots.toolbar)).toEqual([['T', null]]);
    expect(shape(local.roots.other)).toEqual([['Empty', null, []]]);
    expect(shape(local.roots.mobile)).toEqual([['P', null]]);
    expect(JSON.stringify(local)).not.toContain('"tag"');
  });
});

describe('readLocalTree: inconsistent id maps', () => {
  it('reads one-sided mappings and repeated gids as unmapped', async () => {
    const { fake, pinned, ids } = await chromeSetup();
    const idMap = emptyIdMap();
    idMap.byLocal.set(ids.a, gid('a'));
    map(idMap, ids.b, gid('b'));
    idMap.byLocal.set(ids.o, gid('b'));
    const local = await readLocalTree(fake.api, pinned, idMap);
    expect(local.roots.toolbar[0].gid).toBeNull();
    expect(local.roots.toolbar[1].c[0].gid).toBe(gid('b'));
    expect(local.roots.other[0].gid).toBeNull();
  });
});

describe('collectUnmapped', () => {
  it('lists unmapped nodes top-down with their parent and index', async () => {
    const { fake, pinned, ids } = await chromeSetup();
    const idMap = emptyIdMap();
    map(idMap, ids.a, gid('a'));
    const local = await readLocalTree(fake.api, pinned, idMap);
    const out = collectUnmapped(local).map((u) => [u.node.n, u.parentGid, u.parentLocalId, u.index]);
    expect(out).toEqual([
      ['F', 'toolbar', '1', 1],
      ['B', null, ids.f, 0],
      ['M', 'menu', pinned.menu, 0],
      ['O', 'other', '2', 0],
    ]);
  });

  it('gives the parent gid when the parent is mapped', async () => {
    const { fake, pinned, ids } = await chromeSetup();
    const idMap = emptyIdMap();
    map(idMap, ids.f, gid('f'));
    const local = await readLocalTree(fake.api, pinned, idMap);
    expect(collectUnmapped(local).find((u) => u.node.n === 'B')).toMatchObject({ parentGid: gid('f'), parentLocalId: ids.f });
  });
});

describe('assignGids', () => {
  it('updates the tree and the id map', async () => {
    const { fake, pinned, ids } = await chromeSetup();
    const idMap = emptyIdMap();
    const local = await readLocalTree(fake.api, pinned, idMap);
    assignGids(local, idMap, new Map([[ids.f, gid('f')], [ids.b, gid('b')]]));
    expect(local.roots.toolbar[1].gid).toBe(gid('f'));
    expect(local.roots.toolbar[1].c[0].gid).toBe(gid('b'));
    expect(idMap.byGid.get(gid('f'))).toBe(ids.f);
    expect(idMap.byLocal.get(ids.b)).toBe(gid('b'));
  });

  it('clears the stale local id that held the gid, and the old gid of a remapped node', () => {
    const idMap = emptyIdMap();
    map(idMap, 'vanished', gid('x'));
    map(idMap, 'n1', gid('old'));
    /** @type {LocalTree} */
    const local = {
      roots: { toolbar: [{ localId: 'n1', gid: gid('old'), t: 'f', n: 'F', c: [{ localId: 'n2', gid: null, t: 'b', n: 'b', u: 'https://b.example/' }] }], menu: [], other: [], mobile: [] },
      rootIds: { toolbar: '1', menu: null, other: '2', mobile: null },
    };
    assignGids(local, idMap, new Map([['n2', gid('x')], ['n1', gid('new')]]));
    expect([...idMap.byGid]).toEqual([[gid('x'), 'n2'], [gid('new'), 'n1']]);
    expect([...idMap.byLocal]).toEqual([['n1', gid('new')], ['n2', gid('x')]]);
  });
});

describe('toCanonical', () => {
  it('builds canonical nodes in field order and throws on an unmapped node', async () => {
    const fake = createFakeBookmarks({ mode: 'firefox' });
    const pinned = pickRoots(fake.snapshot(), null);
    const f = await fake.api.create({ parentId: 'toolbar_____', title: 'F' });
    const b = await fake.api.create({ parentId: f.id, title: 'B', url: 'https://b.example/' });
    const s = await fake.api.create({ parentId: 'toolbar_____', type: 'separator' });
    const e = await fake.api.create({ parentId: 'unfiled_____', title: 'E' });
    const idMap = emptyIdMap();
    const local = await readLocalTree(fake.api, pinned, idMap);
    expect(() => toCanonical(local)).toThrow(/has no gid/);
    assignGids(local, idMap, new Map([[f.id, gid('f')], [b.id, gid('b')], [s.id, gid('s')], [e.id, gid('e')]]));
    const tree = toCanonical(local);
    expect(JSON.stringify(tree)).toBe(JSON.stringify({
      schema: 1,
      roots: {
        toolbar: [
          { g: gid('f'), t: 'f', n: 'F', c: [{ g: gid('b'), t: 'b', n: 'B', u: 'https://b.example/' }] },
          { g: gid('s'), t: 's', n: '' },
        ],
        menu: [],
        other: [{ g: gid('e'), t: 'f', n: 'E', c: [] }],
        mobile: [],
      },
    }));
  });
});
