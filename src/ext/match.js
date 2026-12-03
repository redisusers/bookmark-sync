/**
 * Content matching of unmapped local nodes to existing gids, top-down under
 * an already-matched parent. Keys in order: bookmark by URL and title,
 * bookmark by URL, folder by title. Duplicates pair greedily in sibling
 * order. Anything unmatched gets a fresh gid. Separators have no match key,
 * so they always get a fresh gid.
 * @module ext/match
 */

import { ROOT_KEYS, newGid } from '../core/codec.js';

/** @import { Tree, TreeNode } from '../core/codec.js' */
/** @import { LocalTree, LocalNode, IdMap } from './local-tree.js' */
/** @import { ApplyIntent } from './apply.js' */

/**
 * A node an unmapped local node may adopt.
 * @typedef {object} Candidate
 * @property {string} gid
 * @property {'b' | 'f' | 's'} t
 * @property {string} n
 * @property {string} [u]
 * @property {string} parentGid Gid or root key.
 * @property {number} index Sibling order within its pool.
 * @property {'remote' | 'base' | 'intent'} pool (a) remote without live mapping, (b) base with vanished local id, (c) applyIntent.
 */

/**
 * Candidates grouped by parent gid.
 * @typedef {Map<string, Candidate[]>} CandidatePools
 */

/**
 * @typedef {object} PoolSources
 * @property {Tree | null} remote `R`.
 * @property {Tree | null} base `base`.
 * @property {IdMap} idMap
 * @property {ReadonlySet<string>} liveLocalIds Local ids present in the browser now.
 * @property {ApplyIntent | null} intent Pending create intent.
 */

/**
 * Calls `fn` for every node of `tree` with its parent gid (or root key) and index.
 * @param {Tree} tree
 * @param {(node: TreeNode, parentGid: string, index: number) => void} fn
 */
function walkTree(tree, fn) {
  /**
   * @param {TreeNode[]} nodes
   * @param {string} parentGid
   */
  const walk = (nodes, parentGid) => {
    nodes.forEach((node, index) => {
      fn(node, parentGid, index);
      if (node.t === 'f') walk(node.c, node.g);
    });
  };
  for (const key of ROOT_KEYS) walk(tree.roots[key], key);
}

/**
 * @param {CandidatePools} pools
 * @param {Candidate} candidate
 */
function addCandidate(pools, candidate) {
  const list = pools.get(candidate.parentGid);
  if (list) list.push(candidate);
  else pools.set(candidate.parentGid, [candidate]);
}

/**
 * @param {TreeNode} node
 * @param {string} parentGid
 * @param {number} index
 * @param {Candidate['pool']} pool
 * @returns {Candidate}
 */
function toCandidate(node, parentGid, index, pool) {
  return { gid: node.g, t: node.t, n: node.n, ...(node.t === 'b' ? { u: node.u } : {}), parentGid, index, pool };
}

/**
 * Builds pools (a), (b) and (c), each list in pool order then sibling order.
 * A gid may sit in several pools (and under different parents); the matcher
 * still adopts it at most once. Intent entries resolve their parent through
 * `idMap`, falling back to the gid's parent in `R` or `base` (a root's local
 * id is not in `idMap`); entries that resolve nowhere are skipped. An
 * intent entry takes its type from `R` or `base` when the gid is there
 * (`ApplyIntent` has no type, so a separator would look like a folder).
 * @param {PoolSources} sources
 * @returns {CandidatePools}
 */
export function buildPools(sources) {
  const { remote, base, idMap, liveLocalIds, intent } = sources;
  /**
   * @param {string} gid
   * @returns {boolean}
   */
  const liveMapped = (gid) => {
    const localId = idMap.byGid.get(gid);
    return localId !== undefined && liveLocalIds.has(localId);
  };
  /** @type {CandidatePools} */
  const pools = new Map();
  /** @type {Map<string, string>} gid → parent gid, from R then base. */
  const parents = new Map();
  /** @type {Map<string, Candidate['t']>} gid → node type, from R then base. */
  const types = new Map();

  if (remote) {
    walkTree(remote, (node, parentGid, index) => {
      parents.set(node.g, parentGid);
      types.set(node.g, node.t);
      if (!liveMapped(node.g)) addCandidate(pools, toCandidate(node, parentGid, index, 'remote'));
    });
  }
  if (base) {
    walkTree(base, (node, parentGid, index) => {
      if (!parents.has(node.g)) parents.set(node.g, parentGid);
      if (!types.has(node.g)) types.set(node.g, node.t);
      if (idMap.byGid.has(node.g) && !liveMapped(node.g)) addCandidate(pools, toCandidate(node, parentGid, index, 'base'));
    });
  }
  (intent ?? []).forEach((entry, index) => {
    if (liveMapped(entry.gid)) return;
    const mappedParent = idMap.byLocal.get(entry.parentLocalId);
    const parentGid = mappedParent !== undefined && idMap.byGid.get(mappedParent) === entry.parentLocalId
      ? mappedParent
      : parents.get(entry.gid);
    if (parentGid === undefined) return;
    addCandidate(pools, {
      gid: entry.gid, t: types.get(entry.gid) ?? (entry.url === undefined ? 'f' : 'b'), n: entry.title,
      ...(entry.url === undefined ? {} : { u: entry.url }), parentGid, index, pool: 'intent',
    });
  });
  return pools;
}

