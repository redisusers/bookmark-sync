import { describe, expect, it } from 'vitest';
import { CREATE_BATCH, isPermanentCreateError, planApply, runApply } from '../src/ext/apply.js';
import { createFakeBookmarks } from './fakes/bookmarks.js';

/** @import { Tree, TreeNode } from '../src/core/codec.js' */
/** @import { PinnedRoots, BrowserNode } from '../src/ext/roots.js' */
/** @import { ApplyIntent } from '../src/ext/apply.js' */

const ROOTS = /** @type {const} */ (['toolbar', 'menu', 'other', 'mobile']);

/* @param {Partial<Tree['roots']>} roots @returns {Tree} */
const tree = (roots = {}) => ({ schema: 1, roots: { toolbar: [], menu: [], other: [], mobile: [], ...roots } });
/* @returns {TreeNode} */
const b = (g, n, u = `https://example.com/${g}`) => ({ g, t: 'b', n, u });
/* @returns {TreeNode} */
const f = (g, n, c = []) => ({ g, t: 'f', n, c });
/* @returns {TreeNode} */
const s = (g) => ({ g, t: 's', n: '' });

const CHROME_PINNED = { kind: 'chrome', set: 'local', toolbar: '1', menu: null, other: '2', mobile: '3' };
const FIREFOX_PINNED = {
  kind: 'firefox', set: 'firefox', toolbar: 'toolbar_____', menu: 'menu________', other: 'unfiled_____', mobile: 'mobile______',
};

/*
 * A browser, its pinned roots, an id map and recorded persistence.
 * @param {'chrome' | 'firefox'} mode
 * @param {object} [options]
 */
function setup(mode = 'chrome', options = {}) {
  const fake = createFakeBookmarks({ mode, ...options });
  /** @type {PinnedRoots} */
  const pinned = /** @type {PinnedRoots} */ ({ ...(mode === 'chrome' ? CHROME_PINNED : FIREFOX_PINNED) });
  const idMap = { byGid: new Map(), byLocal: new Map() };
  /** @type {(ApplyIntent | null)[]} */
  const intents = [];
  /** @type {[string, string][][]} */
  const entries = [];
  /** @type {string[]} */
  const unrep = [];
  const persist = {
    setIntent: async (i) => void intents.push(i),
    addIdMapEntries: async (e) => void entries.push(e),
    addUnrepresentable: async (g) => void unrep.push(...g),
  };
  return { fake, api: fake.api, pinned, idMap, intents, entries, unrep, persist, kind: mode };
}

/* Puts `t` into the browser directly and maps it. */
async function seed(env, t) {
  const { api, pinned, idMap, kind } = env;
  /* @param {TreeNode[]} nodes @param {string} parentId */
  const add = async (nodes, parentId) => {
    for (const node of nodes) {
      const details = { parentId, title: node.n };
      if (node.t === 'b') details.url = node.u;
      if (node.t === 's') details.type = 'separator';
      const created = await api.create(details);
      idMap.byGid.set(node.g, created.id);
      idMap.byLocal.set(created.id, node.g);
      if (node.t === 'f') await add(node.c, created.id);
    }
  };
  for (const root of ROOTS) {
    if (!t.roots[root].length) continue;
    let parentId = pinned[root];
    if (root === 'menu' && kind === 'chrome' && !parentId) parentId = await placeholder(env);
    await add(t.roots[root], parentId);
  }
  env.fake.calls.length = 0;
}

/* Chrome: creates the menu placeholder under Other bookmarks. */
async function placeholder(env) {
  if (env.pinned.menu) return env.pinned.menu;
  const folder = await env.api.create({ parentId: env.pinned.other, title: 'Bookmarks Menu' });
  env.pinned.menu = folder.id;
  env.idMap.byGid.set('menu', folder.id);
  env.idMap.byLocal.set(folder.id, 'menu');
  return folder.id;
}

/* Reads the browser back as a canonical tree through the id map. */
function readBack(env) {
  const { fake, pinned, idMap, kind } = env;
  const all = new Map();
  /* @param {BrowserNode} n */
  const index = (n) => {
    all.set(n.id, n);
    for (const c of n.children ?? []) index(c);
  };
  index(fake.snapshot());
  /* @param {BrowserNode[]} children @returns {TreeNode[]} */
  const conv = (children) => children
    .filter((c) => !(kind === 'chrome' && c.id === pinned.menu))
    .map((c) => {
      const g = idMap.byLocal.get(c.id) ?? `?${c.title}`;
      if (c.url !== undefined) return { g, t: 'b', n: c.title, u: c.url };
      if (c.type === 'separator') return { g, t: 's', n: '' };
      return { g, t: 'f', n: c.title, c: conv(c.children ?? []) };
    });
  const out = tree();
  for (const root of ROOTS) {
    const id = pinned[root];
    out.roots[root] = id && all.has(id) ? conv(all.get(id).children ?? []) : [];
  }
  return out;
}

