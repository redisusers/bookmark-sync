/**
 * Three-way merge of canonical trees, per gid, with no clocks. Where both
 * sides changed the same thing, the remote side (the committed head) wins.
 * Also the helpers that hide nodes a device cannot hold before the merge and
 * put them back at their remote position afterwards.
 * @module core/merge3
 */

import { ROOT_KEYS } from './codec.js';

/** @import { Tree, TreeNode } from './codec.js' */

/**
 * A field both sides changed to different values. The remote value won; the
 * losing local value is kept for the conflict log.
 * @typedef {object} Conflict
 * @property {string} gid
 * @property {'n' | 'u' | 'parent'} field Title, URL, or parent (a move).
 * @property {string | null} base Base value (parent gid or root key for `parent`).
 * @property {string} local The losing value.
 * @property {string} remote The winning value.
 */

/**
 * @typedef {object} MergeResult
 * @property {Tree} tree The merged tree `M`.
 * @property {Conflict[]} conflicts
 */

/**
 * One node of a flattened tree.
 * @typedef {object} FlatNode
 * @property {'b' | 'f' | 's'} t
 * @property {string} n
 * @property {string} [u]
 * @property {string} parent Parent gid or root key.
 */

/**
 * A tree as maps: gid → node fields, and parent key → ordered child gids.
 * @typedef {object} Flat
 * @property {Map<string, FlatNode>} nodes
 * @property {Map<string, string[]>} kids
 */

const ROOT_SET = new Set(ROOT_KEYS);

/**
 * @param {string} key
 * @returns {boolean}
 */
const isRoot = (key) => ROOT_SET.has(key);

/**
 * @param {Tree} tree
 * @returns {Flat}
 */
function flatten(tree) {
  /** @type {Map<string, FlatNode>} */
  const nodes = new Map();
  /** @type {Map<string, string[]>} */
  const kids = new Map();
  /**
   * @param {string} key
   * @param {readonly TreeNode[]} list
   */
  const walk = (key, list) => {
    const ids = [];
    for (const node of list) {
      ids.push(node.g);
      /** @type {FlatNode} */
      const flat = { t: node.t, n: node.n, parent: key };
      if (node.t === 'b') flat.u = node.u;
      nodes.set(node.g, flat);
      if (node.t === 'f') walk(node.g, node.c);
    }
    kids.set(key, ids);
  };
  for (const root of ROOT_KEYS) walk(root, tree.roots[root] ?? []);
  return { nodes, kids };
}

/**
 * Builds a fresh canonical node (key order g, t, n, u | c).
 * @param {string} g
 * @param {FlatNode} flat
 * @param {TreeNode[]} children
 * @returns {TreeNode}
 */
function makeNode(g, flat, children) {
  if (flat.t === 'b') return { g, t: 'b', n: flat.n, u: /** @type {string} */ (flat.u) };
  if (flat.t === 'f') return { g, t: 'f', n: flat.n, c: children };
  return { g, t: 's', n: '' };
}

/**
 * Builds a tree from a parent → ordered children map and node fields.
 * @param {Map<string, string[]>} kids
 * @param {(g: string) => FlatNode} fields
 * @returns {Tree}
 */
function build(kids, fields) {
  /**
   * @param {string} key
   * @returns {TreeNode[]}
   */
  const sub = (key) => (kids.get(key) ?? []).map((g) => {
    const flat = fields(g);
    return makeNode(g, flat, flat.t === 'f' ? sub(g) : []);
  });
  return {
    schema: 1,
    roots: { toolbar: sub('toolbar'), menu: sub('menu'), other: sub('other'), mobile: sub('mobile') },
  };
}

/**
 * Three-way choice of one value. `conflict` is set when both sides changed
 * it to different values (`remote` wins).
 * @template T
 * @param {T} base
 * @param {T} local
 * @param {T} remote
 * @returns {{value: T, conflict: boolean}}
 */
function pick3(base, local, remote) {
  if (local === base || local === remote) return { value: remote, conflict: false };
  if (remote === base) return { value: local, conflict: false };
  return { value: remote, conflict: true };
}

/**
 * True when `x`'s relative order of the elements it shares with `base`
 * differs from `base`'s. Deletes, adds and moves in or out are not reorders.
 * @param {readonly string[]} x
 * @param {readonly string[]} base
 * @returns {boolean}
 */
function reordered(x, base) {
  const inX = new Set(x);
  const inBase = new Set(base);
  const a = x.filter((g) => inBase.has(g));
  const b = base.filter((g) => inX.has(g));
  return a.some((g, i) => g !== b[i]);
}

