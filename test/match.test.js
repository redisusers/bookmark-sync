import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBookmarks } from './fakes/bookmarks.js';
import { ensureMenuPlaceholder, pickRoots } from '../src/ext/roots.js';
import { assignGids, collectUnmapped, emptyIdMap, readLocalTree, toCanonical } from '../src/ext/local-tree.js';
import { buildPools, matchFirstSync, matchUnmapped } from '../src/ext/match.js';

let counter = 0;
vi.mock('../src/core/codec.js', async (importOriginal) => ({
  ...(await importOriginal()),
  newGid: () => `fresh${String(++counter).padStart(11, '0')}`,
}));

beforeEach(() => {
  counter = 0;
});

/** @import { Tree, TreeNode } from '../src/core/codec.js' */
/** @import { LocalTree, LocalNode, IdMap } from '../src/ext/local-tree.js' */
/** @import { CandidatePools, Candidate } from '../src/ext/match.js' */

/**
 * A 16-character gid from a short name.
 * @param {string} name
 * @returns {string}
 */
const gid = (name) => name.padEnd(16, '_');
/**
 * @param {string} g
 * @param {string} n
 * @param {string} u
 * @returns {TreeNode}
 */
const bm = (g, n, u) => ({ g: gid(g), t: 'b', n, u });
/**
 * @param {string} g
 * @param {string} n
 * @param {TreeNode[]} c
 * @returns {TreeNode}
 */
const fd = (g, n, c = []) => ({ g: gid(g), t: 'f', n, c });
/**
 * @param {Partial<Tree['roots']>} roots
 * @returns {Tree}
 */
const tree = (roots) => ({ schema: 1, roots: { toolbar: [], menu: [], other: [], mobile: [], ...roots } });

/**
 * Local nodes: `b(id, title, url, gid?)`, `f(id, title, children, gid?)`, `s(id, gid?)`.
 * @param {string} localId
 * @param {string} n
 * @param {string} u
 * @param {string | null} [g]
 * @returns {LocalNode}
 */
const lb = (localId, n, u, g = null) => ({ localId, gid: g, t: 'b', n, u });
/**
 * @param {string} localId
 * @param {string} n
 * @param {LocalNode[]} c
 * @param {string | null} [g]
 * @returns {LocalNode}
 */
const lf = (localId, n, c, g = null) => ({ localId, gid: g, t: 'f', n, c });
/**
 * @param {Partial<LocalTree['roots']>} roots
 * @returns {LocalTree}
 */
const ltree = (roots) => ({
  roots: { toolbar: [], menu: [], other: [], mobile: [], ...roots },
  rootIds: { toolbar: 'T', menu: 'M', other: 'O', mobile: 'P' },
});

/**
 * Candidate pools from a list.
 * @param {Partial<Candidate>[]} list
 * @returns {CandidatePools}
 */
function pools(list) {
  /** @type {CandidatePools} */
  const out = new Map();
  list.forEach((c, index) => {
    const full = /** @type {Candidate} */ ({ pool: 'remote', index, parentGid: 'toolbar', ...c });
    out.set(full.parentGid, [...(out.get(full.parentGid) ?? []), full]);
  });
  return out;
}

/**
 * Asserts that no gid is held by two local ids, counting mapped nodes too.
 * @param {LocalTree} local
 * @param {Map<string, string>} assigned
 */
function expectUniqueGids(local, assigned) {
  /** @type {string[]} */
  const all = [];
  /** @param {LocalNode[]} nodes */
  const walk = (nodes) => {
    for (const node of nodes) {
      const g = assigned.get(node.localId) ?? node.gid;
      expect(g).toBeTruthy();
      all.push(/** @type {string} */ (g));
      if (node.c) walk(node.c);
    }
  };
  for (const nodes of Object.values(local.roots)) walk(nodes);
  expect(new Set(all).size).toBe(all.length);
}