/* Plans `live → target` and runs it. */
async function apply(env, live, target) {
  const plan = planApply(live, target);
  const outcome = await runApply(plan, {
    api: env.api, kind: env.kind, pinned: env.pinned, idMap: env.idMap, working: live, persist: env.persist,
  });
  return { plan, outcome };
}

describe('planApply', () => {
  it('orders creates folders top-down, then bookmarks', () => {
    const target = tree({ toolbar: [b('b1', 'one'), f('f1', 'F1', [f('f2', 'F2', [b('b2', 'two')]), s('s1')])] });
    const plan = planApply(tree(), target);
    expect(plan.creates.map((c) => c.gid)).toEqual(['f1', 'f2', 'b1', 'b2', 's1']);
    expect(plan.creates[0]).toMatchObject({ parentGid: 'toolbar', index: 1, t: 'f', n: 'F1' });
    expect(plan.creates[3]).toMatchObject({ parentGid: 'f2', index: 0, t: 'b', u: 'https://example.com/b2' });
  });

  it('emits moves, changed-field updates and no separator updates', () => {
    const live = tree({ toolbar: [b('a', 'A'), f('f', 'F', [b('c', 'C')]), s('s')] });
    const target = tree({ toolbar: [f('f', 'F2', []), s('s')], other: [b('a', 'A', 'https://new.example/'), b('c', 'C')] });
    const plan = planApply(live, target);
    expect(plan.moves).toEqual([
      { op: 'move', gid: 'a', parentGid: 'other', index: 0 },
      { op: 'move', gid: 'c', parentGid: 'other', index: 1 },
    ]);
    expect(plan.updates).toEqual([
      { op: 'update', gid: 'f', n: 'F2' },
      { op: 'update', gid: 'a', u: 'https://new.example/' },
    ]);
  });

  it('removes only removal roots, deepest first, with their known descendants', () => {
    const live = tree({ toolbar: [f('f', 'F', [f('g', 'G', [b('x', 'X')]), b('y', 'Y')]), f('h', 'H', [f('i', 'I', [b('z', 'Z')])])] });
    const target = tree({ toolbar: [f('h', 'H', [])] });
    const plan = planApply(live, target);
    expect(plan.removals).toEqual([
      { op: 'remove', gid: 'i', known: ['z'] },
      { op: 'remove', gid: 'f', known: expect.arrayContaining(['g', 'x', 'y']) },
    ]);
    expect(plan.removals[1].known).toHaveLength(3);
  });

  it('plans reorders only where the child order changes, and is empty for equal trees', () => {
    const live = tree({ toolbar: [b('a', 'A'), b('b', 'B')], other: [b('c', 'C')] });
    expect(planApply(live, live)).toEqual({ creates: [], moves: [], updates: [], reorders: [], removals: [] });
    const target = tree({ toolbar: [b('b', 'B'), b('a', 'A')], other: [b('c', 'C')] });
    expect(planApply(live, target).reorders).toEqual([{ op: 'reorder', parentGid: 'toolbar', order: ['b', 'a'] }]);
  });
});