/**
 * `merge3(B, L, R)`: existence, folder deletes with rescue, per-field rules,
 * moves, cycle breaking and child order, as in the design's conflict rules.
 * Pure and deterministic; never mutates its inputs and shares no node
 * objects with them. Callers pass projected trees (unrepresentable nodes
 * already dropped) and re-insert afterwards with {@link reinsertNodes}.
 *
 * Child order (rule 6): "reordered" compares the relative order of the
 * children a side shares with `B`, so a delete, an add or a move in or out
 * is never a reorder. Children that are not in the primary order are
 * inserted in their own side's order (the other side first, then `B`), each
 * after its nearest already-placed preceding sibling, or first. Children no
 * side places (only after a cycle fallback) go last, by gid.
 * @param {Tree} base `B`, the last common version (projected).
 * @param {Tree} local `L`, the device's working copy.
 * @param {Tree} remote `R`, the committed head (projected).
 * @returns {MergeResult}
 */
export function merge3(base, local, remote) {
  const B = flatten(base);
  const L = flatten(local);
  const R = flatten(remote);
  /** @type {Conflict[]} */
  const conflicts = [];

  const all = [...new Set([...B.nodes.keys(), ...L.nodes.keys(), ...R.nodes.keys()])].sort();

  /**
   * @param {Flat} side
   * @param {string} g
   * @returns {boolean} The side changed title, URL or parent relative to `B`.
   */
  const changed = (side, g) => {
    const b = /** @type {FlatNode} */ (B.nodes.get(g));
    const x = /** @type {FlatNode} */ (side.nodes.get(g));
    return b.n !== x.n || b.u !== x.u || b.parent !== x.parent;
  };

  // Rule 1 and 2: existence, from the three inputs only.
  /** @type {Map<string, boolean>} */
  const aliveMemo = new Map();
  /**
   * @param {string} g
   * @returns {boolean}
   */
  const isAlive = (g) => {
    const memo = aliveMemo.get(g);
    if (memo !== undefined) return memo;
    const inL = L.nodes.has(g);
    const inR = R.nodes.has(g);
    let alive;
    if (!B.nodes.has(g)) alive = inL || inR;
    else if (inL && inR) alive = true;
    else if (!inL && !inR) alive = false;
    else {
      // One side (X) deleted it; the other (Y) still has it.
      const [X, Y] = inL ? [R, L] : [L, R];
      if (changed(Y, g)) alive = true;
      else {
        // A folder X deleted and Y edited survives whole.
        const p = /** @type {FlatNode} */ (Y.nodes.get(g)).parent;
        alive = !isRoot(p) && !X.nodes.has(p) && isAlive(p);
      }
    }
    aliveMemo.set(g, alive);
    return alive;
  };
  const alive = all.filter(isAlive);
  const aliveSet = new Set(alive);
  /**
   * @param {string} key
   * @returns {boolean}
   */
  const exists = (key) => isRoot(key) || aliveSet.has(key);

  // Rules 3 and 4: fields and parents.
  /** @type {Map<string, FlatNode>} */
  const merged = new Map();
  /** @type {Map<string, 'L' | 'R' | 'B' | 'root'>} Which tree the parent came from. */
  const source = new Map();
  for (const g of alive) {
    const b = B.nodes.get(g);
    const l = L.nodes.get(g);
    const r = R.nodes.get(g);
    if (l && r) {
      /** @type {FlatNode} */
      const out = { t: r.t, n: '', parent: '' };
      for (const field of /** @type {const} */ (['n', 'u', 'parent'])) {
        const choice = pick3(b ? b[field] : undefined, l[field], r[field]);
        if (choice.value !== undefined) out[field] = choice.value;
        const lv = l[field];
        const rv = r[field];
        if (choice.conflict && lv !== undefined && rv !== undefined) {
          conflicts.push({ gid: g, field, base: b?.[field] ?? null, local: lv, remote: rv });
        }
      }
      merged.set(g, out);
      source.set(g, out.parent === r.parent ? 'R' : 'L');
    } else {
      const only = /** @type {FlatNode} */ (l ?? r);
      merged.set(g, { ...only });
      source.set(g, l ? 'L' : 'R');
    }
  }

  /**
   * Walks up `tree` from `p` to the nearest surviving ancestor (or root).
   * @param {string} p
   * @param {Flat} tree
   * @returns {string}
   */
  const rescue = (p, tree) => {
    let key = p;
    while (!exists(key)) key = /** @type {FlatNode} */ (tree.nodes.get(key)).parent;
    return key;
  };
  const trees = { L, R, B };
  for (const g of alive) {
    const node = /** @type {FlatNode} */ (merged.get(g));
    if (!exists(node.parent)) {
      node.parent = rescue(node.parent, trees[/** @type {'L' | 'R'} */ (source.get(g))]);
    }
  }

  breakCycles(alive, merged, source, { L, R, B }, rescue, conflicts);

  // Rule 6: child order. Dead nodes are flattened in place in each side's
  // sequence, so rescued children sit at the deleted folder's position.
  /** @type {Map<string, Set<string>>} */
  const childSets = new Map();
  for (const key of [...ROOT_KEYS, ...alive]) childSets.set(key, new Set());
  for (const g of alive) {
    /** @type {Set<string>} */ (childSets.get(/** @type {FlatNode} */ (merged.get(g)).parent)).add(g);
  }
  /**
   * @param {Flat} tree
   * @param {string} key
   * @param {string[]} out
   * @returns {string[]}
   */
  const effective = (tree, key, out = []) => {
    for (const g of tree.kids.get(key) ?? []) {
      if (aliveSet.has(g)) out.push(g);
      else effective(tree, g, out);
    }
    return out;
  };

  /** @type {Map<string, string[]>} */
  const kids = new Map();
  for (const [key, set] of childSets) {
    if (set.size === 0) {
      kids.set(key, []);
      continue;
    }
    const inSet = (/** @type {string} */ g) => set.has(g);
    const r = effective(R, key).filter(inSet);
    const l = effective(L, key).filter(inSet);
    const b = effective(B, key).filter(inSet);
    const onlyL = !reordered(r, b) && reordered(l, b);
    const order = placeAll(onlyL ? l : r, onlyL ? [r, b] : [l, b], set);
    kids.set(key, order);
  }

  conflicts.sort((x, y) => (x.gid < y.gid ? -1 : x.gid > y.gid ? 1 : x.field < y.field ? -1 : x.field > y.field ? 1 : 0));
  return {
    tree: build(kids, (g) => /** @type {FlatNode} */ (merged.get(g))),
    conflicts,
  };
}