describe('buildPools', () => {
  const remote = tree({ toolbar: [bm('live', 'L', 'https://l.example/'), fd('rf', 'RF', [bm('rb', 'RB', 'https://rb.example/')])] });
  const base = tree({ toolbar: [bm('live', 'L', 'https://l.example/'), bm('gone', 'G', 'https://g.example/'), bm('unmapped', 'U', 'https://u.example/')] });

  /**
   * @returns {IdMap}
   */
  function idMap() {
    const m = emptyIdMap();
    for (const [g, l] of [['live', 'l1'], ['gone', 'l2'], ['rf', 'l3']]) {
      m.byGid.set(gid(g), l);
      m.byLocal.set(l, gid(g));
    }
    return m;
  }

  it('builds (a) remote without a live mapping and (b) base with a vanished local id', () => {
    const out = buildPools({ remote, base, idMap: idMap(), liveLocalIds: new Set(['l1']), intent: null });
    expect([...out.keys()]).toEqual(['toolbar', gid('rf')]);
    expect(out.get('toolbar')?.map((c) => [c.gid, c.pool, c.index])).toEqual([
      [gid('rf'), 'remote', 1],
      [gid('gone'), 'base', 1],
    ]);
    expect(out.get(gid('rf'))).toEqual([{ gid: gid('rb'), t: 'b', n: 'RB', u: 'https://rb.example/', parentGid: gid('rf'), index: 0, pool: 'remote' }]);
  });

  it('builds (c) from the intent, resolving parents through idMap or the trees', () => {
    const out = buildPools({
      remote, base, idMap: idMap(), liveLocalIds: new Set(['l1', 'l3']),
      intent: [
        { gid: gid('rb'), parentLocalId: 'l3', title: 'RB', url: 'https://rb.example/' },
        { gid: gid('rf'), parentLocalId: 'T', title: 'RF' },
        { gid: gid('live'), parentLocalId: 'T', title: 'L', url: 'https://l.example/' },
        { gid: gid('nowhere'), parentLocalId: 'T', title: 'N' },
      ],
    });
    expect(out.get(gid('rf'))?.map((c) => [c.gid, c.pool])).toEqual([[gid('rb'), 'remote'], [gid('rb'), 'intent']]);
    expect(out.get('toolbar')?.map((c) => [c.gid, c.pool, c.t])).toEqual([[gid('gone'), 'base', 'b']]);
  });

  it('takes an intent entry\'s type from R, so a separator is not a folder candidate', () => {
    const withSep = tree({ menu: [{ g: gid('sep'), t: 's', n: '' }] });
    const out = buildPools({
      remote: withSep, base: null, idMap: emptyIdMap(), liveLocalIds: new Set(),
      intent: [{ gid: gid('sep'), parentLocalId: 'M', title: '' }],
    });
    expect(out.get('menu')?.map((c) => [c.pool, c.t])).toEqual([['remote', 's'], ['intent', 's']]);
    const local = ltree({ menu: [lf('e1', '', [])] });
    expect(matchUnmapped(local, out).get('e1')).toMatch(/^fresh/);
  });

  it('places an intent folder under its parent from R when the parent is a root', () => {
    const out = buildPools({
      remote, base: null, idMap: emptyIdMap(), liveLocalIds: new Set(),
      intent: [{ gid: gid('rf'), parentLocalId: 'T', title: 'RF' }],
    });
    expect(out.get('toolbar')?.filter((c) => c.pool === 'intent')).toEqual([
      { gid: gid('rf'), t: 'f', n: 'RF', parentGid: 'toolbar', index: 0, pool: 'intent' },
    ]);
  });

  it('is empty with no sources', () => {
    expect(buildPools({ remote: null, base: null, idMap: emptyIdMap(), liveLocalIds: new Set(), intent: null }).size).toBe(0);
  });
});

