/**
 * Seeded property test: 3 replicas (2 that hold every node, 1 "Chrome" that
 * cannot hold separators) edit offline and sync in random order against one
 * linear head, through merge3 alone. Every replica must converge, a quiet
 * round must commit nothing, and a node may be missing at the end only if
 * some deletion of it had seen each of its edits (or already held the value
 * the edit wrote).
 */
import { describe, expect, it } from 'vitest';
import { dropNodes, merge3, reinsertNodes } from '../src/core/merge3.js';
import { expectValidTree, nodesOf, rng } from './helpers/tree-builders.js';

/** @import { Tree, TreeNode } from '../src/core/codec.js' */

/**
 * @typedef {object} Replica
 * @property {boolean} chrome Cannot hold separators.
 * @property {Tree} base
 * @property {Tree} work
 * @property {Set<number>} seen Edit ids its base includes, plus its own.
 */

/**
 * @typedef {object} Sim
 * @property {Tree} head
 * @property {number} commits
 * @property {number} nextEdit
 * @property {Map<string, {id: number, value: string}[]>} edits gid → edits
 * @property {Map<string, {seen: Set<number>, value: string}[]>} deletions gid → deletions: edits seen, base value
 * @property {Set<number>} headSeen
 * @property {Set<string>} chromeDeleted Folders the separator-less replica deleted.
 */

const ROOTS = ['toolbar', 'menu', 'other', 'mobile'];
const SEEDS = 150;
const STEPS = 60;

/**
 * @param {Tree} t
 * @returns {string}
 */
const key = (t) => JSON.stringify(t);

/**
 * @param {() => number} rand
 * @param {number} n
 * @returns {number}
 */
const int = (rand, n) => Math.floor(rand() * n);

/**
 * Separator gids of a tree.
 * @param {Tree} t
 * @returns {Set<string>}
 */
const separators = (t) => new Set([...nodesOf(t)].filter(([, v]) => v.node.t === 's').map(([g]) => g));

/**
 * Applies one random edit in place.
 * @param {() => number} rand
 * @param {Tree} t
 * @param {{newGid: () => string, separators: boolean}} ctx
 */
function randomEdit(rand, t, ctx) {
  /** @type {TreeNode[][]} */
  const lists = ROOTS.map((r) => t.roots[r]);
  /** @type {{node: TreeNode, list: TreeNode[]}[]} */
  const placed = [];
  const walk = (list) => {
    for (const node of list) {
      placed.push({ node, list });
      if (node.t === 'f') {
        lists.push(node.c);
        walk(node.c);
      }
    }
  };
  for (const r of ROOTS) walk(t.roots[r]);
  const anyList = () => lists[int(rand, lists.length)];
  const insert = (list, node) => list.splice(int(rand, list.length + 1), 0, node);
  const op = int(rand, 10);
  if (op <= 2 || placed.length === 0) {
    const kind = int(rand, ctx.separators ? 4 : 3);
    const g = ctx.newGid();
    if (kind === 0) insert(anyList(), { g, t: 'f', n: `F${g.slice(-3)}`, c: [] });
    else if (kind === 3) insert(anyList(), { g, t: 's', n: '' });
    else insert(anyList(), { g, t: 'b', n: `B${g.slice(-3)}`, u: `https://${g.slice(-4)}.example/` });
    return;
  }
  const { node, list } = placed[int(rand, placed.length)];
  if (op === 3 && node.t !== 's') node.n = `${node.n.slice(0, 6)}~${int(rand, 100)}`;
  else if (op === 4 && node.t === 'b') node.u = `https://u${int(rand, 100)}.example/`;
  else if (op === 5 || op === 6) {
    // Move, never into its own subtree.
    const inside = new Set();
    const mark = (n) => {
      if (n.t === 'f') {
        inside.add(n.c);
        n.c.forEach(mark);
      }
    };
    mark(node);
    const targets = lists.filter((l) => !inside.has(l));
    list.splice(list.indexOf(node), 1);
    insert(targets[int(rand, targets.length)], node);
  } else if (op === 7) {
    list.splice(list.indexOf(node), 1);
  } else {
    const l = anyList();
    for (let i = l.length - 1; i > 0; i--) {
      const j = int(rand, i + 1);
      [l[i], l[j]] = [l[j], l[i]];
    }
  }
}

/**
 * Fields merge3 compares for edit-beats-delete.
 * @param {{node: TreeNode, parent: string}} v
 * @returns {string}
 */
const fields = (v) => JSON.stringify([v.node.n, v.node.u, v.parent]);

/**
 * One sync of a replica against the head, as the session would do it. Before
 * merging it records the replica's live edits (fields differing from its
 * base) and deletions (base nodes missing from its working copy), each with
 * the set of edits the replica had seen.
 * @param {Replica} rep
 * @param {Sim} sim
 * @returns {boolean} Whether it committed.
 */