/**
 * Rule 5: after parents are chosen, walks ancestor chains in gid order. A
 * node in a cycle whose parent came from `L` takes `R`'s parent, or `B`'s
 * if `R` has none (rescued if dead). If no such node is left in a cycle,
 * the smallest-gid node not placed by `R` moves to the `other` root. Each
 * step removes a node from the candidates, so the loop ends.
 * @param {string[]} alive Sorted gids of surviving nodes.
 * @param {Map<string, FlatNode>} merged
 * @param {Map<string, 'L' | 'R' | 'B' | 'root'>} source
 * @param {{L: Flat, R: Flat, B: Flat}} trees
 * @param {(p: string, tree: Flat) => string} rescue
 * @param {Conflict[]} conflicts
 */
function breakCycles(alive, merged, source, trees, rescue, conflicts) {
  const parentOf = (/** @type {string} */ g) => /** @type {FlatNode} */ (merged.get(g)).parent;
  for (;;) {
    const cycle = findCycle(alive, parentOf);
    if (!cycle) return;
    cycle.sort();
    const fromL = cycle.find((g) => source.get(g) === 'L'
      && (trees.R.nodes.has(g) || trees.B.nodes.has(g)));
    if (fromL) {
      const node = /** @type {FlatNode} */ (merged.get(fromL));
      const lost = node.parent;
      const tree = trees.R.nodes.has(fromL) ? trees.R : trees.B;
      node.parent = rescue(/** @type {FlatNode} */ (tree.nodes.get(fromL)).parent, tree);
      source.set(fromL, tree === trees.R ? 'R' : 'B');
      const l = trees.L.nodes.get(fromL);
      if (l && l.parent !== node.parent) {
        conflicts.push({
          gid: fromL, field: 'parent', base: trees.B.nodes.get(fromL)?.parent ?? null, local: lost, remote: node.parent,
        });
      }
      continue;
    }
    const fallback = cycle.find((g) => source.get(g) !== 'R') ?? cycle[0];
    /** @type {FlatNode} */ (merged.get(fallback)).parent = 'other';
    source.set(fallback, 'root');
  }
}

/**
 * Finds one parent cycle, scanning start nodes in the given order.
 * @param {string[]} gids
 * @param {(g: string) => string} parentOf
 * @returns {string[] | null} The gids on the cycle.
 */
function findCycle(gids, parentOf) {
  /** @type {Set<string>} */
  const safe = new Set();
  for (const start of gids) {
    /** @type {string[]} */
    const path = [];
    /** @type {Map<string, number>} */
    const onPath = new Map();
    let key = start;
    while (!isRoot(key) && !safe.has(key)) {
      const at = onPath.get(key);
      if (at !== undefined) return path.slice(at);
      onPath.set(key, path.length);
      path.push(key);
      key = parentOf(key);
    }
    for (const g of path) safe.add(g);
  }
  return null;
}

