/**
 * Mass-delete guard: counts removal roots, applies the thresholds, and
 * handles approval sets and the envelope's `confirmed` list.
 * @module core/guard
 */

import { ROOT_KEYS } from './codec.js';

/** @import { Tree, TreeNode } from './codec.js' */

/** Removal roots allowed per run: max(MIN_ROOTS, ROOTS_SHARE × synced nodes). */
export const MIN_ROOTS = 20;
export const ROOTS_SHARE = 0.02;

/** Removed nodes allowed per run: max(MIN_REMOVED, REMOVED_SHARE × synced nodes). */
export const MIN_REMOVED = 50;
export const REMOVED_SHARE = 0.25;

/**
 * Removals going from one tree to another.
 * @typedef {object} Removals
 * @property {string[]} roots Gids of the top-most removed nodes.
 * @property {number} count Total removed nodes, roots included.
 */

/**
 * One removal root, for the confirm screen.
 * @typedef {object} RemovalSummary
 * @property {string} gid
 * @property {'b' | 'f' | 's'} t
 * @property {string} n Title.
 * @property {string} [u] URL, for a bookmark.
 * @property {number} count Nodes in its subtree, itself included.
 * @property {'local' | 'remote'} side `local`: applying M removes it here; `remote`: committing M removes it from R.
 */

/**
 * @typedef {object} GuardResult
 * @property {boolean} tripped
 * @property {string[]} removalRoots Counted removal roots (not approved, not in `R.confirmed`).
 * @property {number} removedCount Counted removed nodes.
 * @property {number} syncedCount Nodes the thresholds are relative to (nodes in L ∪ R).
 * @property {{maxRoots: number, maxRemoved: number}} limits
 * @property {RemovalSummary[]} summary Every removal root, counted or not.
 */

/**
 * @typedef {object} GuardInput
 * @property {Tree} local `L`.
 * @property {Tree} remote `R`.
 * @property {Tree} merged `M`.
 * @property {ReadonlySet<string>} [approved] Removal roots the user approved on this device.
 * @property {readonly string[]} [confirmed] `R.confirmed`, approved on another device.
 */

/**
 * Thresholds for a tree of `syncedCount` nodes. The guard trips when a count
 * is strictly above its limit.
 * @param {number} syncedCount
 * @returns {{maxRoots: number, maxRemoved: number}}
 */
export function limits(syncedCount) {
  return {
    maxRoots: Math.max(MIN_ROOTS, Math.floor(ROOTS_SHARE * syncedCount)),
    maxRemoved: Math.max(MIN_REMOVED, Math.floor(REMOVED_SHARE * syncedCount)),
  };
}

/**
 * One node of a tree with its parent, for walking ancestors.
 * @typedef {object} Placed
 * @property {TreeNode} node
 * @property {string} parent Parent gid or root key.
 */

/**
 * @param {Tree} tree
 * @returns {Map<string, Placed>} In document order.
 */
function placeAll(tree) {
  /** @type {Map<string, Placed>} */
  const out = new Map();
  /**
   * @param {string} parent
   * @param {readonly TreeNode[]} list
   */
  const walk = (parent, list) => {
    for (const node of list) {
      out.set(node.g, { node, parent });
      if (node.t === 'f') walk(node.g, node.c);
    }
  };
  for (const root of ROOT_KEYS) walk(root, tree.roots[root] ?? []);
  return out;
}

/**
 * @param {Map<string, Placed>} from
 * @param {Set<string>} toGids
 * @returns {{roots: string[], removed: string[], rootOf: Map<string, string>}}
 *   Removal roots and removed gids in document order, and each removed
 *   gid's removal root.
 */
function diff(from, toGids) {
  /** @type {string[]} */
  const roots = [];
  /** @type {string[]} */
  const removed = [];
  /** @type {Map<string, string>} */
  const rootOf = new Map();
  for (const [g, { parent }] of from) {
    if (toGids.has(g)) continue;
    removed.push(g);
    const above = rootOf.get(parent);
    if (above === undefined) roots.push(g);
    rootOf.set(g, above ?? g);
  }
  return { roots, removed, rootOf };
}

/**
 * Removal roots and the removed count going from `from` to `to`. A node is
 * removed when its gid is absent anywhere in `to`; a move is not a removal.
 * @param {Tree} from
 * @param {Tree} to
 * @returns {Removals}
 */
export function removals(from, to) {
  const { roots, removed } = diff(placeAll(from), new Set(placeAll(to).keys()));
  return { roots, count: removed.length };
}

/**
 * Runs the guard over L→M (what applying `M` removes here) and R→M (what
 * committing `M` removes from the head). Roots in `approved` or `confirmed`
 * are not counted, nor is any node in their subtrees.
 *
 * Pass `L`, the full `R` and `M` after `reinsertNodes`. That form also counts
 * a hidden node that goes with a folder this device deleted as a remote-side
 * removal. (`L`, `project(R)` and `M` before re-insertion is consistent too
 * but misses those.) Never mix a projected `M` with a full `R`: every hidden
 * node would look like a removal.
 * @param {GuardInput} input
 * @returns {GuardResult}
 */
export function checkGuard(input) {
  const { local, remote, merged } = input;
  const skip = new Set([...(input.approved ?? []), ...(input.confirmed ?? [])]);
  const L = placeAll(local);
  const R = placeAll(remote);
  const mGids = new Set(placeAll(merged).keys());

  /** @type {RemovalSummary[]} */
  const summary = [];
  /** @type {Set<string>} */
  const countedRoots = new Set();
  /** @type {Set<string>} */
  const countedNodes = new Set();
  for (const [side, from] of /** @type {const} */ ([['local', L], ['remote', R]])) {
    const { roots, removed, rootOf } = diff(from, mGids);
    /** @type {Map<string, number>} */
    const sizes = new Map();
    for (const g of removed) {
      const root = /** @type {string} */ (rootOf.get(g));
      sizes.set(root, (sizes.get(root) ?? 0) + 1);
      if (!skip.has(root)) countedNodes.add(g);
    }
    for (const g of roots) {
      const { node } = /** @type {Placed} */ (from.get(g));
      /** @type {RemovalSummary} */
      const entry = { gid: g, t: node.t, n: node.n, count: /** @type {number} */ (sizes.get(g)), side };
      if (node.t === 'b') entry.u = node.u;
      summary.push(entry);
      if (!skip.has(g)) countedRoots.add(g);
    }
  }

  const syncedCount = new Set([...L.keys(), ...R.keys()]).size;
  const max = limits(syncedCount);
  return {
    tripped: countedRoots.size > max.maxRoots || countedNodes.size > max.maxRemoved,
    removalRoots: [...countedRoots],
    removedCount: countedNodes.size,
    syncedCount,
    limits: max,
    summary,
  };
}

/**
 * The `confirmed` list for a commit: the approved removal roots that this
 * commit actually removes relative to `R`, sorted. Empty when none.
 * @param {GuardResult} result
 * @param {ReadonlySet<string>} approved
 * @returns {string[]}
 */
export function confirmedFor(result, approved) {
  const out = new Set();
  for (const entry of result.summary) {
    if (entry.side === 'remote' && approved.has(entry.gid)) out.add(entry.gid);
  }
  return [...out].sort();
}
