/**
 * Small builders and checks for canonical trees, for core tests. They do not
 * use codec.js, so tests of pure tree code run on their own.
 */
import { expect } from 'vitest';

/** @import { Tree, TreeNode, BookmarkNode, FolderNode, SeparatorNode } from '../../src/core/codec.js' */

const ROOTS = ['toolbar', 'menu', 'other', 'mobile'];

/**
 * @param {string} g
 * @param {string} [n]
 * @param {string} [u]
 * @returns {BookmarkNode}
 */
export const b = (g, n = g, u = `https://${g}.example/`) => ({ g, t: 'b', n, u });

/**
 * @param {string} g
 * @param {TreeNode[]} [c]
 * @param {string} [n]
 * @returns {FolderNode}
 */
export const f = (g, c = [], n = g) => ({ g, t: 'f', n, c });

/**
 * @param {string} g
 * @returns {SeparatorNode}
 */
export const s = (g) => ({ g, t: 's', n: '' });

/**
 * @param {Partial<Record<'toolbar' | 'menu' | 'other' | 'mobile', TreeNode[]>>} [roots]
 * @returns {Tree}
 */
export const tree = (roots = {}) => ({
  schema: 1,
  roots: {
    toolbar: roots.toolbar ?? [],
    menu: roots.menu ?? [],
    other: roots.other ?? [],
    mobile: roots.mobile ?? [],
  },
});

/**
 * Shorthand: a tree whose toolbar holds `nodes`.
 * @param {...TreeNode} nodes
 * @returns {Tree}
 */
export const bar = (...nodes) => tree({ toolbar: nodes });

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/**
 * Every node with its parent key, in document order.
 * @param {Tree} t
 * @returns {Map<string, {node: TreeNode, parent: string}>}
 */
export function nodesOf(t) {
  const out = new Map();
  const walk = (parent, list) => {
    for (const node of list) {
      out.set(node.g, { node, parent });
      if (node.t === 'f') walk(node.g, node.c);
    }
  };
  for (const r of ROOTS) walk(r, t.roots[r]);
  return out;
}

/**
 * Every object and array inside a value.
 * @param {unknown} value
 * @param {Set<object>} [out]
 * @returns {Set<object>}
 */
export function objectsOf(value, out = new Set()) {
  if (value && typeof value === 'object') {
    out.add(value);
    for (const v of Object.values(value)) objectsOf(v, out);
  }
  return out;
}

/**
 * Asserts the canonical tree shape: four roots in order, exact keys in
 * canonical order per node type, unique gids.
 * @param {Tree} t
 */
export function expectValidTree(t) {
  expect(Object.keys(t)).toEqual(['schema', 'roots']);
  expect(t.schema).toBe(1);
  expect(Object.keys(t.roots)).toEqual(ROOTS);
  const seen = new Set();
  const walk = (list) => {
    expect(Array.isArray(list)).toBe(true);
    for (const node of list) {
      expect(seen.has(node.g), `duplicate gid ${node.g}`).toBe(false);
      seen.add(node.g);
      const keys = { b: ['g', 't', 'n', 'u'], f: ['g', 't', 'n', 'c'], s: ['g', 't', 'n'] }[node.t];
      expect(keys, `bad type ${node.t}`).toBeDefined();
      expect(Object.keys(node)).toEqual(keys);
      if (node.t === 's') expect(node.n).toBe('');
      if (node.t === 'f') walk(node.c);
    }
  };
  for (const r of ROOTS) walk(t.roots[r]);
}

/**
 * Seeded PRNG (mulberry32).
 * @param {number} seed
 * @returns {() => number} Uniform in [0, 1).
 */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