describe('runApply', () => {
  for (const mode of /** @type {const} */ (['chrome', 'firefox'])) {
    it(`${mode}: builds a target tree from scratch, interleaving folders and bookmarks`, async () => {
      const env = setup(mode);
      const target = tree({
        toolbar: [b('b1', 'one'), f('f1', 'F1', [b('b2', 'two'), f('f2', 'F2', [b('b3', 'three')]), b('b4', 'four')])],
        other: [f('f3', 'F3', []), b('b5', 'five')],
        mobile: [b('b6', 'six')],
      });
      const { outcome } = await apply(env, tree(), target);
      expect(outcome).toEqual({ status: 'complete', skipped: 0, unrepresentable: [] });
      expect(readBack(env)).toEqual(target);
      expect(env.intents.at(-1)).toBeNull();
      expect(env.entries.flat()).toHaveLength(9);
    });

    it(`${mode}: moves a parent below its former child (no move into own descendant)`, async () => {
      const env = setup(mode);
      const live = tree({ toolbar: [f('a', 'A', [f('b', 'B', [b('x', 'X')])])] });
      await seed(env, live);
      const target = tree({ toolbar: [f('b', 'B', [f('a', 'A', []), b('x', 'X')])] });
      const { outcome } = await apply(env, live, target);
      expect(outcome.status).toBe('complete');
      expect(outcome.skipped).toBe(0);
      expect(readBack(env)).toEqual(target);
    });

    it(`${mode}: reorders with moves that only go from a higher index to a lower one`, async () => {
      const env = setup(mode);
      const live = tree({ toolbar: ['a', 'b', 'c', 'd', 'e'].map((g) => b(g, g)) });
      await seed(env, live);
      const target = tree({ toolbar: ['e', 'c', 'a', 'd', 'b'].map((g) => b(g, g)) });
      const moves = [];
      env.api.onMoved.addListener((id, info) => void moves.push(info));
      const { outcome } = await apply(env, live, target);
      expect(outcome.skipped).toBe(0);
      expect(readBack(env)).toEqual(target);
      expect(moves.length).toBeGreaterThan(0);
      for (const info of moves) expect(info.index).toBeLessThan(info.oldIndex);
    });

    it(`${mode}: moves then renames the same node and reorders after creates, skipping nothing`, async () => {
      const env = setup(mode);
      const live = tree({ toolbar: [b('a', 'A'), f('f', 'F', [b('c', 'C')])] });
      await seed(env, live);
      const target = tree({
        toolbar: [f('f', 'F', [b('n1', 'new1'), b('c', 'C'), b('a', 'A renamed', 'https://renamed.example/'), b('n2', 'new2')])],
      });
      const { outcome } = await apply(env, live, target);
      expect(outcome).toEqual({ status: 'complete', skipped: 0, unrepresentable: [] });
      expect(readBack(env)).toEqual(target);
    });
  }

  it('batches creates by CREATE_BATCH and persists each intent before its batch', async () => {
    const env = setup('chrome');
    const many = Array.from({ length: 250 }, (_, i) => b(`b${i}`, `n${i}`));
    const target = tree({ other: many });
    const order = [];
    env.fake.beforeCall((method) => void order.push(method));
    const setIntent = env.persist.setIntent;
    env.persist.setIntent = async (i) => {
      order.push(i ? `intent:${i.length}` : 'intent:clear');
      await setIntent(i);
    };
    const { outcome } = await apply(env, tree(), target);
    expect(outcome.status).toBe('complete');
    expect(CREATE_BATCH).toBe(100);
    const intents = env.intents.filter(Boolean);
    expect(intents.map((i) => i.length)).toEqual([100, 100, 50]);
    expect(intents[0][0]).toEqual({ gid: 'b0', parentLocalId: '2', title: 'n0', url: 'https://example.com/b0' });
    expect(order[0]).toBe('intent:100');
    expect(order.slice(1, 101).every((m) => m === 'create')).toBe(true);
    expect(order[101]).toBe('intent:clear');
    expect(readBack(env)).toEqual(target);
  });

  it('ends a batch before a create whose parent is created in the same batch', async () => {
    const env = setup('firefox');
    const target = tree({ toolbar: [f('f1', 'F1', [f('f2', 'F2', [b('x', 'X')])])] });
    await apply(env, tree(), target);
    const intents = env.intents.filter(Boolean);
    expect(intents.map((i) => i.map((e) => e.gid))).toEqual([['f1'], ['f2'], ['x']]);
    expect(intents[1][0].parentLocalId).toBe(env.idMap.byGid.get('f1'));
  });

  it('creates separators with a type on Firefox and never passes a type on Chrome', async () => {
    const ff = setup('firefox');
    const target = tree({ toolbar: [b('a', 'A'), s('s1'), f('f', 'F', [])] });
    await apply(ff, tree(), target);
    expect(readBack(ff)).toEqual(target);
    const chrome = setup('chrome');
    const { outcome } = await apply(chrome, tree(), tree({ toolbar: [b('a', 'A'), f('f', 'F', [])] }));
    expect(outcome.status).toBe('complete');
    expect(chrome.fake.calls.filter((c) => c.method === 'create').every((c) => !('type' in c.args[0]))).toBe(true);
  });

  it('Chrome: fills the menu placeholder and reorders Other around it', async () => {
    const env = setup('chrome');
    const live = tree({ menu: [b('m1', 'M1')], other: [b('a', 'A'), b('b', 'B')] });
    await seed(env, live);
    const target = tree({ menu: [b('m2', 'M2'), b('m1', 'M1')], other: [b('b', 'B'), b('a', 'A'), b('c', 'C')] });
    const { outcome } = await apply(env, live, target);
    expect(outcome).toEqual({ status: 'complete', skipped: 0, unrepresentable: [] });
    expect(readBack(env)).toEqual(target);
    const other = env.fake.snapshot().children.find((c) => c.id === '2');
    expect(other.children.some((c) => c.id === env.pinned.menu)).toBe(true);
  });

  describe('freshness check', () => {
    it('skips an update when the user renamed the node after L was read', async () => {
      const env = setup('chrome');
      const live = tree({ toolbar: [b('a', 'A')] });
      await seed(env, live);
      const id = env.idMap.byGid.get('a');
      env.fake.beforeCall((method, args) => {
        if (method === 'get' && args[0] === id) return env.api.update(id, { title: 'user title' });
      });
      const { outcome } = await apply(env, live, tree({ toolbar: [b('a', 'remote title')] }));
      expect(outcome).toMatchObject({ status: 'complete', skipped: 1 });
      expect(readBack(env).roots.toolbar[0].n).toBe('user title');
      expect(env.fake.calls.some((c) => c.method === 'update' && c.args[0] === id && c.args[1].title === 'remote title')).toBe(false);
    });

    it('skips a move when the user moved the node after L was read', async () => {
      const env = setup('firefox');
      const live = tree({ toolbar: [b('a', 'A'), f('f', 'F', [])] });
      await seed(env, live);
      const id = env.idMap.byGid.get('a');
      env.fake.beforeCall((method, args) => {
        if (method === 'get' && args[0] === id) return env.api.move(id, { parentId: env.pinned.mobile });
      });
      const { outcome } = await apply(env, live, tree({ toolbar: [f('f', 'F', [b('a', 'A')])] }));
      expect(outcome).toMatchObject({ status: 'complete', skipped: 1 });
      expect(readBack(env).roots.mobile.map((n) => n.g)).toEqual(['a']);
    });

    it('keeps a folder due for removal when the user added a child, removing only known descendants', async () => {
      const env = setup('chrome');
      const live = tree({ toolbar: [f('f', 'F', [b('x', 'X'), f('g', 'G', [b('y', 'Y')])]), b('keep', 'K')] });
      await seed(env, live);
      const folderId = env.idMap.byGid.get('f');
      env.fake.beforeCall((method, args) => {
        if (method === 'getSubTree' && args[0] === folderId) {
          return env.api.create({ parentId: folderId, title: 'user added', url: 'https://user.example/' });
        }
      });
      const { outcome } = await apply(env, live, tree({ toolbar: [b('keep', 'K')] }));
      expect(outcome.status).toBe('complete');
      expect(outcome.skipped).toBeGreaterThanOrEqual(1);
      const back = readBack(env);
      expect(back.roots.toolbar.map((n) => n.g)).toEqual(['f', 'keep']);
      expect(back.roots.toolbar[0].c).toEqual([{ g: '?user added', t: 'b', n: 'user added', u: 'https://user.example/' }]);
    });

    it('keeps a node the target keeps when the user moves it back into a folder due for removal', async () => {
      const env = setup('chrome');
      const live = tree({ toolbar: [f('F', 'F', [f('a', 'A', [b('X', 'X')]), f('b', 'B', [])]), f('G', 'G', [])] });
      await seed(env, live);
      const x = env.idMap.byGid.get('X');
      env.fake.beforeCall((method, args) => {
        if (method === 'get' && args[0] === x) return env.api.move(x, { parentId: env.idMap.byGid.get('b') });
      });
      const target = tree({ toolbar: [f('G', 'G', [b('X', 'X')])] });
      expect(planApply(live, target).removals).toEqual([{ op: 'remove', gid: 'F', known: expect.not.arrayContaining(['X']) }]);
      const { outcome } = await apply(env, live, target);
      expect(outcome.status).toBe('complete');
      expect(outcome.skipped).toBeGreaterThanOrEqual(1);
      const [nodeX] = await env.api.get(x);
      expect(nodeX.parentId).toBe(env.idMap.byGid.get('b'));
    });

    it('reorders around a mapped child the working copy does not hold (projected away)', async () => {
      const env = setup('chrome');
      const full = tree({ toolbar: [b('a', 'A'), b('p', 'P', 'place:sort=8'), b('b', 'B')] });
      await seed(env, full);
      const live = tree({ toolbar: [b('a', 'A'), b('b', 'B')] });
      const { outcome } = await apply(env, live, tree({ toolbar: [b('b', 'B'), b('a', 'A')] }));
      expect(outcome).toEqual({ status: 'complete', skipped: 0, unrepresentable: [] });
      const kids = await env.api.getChildren('1');
      expect(kids.map((k) => env.idMap.byLocal.get(k.id)).filter((g) => g !== 'p')).toEqual(['b', 'a']);
      expect(kids).toHaveLength(3);
    });

    it('skips a reorder when the child set changed, and silently skips removing a vanished node', async () => {
      const env = setup('chrome');
      const live = tree({ toolbar: [b('a', 'A'), b('b', 'B')], other: [b('gone', 'G')] });
      await seed(env, live);
      await env.api.remove(env.idMap.byGid.get('gone'));
      env.fake.beforeCall((method, args) => {
        if (method === 'getChildren' && args[0] === '1') return env.api.create({ parentId: '1', title: 'n', url: 'https://n.example/' });
      });
      const { outcome } = await apply(env, live, tree({ toolbar: [b('b', 'B'), b('a', 'A')] }));
      expect(outcome).toMatchObject({ status: 'complete', skipped: 1 });
      expect(env.fake.calls.filter((c) => c.method === 'move')).toHaveLength(0);
    });

    it('counts an update of a vanished node as skipped', async () => {
      const env = setup('firefox');
      const live = tree({ toolbar: [b('a', 'A')] });
      await seed(env, live);
      env.fake.vanish(env.idMap.byGid.get('a'));
      const { outcome } = await apply(env, live, tree({ toolbar: [b('a', 'A2')] }));
      expect(outcome).toMatchObject({ status: 'complete', skipped: 1 });
    });
  });

  describe('failures', () => {
    it('puts a permanently rejected URL in unrepresentable and completes', async () => {
      const env = setup('firefox');
      const target = tree({ toolbar: [b('ok', 'OK'), b('js', 'JS', 'javascript:void(0)')] });
      const { outcome } = await apply(env, tree(), target);
      expect(outcome).toEqual({ status: 'complete', skipped: 0, unrepresentable: ['js'] });
      expect(env.unrep).toEqual(['js']);
      expect(readBack(env).roots.toolbar.map((n) => n.g)).toEqual(['ok']);
    });

    it('aborts on a transient create failure, keeping created entries and the intent', async () => {
      const env = setup('chrome');
      const target = tree({ toolbar: [b('a', 'A'), b('b', 'B'), b('c', 'C')] });
      env.fake.failNext({ method: 'create', match: ([d]) => d.title === 'B' });
      const { outcome } = await apply(env, tree(), target);
      expect(outcome.status).toBe('aborted');
      expect(outcome.error).toBeInstanceOf(Error);
      expect(env.entries.flat().map(([g]) => g)).toEqual(['a']);
      expect(env.intents.at(-1)?.map((i) => i.gid)).toEqual(['a', 'b', 'c']);
    });

    it('aborts on a transient move failure and on a non-not-found freshness error', async () => {
      const env = setup('chrome');
      const live = tree({ toolbar: [b('a', 'A'), f('f', 'F', [])] });
      await seed(env, live);
      env.fake.failNext({ method: 'move' });
      const target = tree({ toolbar: [f('f', 'F', [b('a', 'A')])] });
      expect((await apply(env, live, target)).outcome.status).toBe('aborted');
      env.fake.failNext({ method: 'get', error: new Error('quota exceeded') });
      expect((await apply(env, live, target)).outcome.status).toBe('aborted');
    });
  });
});

describe('isPermanentCreateError', () => {
  it('treats invalid-URL rejections as permanent and others as transient', () => {
    expect(isPermanentCreateError(new Error('Invalid URL.'), 'chrome')).toBe(true);
    expect(isPermanentCreateError(new Error('Invalid bookmark URL: javascript:x'), 'firefox')).toBe(true);
    expect(isPermanentCreateError(new Error("Can't find parent bookmark for id."), 'chrome')).toBe(false);
    expect(isPermanentCreateError(new Error('injected failure'), 'firefox')).toBe(false);
    expect(isPermanentCreateError('weird', 'chrome')).toBe(false);
  });
});