function sync(rep, sim) {
  const head = sim.head;
  const base = rep.chrome ? dropNodes(rep.base, separators(rep.base)) : rep.base;
  const before = nodesOf(base);
  const after = nodesOf(rep.work);
  for (const [g, v] of after) {
    const old = before.get(g);
    if (old && fields(old) !== fields(v)) {
      const id = sim.nextEdit++;
      rep.seen.add(id);
      if (!sim.edits.has(g)) sim.edits.set(g, []);
      sim.edits.get(g).push({ id, value: fields(v) });
    }
  }
  for (const [g, v] of before) {
    if (after.has(g)) continue;
    if (!sim.deletions.has(g)) sim.deletions.set(g, []);
    sim.deletions.get(g).push({ seen: new Set(rep.seen), value: fields(v) });
    if (rep.chrome && v.node.t === 'f') sim.chromeDeleted.add(g);
  }

  let M;
  if (rep.chrome) {
    const hidden = separators(head);
    M = reinsertNodes(merge3(base, rep.work, dropNodes(head, hidden)).tree, head, hidden);
  } else {
    M = merge3(rep.base, rep.work, head).tree;
  }
  expectValidTree(M);
  expect(merge3(M, M, M).tree).toEqual(M);
  let committed = false;
  if (key(M) !== key(head)) {
    sim.head = M;
    sim.commits++;
    committed = true;
  }
  for (const id of rep.seen) sim.headSeen.add(id);
  rep.seen = new Set(sim.headSeen);
  rep.base = M;
  rep.work = rep.chrome ? dropNodes(M, separators(M)) : structuredClone(M);
  return committed;
}

describe('merge3 property: 3 replicas converge', () => {
  it(`converges for ${SEEDS} seeds`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      try {
        runSeed(seed);
      } catch (error) {
        throw new Error(`seed ${seed}: ${/** @type {Error} */ (error).message}`, { cause: error });
      }
    }
  });
});

/**
 * @param {number} seed
 */
function runSeed(seed) {
  const rand = rng(seed);
  let counter = 0;
  const newGid = () => `g${String(counter++).padStart(15, '0')}`;
  const seedTree = { schema: 1, roots: { toolbar: [], menu: [], other: [], mobile: [] } };
  for (let i = 0; i < 15; i++) randomEdit(rand, seedTree, { newGid, separators: true });
  /** @type {Sim} */
  const sim = {
    head: seedTree,
    commits: 0,
    nextEdit: 0,
    edits: new Map(),
    deletions: new Map(),
    headSeen: new Set(),
    chromeDeleted: new Set(),
  };
  const replicas = [0, 1, 2].map((i) => ({
    chrome: i === 2,
    base: structuredClone(seedTree),
    work: i === 2 ? dropNodes(seedTree, separators(seedTree)) : structuredClone(seedTree),
    seen: new Set(),
  }));
  const everSeen = new Map();
  const remember = (t) => {
    for (const [g, v] of nodesOf(t)) everSeen.set(g, v);
  };
  remember(seedTree);

  for (let step = 0; step < STEPS; step++) {
    const rep = replicas[int(rand, 3)];
    if (rand() < 0.6) {
      randomEdit(rand, rep.work, { newGid, separators: !rep.chrome });
    } else {
      sync(rep, sim);
    }
    // Only committed nodes count: a local add deleted before a sync never existed.
    remember(sim.head);
  }

  // Quiescent rounds: the first merges everything, the second commits nothing.
  for (const rep of replicas) sync(rep, sim);
  for (const rep of replicas) expect(sync(rep, sim)).toBe(false);
  for (const rep of replicas) expect(key(rep.base)).toBe(key(sim.head));

  // A missing node needs a deletion by someone who had seen each of its
  // edits, or whose base already held the value that edit wrote.
  const final = nodesOf(sim.head);
  for (const [g, last] of everSeen) {
    if (final.has(g)) continue;
    const edits = sim.edits.get(g) ?? [];
    const justified = (sim.deletions.get(g) ?? [])
      .some((d) => edits.every((e) => d.seen.has(e.id) || d.value === e.value));
    if (justified) continue;
    // Known limit: a separator added remotely inside a folder the Chrome
    // replica deleted is not re-inserted (its parent is gone).
    let p = last.parent;
    let exempt = false;
    while (p && everSeen.has(p)) {
      if (sim.chromeDeleted.has(p)) exempt = last.node.t === 's';
      p = everSeen.get(p).parent;
    }
    expect(exempt, `lost live node ${g}`).toBe(true);
  }
}
describe('merge3 identities on random trees', () => {
  it('merge3(B,B,R)=R, merge3(B,L,B)=L, merge3(B,X,X)=X', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = rng(seed * 7919);
      let counter = 0;
      const newGid = () => `h${String(counter++).padStart(15, '0')}`;
      const B = { schema: 1, roots: { toolbar: [], menu: [], other: [], mobile: [] } };
      const ctx = { newGid, separators: true };
      for (let i = 0; i < 20; i++) randomEdit(rand, B, ctx);
      const X = structuredClone(B);
      for (let i = 0; i < 8; i++) randomEdit(rand, X, ctx);
      expect(merge3(B, B, X).tree, `seed ${seed}`).toEqual(X);
      expect(merge3(B, X, B).tree, `seed ${seed}`).toEqual(X);
      expect(merge3(B, X, X).tree, `seed ${seed}`).toEqual(X);
      expect(key(merge3(B, B, X).tree), `seed ${seed}`).toBe(key(X));
    }
  });
});
