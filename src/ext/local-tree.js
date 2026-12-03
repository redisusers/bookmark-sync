/**
 * Reads the browser tree into canonical form through `idMap`, and collects
 * the nodes that have no gid yet.
 * @module ext/local-tree
 */

import { ROOT_KEYS, SCHEMA } from '../core/codec.js';
import { rootLocalId } from './roots.js';

/** @import { Tree, TreeNode, RootKey } from '../core/codec.js' */
/** @import { BookmarksApi, BrowserNode, PinnedRoots } from './roots.js' */

/**
 * Gid ↔ local id map, persisted in `storage.local`.
 * @typedef {object} IdMap
 * @property {Map<string, string>} byGid gid → localId.
 * @property {Map<string, string>} byLocal localId → gid.
 */

/**
 * A local node before canonicalization. `gid` is null when unmapped.
 * Managed nodes are already excluded; the Chrome menu placeholder appears as
 * the `menu` root, not as a node.
 * @typedef {object} LocalNode
 * @property {string} localId
 * @property {string | null} gid
 * @property {'b' | 'f' | 's'} t
 * @property {string} n
 * @property {string} [u]
 * @property {LocalNode[]} [c] Present for folders.
 */

/**
 * @typedef {object} LocalTree
 * @property {Record<RootKey, LocalNode[]>} roots
 * @property {Record<RootKey, string | null>} rootIds Local id each root's
 *   children were read from; null when the root does not exist locally (Chrome
 *   menu placeholder not created yet or deleted, no mobile root).
 */

/**
 * An unmapped node with its position, in top-down order.
 * @typedef {object} UnmappedNode
 * @property {LocalNode} node
 * @property {string | null} parentGid Gid of the parent, or a root key; null when the parent is itself unmapped.
 * @property {string | null} parentLocalId
 * @property {number} index Index among the parent's synced children.
 */

/**
 * Builds an empty id map.
 * @returns {IdMap}
 */
export function emptyIdMap() {
  return { byGid: new Map(), byLocal: new Map() };
}

/**
 * Reads the pinned roots via `getSubTree` and maps local ids to gids.
 * Skips managed nodes at any depth and the Chrome menu placeholder wherever it
 * sits (its children are read as the `menu` root; a deleted placeholder reads
 * as an empty menu). The placeholder is `pinned.menu`, else the local id
 * `idMap` records for gid `menu`; any node mapped to a root key is skipped.
 * A local id whose mapping is not consistent in both directions, or whose gid
 * was already seen in this read, reads as unmapped.
 * @param {BookmarksApi} api
 * @param {PinnedRoots} pinned
 * @param {IdMap} idMap
 * @returns {Promise<LocalTree>}
 */
export async function readLocalTree(api, pinned, idMap) {
  const placeholder = pinned.kind === 'chrome' ? pinned.menu ?? idMap.byGid.get('menu') ?? null : null;
  const effective = pinned.kind === 'chrome' ? { ...pinned, menu: placeholder } : pinned;
  const rootKeys = new Set(/** @type {readonly string[]} */ (ROOT_KEYS));
  /** @type {Set<string>} */
  const seen = new Set();

  /**
   * @param {BrowserNode} node
   * @returns {LocalNode | null}
   */
  const convert = (node) => {
    if (node.unmodifiable === 'managed' || node.id === placeholder) return null;
    let gid = idMap.byLocal.get(node.id) ?? null;
    if (gid !== null && rootKeys.has(gid)) return null;
    if (gid !== null && (idMap.byGid.get(gid) !== node.id || seen.has(gid))) gid = null;
    if (gid !== null) seen.add(gid);
    if (node.type === 'separator') return { localId: node.id, gid, t: 's', n: '' };
    if (node.url !== undefined && node.type !== 'folder') return { localId: node.id, gid, t: 'b', n: node.title, u: node.url };
    return { localId: node.id, gid, t: 'f', n: node.title, c: convertAll(node.children ?? []) };
  };
  /**
   * @param {BrowserNode[]} nodes
   * @returns {LocalNode[]}
   */
  const convertAll = (nodes) => nodes.map(convert).filter((n) => n !== null);

  /** @type {Record<RootKey, LocalNode[]>} */
  const roots = { toolbar: [], menu: [], other: [], mobile: [] };
  /** @type {Record<RootKey, string | null>} */
  const rootIds = { toolbar: null, menu: null, other: null, mobile: null };
  for (const key of ROOT_KEYS) {
    const id = rootLocalId(effective, key);
    if (id === null) continue;
    /** @type {BrowserNode} */
    let root;
    try {
      [root] = await api.getSubTree(id);
    } catch (error) {
      if (key === 'menu' && placeholder !== null) continue;
      throw error;
    }
    if (key === 'menu' && placeholder !== null && root.url !== undefined) continue;
    rootIds[key] = id;
    roots[key] = convertAll(root.children ?? []);
  }
  return { roots, rootIds };
}