/**
 * Orders the children of one folder: `primary` first, then each sequence in
 * `others` inserts its missing members after their nearest already-placed
 * preceding sibling in that sequence (or first). Members of `set` no
 * sequence holds go last, by gid.
 * @param {string[]} primary
 * @param {string[][]} others
 * @param {Set<string>} set
 * @returns {string[]}
 */
function placeAll(primary, others, set) {
  const order = [...primary];
  const placed = new Set(order);
  for (const seq of others) {
    for (let i = 0; i < seq.length; i++) {
      const g = seq[i];
      if (placed.has(g)) continue;
      let at = 0;
      for (let j = i - 1; j >= 0; j--) {
        if (placed.has(seq[j])) {
          at = order.indexOf(seq[j]) + 1;
          break;
        }
      }
      order.splice(at, 0, g);
      placed.add(g);
    }
  }
  if (placed.size < set.size) order.push(...[...set].filter((g) => !placed.has(g)).sort());
  return order;
}

/**
 * Returns a copy of `tree` without the nodes whose gids are in `gids` (with
 * their subtrees). Used by `project()`.
 * @param {Tree} tree
 * @param {ReadonlySet<string>} gids
 * @returns {Tree}
 */
export function dropNodes(tree, gids) {
  const { nodes, kids } = flatten(tree);
  /** @type {Map<string, string[]>} */
  const out = new Map();
  for (const [key, list] of kids) out.set(key, list.filter((g) => !gids.has(g)));
  return build(out, (g) => /** @type {FlatNode} */ (nodes.get(g)));
}

/**
 * Re-inserts into `merged` every node of `remote` whose gid is in `gids`, at
 * its remote position: under the same parent, after its nearest preceding
 * remote sibling that exists in `merged` (first if none). A node whose
 * remote parent is absent from `merged` is not re-inserted. A re-inserted
 * folder comes back with its remote subtree, minus any gid `merged` already
 * holds, so no gid is ever duplicated.
 * @param {Tree} merged
 * @param {Tree} remote
 * @param {ReadonlySet<string>} gids
 * @returns {Tree}
 */
export function reinsertNodes(merged, remote, gids) {
  const M = flatten(merged);
  const R = flatten(remote);
  /** @type {Map<string, FlatNode>} */
  const fields = new Map(M.nodes);
  /** @type {Map<string, string[]>} */
  const kids = new Map([...M.kids].map(([key, list]) => [key, [...list]]));
  /**
   * @param {string} g
   */
  const copySubtree = (g) => {
    const node = /** @type {FlatNode} */ (R.nodes.get(g));
    fields.set(g, node);
    if (node.t !== 'f') return;
    const children = (R.kids.get(g) ?? []).filter((c) => !fields.has(c));
    kids.set(g, children);
    for (const c of children) copySubtree(c);
  };
  // Document order: a parent is handled before its children.
  for (const [g, node] of R.nodes) {
    if (!gids.has(g) || fields.has(g)) continue;
    const parentKids = isRoot(node.parent) || fields.has(node.parent) ? kids.get(node.parent) : undefined;
    if (!parentKids) continue;
    const siblings = /** @type {string[]} */ (R.kids.get(node.parent));
    let at = 0;
    for (let j = siblings.indexOf(g) - 1; j >= 0; j--) {
      const k = parentKids.indexOf(siblings[j]);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    parentKids.splice(at, 0, g);
    copySubtree(g);
  }
  return build(kids, (g) => /** @type {FlatNode} */ (fields.get(g)));
}

/**
 * Returns a copy of `tree` keeping only nodes whose gid is in `gids`; a kept
 * node whose parent is dropped moves to its nearest kept ancestor, at the
 * dropped node's position. Used for the first-sync base (the matched nodes,
 * with the local values).
 * @param {Tree} tree
 * @param {ReadonlySet<string>} gids
 * @returns {Tree}
 */
export function restrictTree(tree, gids) {
  const { nodes, kids } = flatten(tree);
  /**
   * @param {string} key
   * @param {string[]} out
   * @returns {string[]}
   */
  const kept = (key, out = []) => {
    for (const g of kids.get(key) ?? []) {
      if (gids.has(g)) out.push(g);
      else kept(g, out);
    }
    return out;
  };
  /** @type {Map<string, string[]>} */
  const out = new Map();
  for (const key of [...ROOT_KEYS, ...nodes.keys()]) {
    if (isRoot(key) || gids.has(key)) out.set(key, kept(key));
  }
  return build(out, (g) => /** @type {FlatNode} */ (nodes.get(g)));
}