describe('matchUnmapped', () => {
  it('runs each key over the whole sibling group before the next key', () => {
    const local = ltree({ toolbar: [lb('x1', 'Other title', 'https://x.example/'), lb('x2', 'Exact', 'https://x.example/')] });
    const out = matchUnmapped(local, pools([
      { gid: gid('exact'), t: 'b', n: 'Exact', u: 'https://x.example/' },
      { gid: gid('urlonly'), t: 'b', n: 'Different', u: 'https://x.example/' },
    ]));
    expect(out).toEqual(new Map([['x2', gid('exact')], ['x1', gid('urlonly')]]));
  });

  it('matches folders by title and descends under the matched gid', () => {
    const local = ltree({ toolbar: [lf('f1', 'Work', [lb('b1', 'Doc', 'https://d.example/')])] });
    const out = matchUnmapped(local, pools([
      { gid: gid('work'), t: 'f', n: 'Work' },
      { gid: gid('doc'), t: 'b', n: 'Doc', u: 'https://d.example/', parentGid: gid('work') },
    ]));
    expect(out).toEqual(new Map([['f1', gid('work')], ['b1', gid('doc')]]));
  });

  it('descends under a mapped parent', () => {
    const local = ltree({ other: [lf('f1', 'Work', [lb('b1', 'Doc', 'https://d.example/')], gid('work'))] });
    const out = matchUnmapped(local, pools([{ gid: gid('doc'), t: 'b', n: 'Doc', u: 'https://d.example/', parentGid: gid('work') }]));
    expect(out).toEqual(new Map([['b1', gid('doc')]]));
  });

  it('gives fresh gids under a fresh folder, to separators and to type mismatches', () => {
    const local = ltree({
      toolbar: [
        lf('f1', 'New', [lb('b1', 'Doc', 'https://d.example/')]),
        { localId: 's1', gid: null, t: 's', n: '' },
        lf('f2', 'https://d.example/', []),
      ],
    });
    const out = matchUnmapped(local, pools([
      { gid: gid('doc'), t: 'b', n: 'Doc', u: 'https://d.example/', parentGid: gid('elsewhere') },
      { gid: gid('sep'), t: 's', n: '' },
      { gid: gid('bk'), t: 'b', n: 'https://d.example/', u: 'https://d.example/' },
    ]));
    expect([...out.values()].every((g) => g.startsWith('fresh'))).toBe(true);
    expect(out.size).toBe(4);
  });

  it('pairs duplicates greedily in sibling order', () => {
    const local = ltree({ toolbar: ['d1', 'd2', 'd3'].map((id) => lb(id, 'Dup', 'https://dup.example/')) });
    const out = matchUnmapped(local, pools([
      { gid: gid('first'), t: 'b', n: 'Dup', u: 'https://dup.example/' },
      { gid: gid('second'), t: 'b', n: 'Dup', u: 'https://dup.example/' },
    ]));
    expect(out).toEqual(new Map([['d1', gid('first')], ['d2', gid('second')], ['d3', 'fresh00000000001']]));
  });

  it('adopts a gid at most once, across pools and parents', () => {
    const local = ltree({
      toolbar: [lb('a1', 'A', 'https://a.example/')],
      other: [lb('a2', 'A', 'https://a.example/')],
    });
    const out = matchUnmapped(local, pools([
      { gid: gid('a'), t: 'b', n: 'A', u: 'https://a.example/', parentGid: 'toolbar', pool: 'remote' },
      { gid: gid('a'), t: 'b', n: 'A', u: 'https://a.example/', parentGid: 'other', pool: 'base' },
      { gid: gid('a'), t: 'b', n: 'A', u: 'https://a.example/', parentGid: 'toolbar', pool: 'intent' },
    ]));
    expect(out.get('a1')).toBe(gid('a'));
    expect(out.get('a2')).toMatch(/^fresh/);
  });

  it('never hands out a gid a mapped local node holds', () => {
    const local = ltree({ toolbar: [lb('m1', 'A', 'https://a.example/', gid('a')), lb('u1', 'A', 'https://a.example/')] });
    const out = matchUnmapped(local, pools([{ gid: gid('a'), t: 'b', n: 'A', u: 'https://a.example/' }]));
    expect(out).toEqual(new Map([['u1', 'fresh00000000001']]));
  });
});