/**
 * Match keys in priority order. Each returns the key of a node or candidate,
 * or null when that pass does not apply to it.
 * @type {((x: {t: string, n: string, u?: string}) => string | null)[]}
 */
const PASSES = [
  (x) => (x.t === 'b' ? `${x.u}\n${x.n}` : null),
  (x) => (x.t === 'b' ? /** @type {string} */ (x.u) : null),
  (x) => (x.t === 'f' ? x.n : null),
];

/**
 * Matches one sibling group: one pass per key over the whole group, pairing
 * nodes and candidates greedily in order.
 * @param {LocalNode[]} nodes Unassigned siblings, in sibling order.
 * @param {Candidate[]} candidates
 * @param {Set<string>} used Gids already taken anywhere.
 * @param {Map<string, string>} result localId → gid, filled in place.
 */
function matchGroup(nodes, candidates, used, result) {
  let open = nodes;
  for (const keyOf of PASSES) {
    if (!open.length) return;
    /** @type {Map<string, Candidate[]>} */
    const byKey = new Map();
    for (const candidate of candidates) {
      const key = keyOf(candidate);
      if (key === null) continue;
      const list = byKey.get(key);
      if (list) list.push(candidate);
      else byKey.set(key, [candidate]);
    }
    open = open.filter((node) => {
      const key = keyOf(node);
      const queue = key === null ? undefined : byKey.get(key);
      while (queue?.length) {
        const candidate = /** @type {Candidate} */ (queue.shift());
        if (used.has(candidate.gid)) continue;
        used.add(candidate.gid);
        result.set(node.localId, candidate.gid);
        return false;
      }
      return true;
    });
  }
}

/**
 * Walks `local` top-down. A node counts as assigned when it has a gid in
 * `result` or (when `keepMapped`) a mapped gid; the rest are matched against
 * the candidates under their parent's gid, then given fresh gids.
 * @param {LocalTree} local
 * @param {CandidatePools} pools
 * @param {Set<string>} used
 * @param {Map<string, string>} result
 * @param {boolean} keepMapped
 */
function matchTree(local, pools, used, result, keepMapped) {
  /**
   * @param {LocalNode} node
   * @returns {string | undefined}
   */
  const gidOf = (node) => result.get(node.localId) ?? (keepMapped && node.gid !== null ? node.gid : undefined);
  /**
   * @param {LocalNode[]} children
   * @param {string} parentGid
   */
  const visit = (children, parentGid) => {
    const open = children.filter((node) => gidOf(node) === undefined);
    if (open.length) {
      matchGroup(open, pools.get(parentGid) ?? [], used, result);
      for (const node of open) {
        if (!result.has(node.localId)) result.set(node.localId, newGid());
      }
    }
    for (const node of children) {
      if (node.c) visit(node.c, /** @type {string} */ (gidOf(node)));
    }
  };
  for (const key of ROOT_KEYS) visit(local.roots[key], key);
}

/**
 * Gids of the mapped nodes in `local`.
 * @param {LocalTree} local
 * @returns {Set<string>}
 */
function mappedGids(local) {
  /** @type {Set<string>} */
  const out = new Set();
  /**
   * @param {LocalNode[]} nodes
   */
  const walk = (nodes) => {
    for (const node of nodes) {
      if (node.gid !== null) out.add(node.gid);
      if (node.c) walk(node.c);
    }
  };
  for (const key of ROOT_KEYS) walk(local.roots[key]);
  return out;
}

/**
 * Assigns a gid to every unmapped node: a matched candidate's gid, else
 * `core/codec.newGid()`. Each candidate is used at most once, and never a gid
 * a mapped local node already holds.
 * @param {LocalTree} local
 * @param {CandidatePools} pools
 * @returns {Map<string, string>} localId → gid.
 */
export function matchUnmapped(local, pools) {
  /** @type {Map<string, string>} */
  const result = new Map();
  matchTree(local, pools, mappedGids(local), result, true);
  return result;
}

/**
 * First sync: matches every local node (mapped or not) against the whole of
 * `remote`, so matched nodes adopt `R`'s gids. A local node already mapped to
 * a gid present in `R` keeps it first (identity before content), so a resumed
 * first sync with duplicate siblings never swaps gids. Every local node gets
 * an entry; unmatched ones get fresh gids.
 * @param {LocalTree} local
 * @param {Tree} remote
 * @returns {Map<string, string>} localId → gid.
 */
export function matchFirstSync(local, remote) {
  /** @type {CandidatePools} */
  const pools = new Map();
  /** @type {Set<string>} */
  const remoteGids = new Set();
  walkTree(remote, (node, parentGid, index) => {
    remoteGids.add(node.g);
    addCandidate(pools, toCandidate(node, parentGid, index, 'remote'));
  });
  /** @type {Map<string, string>} */
  const result = new Map();
  /** @type {Set<string>} */
  const used = new Set();
  /**
   * @param {LocalNode[]} nodes
   */
  const identity = (nodes) => {
    for (const node of nodes) {
      if (node.gid !== null && remoteGids.has(node.gid) && !used.has(node.gid)) {
        used.add(node.gid);
        result.set(node.localId, node.gid);
      }
      if (node.c) identity(node.c);
    }
  };
  for (const key of ROOT_KEYS) identity(local.roots[key]);
  matchTree(local, pools, used, result, false);
  return result;
}