/**
 * Unmapped nodes, parents before children.
 * @param {LocalTree} local
 * @returns {UnmappedNode[]}
 */
export function collectUnmapped(local) {
  /** @type {UnmappedNode[]} */
  const out = [];
  /**
   * @param {LocalNode[]} children
   * @param {string | null} parentGid
   * @param {string | null} parentLocalId
   */
  const walk = (children, parentGid, parentLocalId) => {
    children.forEach((node, index) => {
      if (node.gid === null) out.push({ node, parentGid, parentLocalId, index });
      if (node.c) walk(node.c, node.gid, node.localId);
    });
  };
  for (const key of ROOT_KEYS) walk(local.roots[key], key, local.rootIds?.[key] ?? null);
  return out;
}

/**
 * Applies gid assignments (localId → gid) to the local tree and the id map.
 * Stale entries are cleared in both directions: the old gid of a remapped
 * local id, and the old local id (vanished or not) that held the gid.
 * @param {LocalTree} local
 * @param {IdMap} idMap
 * @param {Map<string, string>} assignments
 * @returns {void}
 */
export function assignGids(local, idMap, assignments) {
  for (const [localId, gid] of assignments) {
    const oldGid = idMap.byLocal.get(localId);
    if (oldGid !== undefined && oldGid !== gid && idMap.byGid.get(oldGid) === localId) idMap.byGid.delete(oldGid);
    const oldLocal = idMap.byGid.get(gid);
    if (oldLocal !== undefined && oldLocal !== localId && idMap.byLocal.get(oldLocal) === gid) idMap.byLocal.delete(oldLocal);
    idMap.byGid.set(gid, localId);
    idMap.byLocal.set(localId, gid);
  }
  /**
   * @param {LocalNode[]} nodes
   */
  const walk = (nodes) => {
    for (const node of nodes) {
      const gid = assignments.get(node.localId);
      if (gid !== undefined) node.gid = gid;
      if (node.c) walk(node.c);
    }
  };
  for (const key of ROOT_KEYS) walk(local.roots[key]);
}

/**
 * Canonical tree from a fully mapped local tree; throws if a node lacks a gid.
 * @param {LocalTree} local
 * @returns {Tree}
 */
export function toCanonical(local) {
  /**
   * @param {LocalNode} node
   * @returns {TreeNode}
   */
  const convert = (node) => {
    if (node.gid === null) throw new Error(`local node ${node.localId} has no gid`);
    if (node.t === 's') return { g: node.gid, t: 's', n: '' };
    if (node.t === 'b') return { g: node.gid, t: 'b', n: node.n, u: /** @type {string} */ (node.u) };
    return { g: node.gid, t: 'f', n: node.n, c: (node.c ?? []).map(convert) };
  };
  return {
    schema: SCHEMA,
    roots: {
      toolbar: local.roots.toolbar.map(convert),
      menu: local.roots.menu.map(convert),
      other: local.roots.other.map(convert),
      mobile: local.roots.mobile.map(convert),
    },
  };
}