describe('matchUnmapped with the fake browsers', () => {
  it('keeps every gid through Firefox id churn (pool b), separators aside', async () => {
    /**
     * @param {ReturnType<typeof createFakeBookmarks>} fake
     */
    const populate = async (fake) => {
      const api = fake.api;
      const f = await api.create({ parentId: 'toolbar_____', title: 'Folder' });
      await api.create({ parentId: f.id, title: 'Dup', url: 'https://dup.example/' });
      await api.create({ parentId: f.id, title: 'Dup', url: 'https://dup.example/' });
      await api.create({ parentId: f.id, title: 'Renamed later', url: 'https://dup.example/' });
      await api.create({ parentId: 'menu________', type: 'separator' });
      await api.create({ parentId: 'menu________', title: 'Sub' });
      await api.create({ parentId: 'unfiled_____', title: 'X', url: 'https://x.example/' });
    };
    const before = createFakeBookmarks({ mode: 'firefox' });
    await populate(before);
    const pinned = pickRoots(before.snapshot(), null);
    const idMap = emptyIdMap();
    const first = await readLocalTree(before.api, pinned, idMap);
    assignGids(first, idMap, matchUnmapped(first, new Map()));
    const base = toCanonical(first);

    const after = createFakeBookmarks({ mode: 'firefox' });
    await populate(after);
    const churned = await readLocalTree(after.api, pinned, idMap);
    expect(collectUnmapped(churned)).toHaveLength(7);
    const live = new Set(collectUnmapped(churned).map((u) => u.node.localId));
    const assigned = matchUnmapped(churned, buildPools({ remote: base, base, idMap, liveLocalIds: live, intent: null }));
    expectUniqueGids(churned, assigned);
    assignGids(churned, idMap, assigned);
    const result = toCanonical(churned);
    const sepGid = result.roots.menu[0].g;
    expect(sepGid).not.toBe(base.roots.menu[0].g);
    expect(JSON.stringify(result).replace(sepGid, base.roots.menu[0].g)).toBe(JSON.stringify(base));
  });

  it('resumes a Chrome apply without duplicates (pools a and c)', async () => {
    const fake = createFakeBookmarks();
    const pinned = pickRoots(fake.snapshot(), null);
    pinned.menu = await ensureMenuPlaceholder(fake.api, pinned);
    const remote = tree({
      toolbar: [fd('f', 'F', [bm('d1', 'Dup', 'https://dup.example/'), bm('d2', 'Dup', 'https://dup.example/'), bm('c', 'C', 'https://c.example/')])],
      menu: [bm('m', 'M', 'https://m.example/')],
    });
    // The killed apply created F (idMap persisted), then Dup #1 and M (idMap not persisted).
    const idMap = emptyIdMap();
    const f = await fake.api.create({ parentId: pinned.toolbar, title: 'F' });
    idMap.byGid.set(gid('f'), f.id);
    idMap.byLocal.set(f.id, gid('f'));
    await fake.api.create({ parentId: f.id, title: 'Dup', url: 'https://dup.example/' });
    await fake.api.create({ parentId: pinned.menu, title: 'M', url: 'https://m.example/' });
    const intent = [
      { gid: gid('d1'), parentLocalId: f.id, title: 'Dup', url: 'https://dup.example/' },
      { gid: gid('d2'), parentLocalId: f.id, title: 'Dup', url: 'https://dup.example/' },
      { gid: gid('m'), parentLocalId: pinned.menu, title: 'M', url: 'https://m.example/' },
    ];
    const local = await readLocalTree(fake.api, pinned, idMap);
    const live = new Set([f.id, ...collectUnmapped(local).map((u) => u.node.localId)]);
    const assigned = matchUnmapped(local, buildPools({ remote, base: null, idMap, liveLocalIds: live, intent }));
    assignGids(local, idMap, assigned);
    expect(toCanonical(local)).toEqual(tree({
      toolbar: [fd('f', 'F', [bm('d1', 'Dup', 'https://dup.example/')])],
      menu: [bm('m', 'M', 'https://m.example/')],
    }));
  });
});

describe('matchFirstSync', () => {
  it('adopts remote gids for matching content and fresh gids for the rest', () => {
    const remote = tree({
      toolbar: [fd('work', 'Work', [bm('doc', 'Doc', 'https://d.example/')]), bm('news', 'News', 'https://n.example/')],
      other: [fd('elsewhere', 'Elsewhere', [bm('x', 'X', 'https://x.example/')])],
    });
    const local = ltree({
      toolbar: [
        lb('n1', 'News (renamed)', 'https://n.example/'),
        lf('w1', 'Work', [lb('d1', 'Doc', 'https://d.example/'), lb('e1', 'Extra', 'https://e.example/')]),
      ],
      other: [lf('o1', 'Mine', [lb('x1', 'X', 'https://x.example/')])],
    });
    const out = matchFirstSync(local, remote);
    expect(Object.fromEntries(out)).toEqual({
      n1: gid('news'), w1: gid('work'), d1: gid('doc'),
      e1: 'fresh00000000001', o1: 'fresh00000000002', x1: 'fresh00000000003',
    });
  });

  it('matches mapped nodes too, ignoring a mapped gid absent from R', () => {
    const remote = tree({ toolbar: [bm('a', 'A', 'https://a.example/')] });
    const local = ltree({ toolbar: [lb('a1', 'A', 'https://a.example/', gid('stale'))] });
    expect(matchFirstSync(local, remote)).toEqual(new Map([['a1', gid('a')]]));
  });

  it('keeps mapped gids present in R before content matching (resumed duplicates)', () => {
    const remote = tree({ toolbar: [bm('d1', 'Dup', 'https://dup.example/'), bm('d2', 'Dup', 'https://dup.example/'), bm('d3', 'Dup', 'https://dup.example/')] });
    const local = ltree({
      toolbar: [
        lb('l1', 'Dup', 'https://dup.example/', gid('d2')),
        lb('l2', 'Dup', 'https://dup.example/'),
        lb('l3', 'Dup', 'https://dup.example/', gid('d1')),
        lb('l4', 'Dup', 'https://dup.example/'),
      ],
    });
    const out = matchFirstSync(local, remote);
    expect(Object.fromEntries(out)).toEqual({ l1: gid('d2'), l3: gid('d1'), l2: gid('d3'), l4: 'fresh00000000001' });
    expectUniqueGids(local, out);
  });

  it('keeps an identity-matched node even when it moved, and matches under it', () => {
    const remote = tree({ other: [fd('f', 'F', [bm('c', 'C', 'https://c.example/')])] });
    const local = ltree({ toolbar: [lf('f1', 'F renamed', [lb('c1', 'C', 'https://c.example/')], gid('f'))] });
    expect(matchFirstSync(local, remote)).toEqual(new Map([['f1', gid('f')], ['c1', gid('c')]]));
  });

  it('never assigns one gid twice on random duplicate-heavy trees', () => {
    let seed = 7;
    /**
     * @param {number} n
     * @returns {number}
     */
    const rand = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const titles = ['A', 'B'];
    const urls = ['https://a.example/', 'https://b.example/'];
    for (let round = 0; round < 30; round++) {
      let next = 0;
      /** @type {(depth: number) => TreeNode[]} */
      const remoteNodes = (depth) => Array.from({ length: rand(5) }, () => {
        const g = gid(`r${next++}`);
        return depth < 2 && rand(3) === 0 ? { g, t: 'f', n: titles[rand(2)], c: remoteNodes(depth + 1) } : { g, t: 'b', n: titles[rand(2)], u: urls[rand(2)] };
      });
      const remote = tree({ toolbar: remoteNodes(0), other: remoteNodes(0) });
      const remoteGids = JSON.stringify(remote).match(/r\d+_+/g) ?? [];
      /** @type {(depth: number) => LocalNode[]} */
      const localNodes = (depth) => Array.from({ length: rand(5) }, () => {
        const id = `l${next++}`;
        const g = rand(3) === 0 && remoteGids.length ? remoteGids[rand(remoteGids.length)] : null;
        return depth < 2 && rand(3) === 0 ? lf(id, titles[rand(2)], localNodes(depth + 1), g) : lb(id, titles[rand(2)], urls[rand(2)], g);
      });
      const local = ltree({ toolbar: localNodes(0), other: localNodes(0) });
      // Readers never yield one gid twice; drop repeats as readLocalTree does.
      const seen = new Set();
      /**
       * @param {LocalNode[]} nodes
       * @returns {void}
       */
      const dedupe = (nodes) => nodes.forEach((n) => {
        if (n.gid !== null && seen.has(n.gid)) n.gid = null;
        if (n.gid !== null) seen.add(n.gid);
        if (n.c) dedupe(n.c);
      });
      Object.values(local.roots).forEach(dedupe);
      const first = matchFirstSync(local, remote);
      const firstOnly = new Map(first);
      /**
       * @param {LocalNode[]} nodes
       * @returns {LocalNode[]}
       */
      const unmap = (nodes) => nodes.map((n) => ({ ...n, gid: null, ...(n.c ? { c: unmap(n.c) } : {}) }));
      expectUniqueGids({ ...local, roots: { ...local.roots, toolbar: unmap(local.roots.toolbar), other: unmap(local.roots.other) } }, firstOnly);
      expect(new Set(first.values()).size).toBe(first.size);
      const unmapped = matchUnmapped(local, buildPools({ remote, base: null, idMap: emptyIdMap(), liveLocalIds: new Set(), intent: null }));
      expectUniqueGids(local, unmapped);
    }
  });
});
