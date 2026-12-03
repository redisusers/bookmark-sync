/**
 * Applies `project(M)` to the browser: ordered operations (creates in
 * batches with persisted intents, moves, updates, reorders, removals
 * bottom-up), the freshness check against the working copy `W`, and
 * permanent versus transient failures.
 * @module ext/apply
 */

import { ROOT_KEYS } from '../core/codec.js';

/** @import { Tree, TreeNode, RootKey } from '../core/codec.js' */
/** @import { BookmarksApi, BrowserNode, PinnedRoots, BrowserKind } from './roots.js' */
/** @import { IdMap } from './local-tree.js' */

/** Creates per batch (one persisted intent per batch). */
export const CREATE_BATCH = 100;

/**
 * @typedef {{op: 'create', gid: string, parentGid: string, index: number, t: 'b' | 'f' | 's', n: string, u?: string}} CreateOp
 * @typedef {{op: 'move', gid: string, parentGid: string, index: number}} MoveOp
 * @typedef {{op: 'update', gid: string, n?: string, u?: string}} UpdateOp
 * @typedef {{op: 'reorder', parentGid: string, order: string[]}} ReorderOp
 * @typedef {{op: 'remove', gid: string, known: string[]}} RemoveOp `known`: the descendants `W` knows, for the child-set freshness check.
 * @typedef {CreateOp | MoveOp | UpdateOp | ReorderOp | RemoveOp} ApplyOp
 */

/**
 * Operations in execution order. `creates` are folders top-down then
 * bookmarks; `removals` bottom-up.
 * @typedef {object} ApplyPlan
 * @property {CreateOp[]} creates
 * @property {MoveOp[]} moves
 * @property {UpdateOp[]} updates
 * @property {ReorderOp[]} reorders
 * @property {RemoveOp[]} removals
 */

/**
 * A pending create batch, persisted before the batch and cleared after it.
 * @typedef {{gid: string, parentLocalId: string, title: string, url?: string}[]} ApplyIntent
 */

/**
 * Persistence callbacks; each is durable when it resolves.
 * @typedef {object} ApplyPersistence
 * @property {(intent: ApplyIntent | null) => Promise<void>} setIntent
 * @property {(entries: [gid: string, localId: string][]) => Promise<void>} addIdMapEntries
 * @property {(gids: string[]) => Promise<void>} addUnrepresentable
 */

/**
 * @typedef {object} ApplyContext
 * @property {BookmarksApi} api
 * @property {BrowserKind} kind
 * @property {PinnedRoots} pinned
 * @property {IdMap} idMap
 * @property {Tree} working `L`, the tree the plan was diffed from; becomes `W` as operations run.
 * @property {ApplyPersistence} persist
 */

/**
 * @typedef {object} ApplyOutcome
 * @property {'complete' | 'aborted'} status `aborted` on a transient failure; `base` must not advance.
 * @property {number} skipped Operations the freshness check skipped.
 * @property {string[]} unrepresentable Gids whose create failed permanently.
 * @property {unknown} [error] The transient failure.
 */

/**
 * A node of the mutable working copy. Roots are entries keyed by their root key.
 * @typedef {object} WorkNode
 * @property {'b' | 'f' | 's'} t
 * @property {string} n
 * @property {string} [u]
 * @property {string | null} parent Parent gid or root key; null for a root.
 * @property {string[]} [children] Child gids, for folders and roots.
 * @property {number} depth 0 for a root.
 */

/** @type {ReadonlySet<string>} */
const ROOT_SET = new Set(ROOT_KEYS);

/**
 * Errors the browser throws for a missing bookmark (Chrome: "Can't find
 * bookmark for id."; Firefox: "Bookmark not found"). Taken from the fake;
 * the real wording is unverified, so this is the one place to adjust it.
 */
const NOT_FOUND_RE = /can't find bookmark|bookmark not found|not found/i;

/**
 * Permanent URL rejections from `create` or `update` (Chrome: "Invalid URL.";
 * Firefox: "Invalid bookmark URL: …"). Taken from the fake; unverified.
 */
const PERMANENT_URL_RE = /\binvalid\b[^\n]*\burl\b/i;

/**
 * Error message of any thrown value.
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Builds the mutable working model of a tree.
 * @param {Tree} tree
 * @returns {Map<string, WorkNode>}
 */
function buildModel(tree) {
  /** @type {Map<string, WorkNode>} */
  const model = new Map();
  /**
   * @param {TreeNode[]} nodes
   * @param {string} parent
   * @param {number} depth
   */
  const walk = (nodes, parent, depth) => {
    for (const node of nodes) {
      /** @type {WorkNode} */
      const entry = { t: node.t, n: node.n, parent, depth };
      if (node.t === 'b') entry.u = node.u;
      if (node.t === 'f') entry.children = node.c.map((c) => c.g);
      model.set(node.g, entry);
      if (node.t === 'f') walk(node.c, node.g, depth + 1);
    }
  };
  for (const root of ROOT_KEYS) {
    const nodes = tree.roots[root];
    model.set(root, { t: 'f', n: '', parent: null, children: nodes.map((c) => c.g), depth: 0 });
    walk(nodes, root, 1);
  }
  return model;
}

/**
 * Child gids of a folder or root in a model; empty when absent.
 * @param {Map<string, WorkNode>} model
 * @param {string} gid
 * @returns {string[]}
 */
function childrenOf(model, gid) {
  return model.get(gid)?.children ?? [];
}

/**
 * True when `gid` is `ancestor` or lies inside its subtree in the model.
 * @param {Map<string, WorkNode>} model
 * @param {string} gid
 * @param {string} ancestor
 * @returns {boolean}
 */
function isWithin(model, gid, ancestor) {
  for (let g = /** @type {string | null} */ (gid); g !== null; g = model.get(g)?.parent ?? null) {
    if (g === ancestor) return true;
  }
  return false;
}

/**
 * Gids of a node's descendants in the model.
 * @param {Map<string, WorkNode>} model
 * @param {string} gid
 * @returns {string[]}
 */
function descendants(model, gid) {
  const out = [];
  const stack = [...(model.get(gid)?.children ?? [])];
  while (stack.length) {
    const g = /** @type {string} */ (stack.pop());
    out.push(g);
    stack.push(...(model.get(g)?.children ?? []));
  }
  return out;
}

/**
 * Diffs the live working copy against the target.
 * @param {Tree} live `L` (projected).
 * @param {Tree} target `project(M)`.
 * @returns {ApplyPlan}
 */
export function planApply(live, target) {
  const from = buildModel(live);
  const to = buildModel(target);
  /** @type {ApplyPlan} */
  const plan = { creates: [], moves: [], updates: [], reorders: [], removals: [] };

  /** @type {CreateOp[]} */
  const folderCreates = [];
  /** @type {CreateOp[]} */
  const otherCreates = [];
  for (const [gid, node] of to) {
    if (ROOT_SET.has(gid)) continue;
    const parent = /** @type {string} */ (node.parent);
    const index = childrenOf(to, parent).indexOf(gid);
    const was = from.get(gid);
    if (!was) {
      /** @type {CreateOp} */
      const op = { op: 'create', gid, parentGid: parent, index, t: node.t, n: node.n };
      if (node.u !== undefined) op.u = node.u;
      (node.t === 'f' ? folderCreates : otherCreates).push(op);
      continue;
    }
    if (was.parent !== parent) plan.moves.push({ op: 'move', gid, parentGid: parent, index });
    /** @type {UpdateOp} */
    const update = { op: 'update', gid };
    if (node.t !== 's' && was.n !== node.n) update.n = node.n;
    if (node.t === 'b' && was.u !== node.u) update.u = node.u;
    if (update.n !== undefined || update.u !== undefined) plan.updates.push(update);
  }
  // Folders top-down (stable by depth, so siblings keep their order), then the rest.
  folderCreates.sort((a, b) => /** @type {WorkNode} */ (to.get(a.gid)).depth - /** @type {WorkNode} */ (to.get(b.gid)).depth);
  plan.creates = [...folderCreates, ...otherCreates];

  for (const [gid, node] of to) {
    if (!node.children) continue;
    const order = node.children;
    const was = from.get(gid)?.children;
    // A folder with fewer than two children in the target has no order to fix.
    if (order.length > 1 && (!was || was.join('\n') !== order.join('\n'))) plan.reorders.push({ op: 'reorder', parentGid: gid, order: [...order] });
  }

  /** @type {RemoveOp[]} */
  const removals = [];
  for (const [gid, node] of from) {
    if (ROOT_SET.has(gid) || to.has(gid)) continue;
    if (node.parent !== null && !ROOT_SET.has(node.parent) && !to.has(node.parent)) continue; // not a removal root
    // Descendants the target keeps are moved out first; they never count as known here.
    removals.push({ op: 'remove', gid, known: descendants(from, gid).filter((g) => !to.has(g)) });
  }
  removals.sort((a, b) => /** @type {WorkNode} */ (from.get(b.gid)).depth - /** @type {WorkNode} */ (from.get(a.gid)).depth);
  plan.removals = removals;
  return plan;
}

/**
 * Thrown internally to abort the apply on a transient failure.
 */
class Abort extends Error {
  /**
   * @param {unknown} cause
   */
  constructor(cause) {
    super(messageOf(cause));
    this.cause = cause;
  }
}

/**
 * Runs a plan with intents, freshness checks and failure handling.
 * @param {ApplyPlan} plan
 * @param {ApplyContext} ctx
 * @returns {Promise<ApplyOutcome>}
 */
export async function runApply(plan, ctx) {
  const { api, kind, pinned, idMap, persist } = ctx;
  const model = buildModel(ctx.working);
  /** @type {string[]} */
  const unrepresentable = [];
  let skipped = 0;

  /**
   * Local id of a gid or root key; null when unknown.
   * @param {string} gid
   * @returns {string | null}
   */
  const localOf = (gid) => (ROOT_SET.has(gid) ? pinned[/** @type {RootKey} */ (gid)] : idMap.byGid.get(gid) ?? null);

  /**
   * Runs a browser call; a not-found error resolves to null, any other error aborts.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T | null>}
   */
  const orGone = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      if (NOT_FOUND_RE.test(messageOf(error))) return null;
      throw new Abort(error);
    }
  };

  /**
   * Runs a mutating browser call; any error aborts.
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  const must = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      throw new Abort(error);
    }
  };

  /**
   * Removes a gid and its subtree from the model.
   * @param {string} gid
   */
  const dropFromModel = (gid) => {
    const node = model.get(gid);
    if (!node) return;
    for (const g of descendants(model, gid)) model.delete(g);
    model.delete(gid);
    const siblings = node.parent === null ? null : model.get(node.parent)?.children;
    if (siblings) siblings.splice(siblings.indexOf(gid), 1);
  };

  /**
   * Inserts a gid under a parent in the model at a clamped index.
   * @param {string} gid
   * @param {string} parent
   * @param {number} index
   * @returns {number} The clamped index.
   */
  const placeInModel = (gid, parent, index) => {
    const siblings = childrenOf(model, parent);
    const at = Math.min(index, siblings.length);
    siblings.splice(at, 0, gid);
    return at;
  };

  try {
    await runCreates();
    await runMoves();
    await runUpdates();
    await runReorders();
    await runRemovals();
  } catch (error) {
    if (!(error instanceof Abort)) throw error;
    return { status: 'aborted', skipped, unrepresentable, error: error.cause };
  }
  return { status: 'complete', skipped, unrepresentable };

  /**
   * Creates in batches. A batch ends before a create whose parent is created
   * in the same batch, so every intent entry has a known `parentLocalId`.
   */
  async function runCreates() {
    let i = 0;
    while (i < plan.creates.length) {
      /** @type {{op: CreateOp, parentLocalId: string}[]} */
      const batch = [];
      /** @type {Set<string>} */
      const inBatch = new Set();
      /** @type {string[]} */
      const failed = [];
      while (i < plan.creates.length && batch.length < CREATE_BATCH) {
        const op = plan.creates[i];
        if (inBatch.has(op.parentGid)) break;
        i++;
        const parentLocalId = localOf(op.parentGid);
        if (parentLocalId === null || (op.t === 's' && kind === 'chrome') || !model.has(op.parentGid)) {
          failed.push(op.gid); // no place for it on this device
          continue;
        }
        batch.push({ op, parentLocalId });
        inBatch.add(op.gid);
      }
      if (batch.length) {
        await persist.setIntent(batch.map(({ op, parentLocalId }) => ({
          gid: op.gid, parentLocalId, title: op.n, ...(op.u !== undefined ? { url: op.u } : {}),
        })));
      }
      /** @type {[string, string][]} */
      const entries = [];
      try {
        for (const { op, parentLocalId } of batch) {
          const index = Math.min(op.index, childrenOf(model, op.parentGid).length);
          /** @type {Parameters<BookmarksApi['create']>[0]} */
          const details = { parentId: parentLocalId, index, title: op.n };
          if (op.t === 'b') details.url = op.u;
          if (op.t === 's') {
            details.type = 'separator';
            delete details.title;
          }
          let created;
          try {
            created = await api.create(details);
          } catch (error) {
            if (op.t === 'b' && isPermanentCreateError(error, kind)) {
              failed.push(op.gid);
              continue;
            }
            throw new Abort(error);
          }
          idMap.byGid.set(op.gid, created.id);
          idMap.byLocal.set(created.id, op.gid);
          entries.push([op.gid, created.id]);
          /** @type {WorkNode} */
          const node = { t: op.t, n: op.n, parent: op.parentGid, depth: 0 };
          if (op.u !== undefined) node.u = op.u;
          if (op.t === 'f') node.children = [];
          model.set(op.gid, node);
          placeInModel(op.gid, op.parentGid, index);
        }
      } finally {
        // Keep what was created even when aborting; the intent stays for matching.
        if (entries.length) await persist.addIdMapEntries(entries);
        if (failed.length) {
          unrepresentable.push(...failed);
          await persist.addUnrepresentable(failed);
        }
      }
      if (batch.length) await persist.setIntent(null);
    }
  }

  /**
   * Moves to a new parent, ordered so that no node is moved into its own
   * subtree in the working copy.
   */
  async function runMoves() {
    let pending = [...plan.moves];
    while (pending.length) {
      const ready = pending.filter((op) => !isWithin(model, op.parentGid, op.gid));
      if (!ready.length) throw new Abort(new Error('move plan forms a cycle'));
      pending = pending.filter((op) => !ready.includes(op));
      for (const op of ready) {
        const node = model.get(op.gid);
        const localId = localOf(op.gid);
        const parentLocalId = localOf(op.parentGid);
        if (!node || localId === null || parentLocalId === null || !model.has(op.parentGid)) {
          skipped++;
          continue;
        }
        const [live] = (await orGone(() => api.get(localId))) ?? [];
        if (!live || live.parentId !== localOf(/** @type {string} */ (node.parent))) {
          skipped++;
          continue;
        }
        const index = Math.min(op.index, childrenOf(model, op.parentGid).length);
        await must(() => api.move(localId, { parentId: parentLocalId, index }));
        const siblings = childrenOf(model, /** @type {string} */ (node.parent));
        siblings.splice(siblings.indexOf(op.gid), 1);
        node.parent = op.parentGid;
        placeInModel(op.gid, op.parentGid, index);
      }
    }
  }

  /** Title and URL updates, each checked against the fields it changes. */
  async function runUpdates() {
    for (const op of plan.updates) {
      const node = model.get(op.gid);
      const localId = localOf(op.gid);
      if (!node || localId === null) {
        skipped++;
        continue;
      }
      const [live] = (await orGone(() => api.get(localId))) ?? [];
      if (!live || (op.n !== undefined && live.title !== node.n) || (op.u !== undefined && live.url !== node.u)) {
        skipped++;
        continue;
      }
      /** @type {{title?: string, url?: string}} */
      const changes = {};
      if (op.n !== undefined) changes.title = op.n;
      if (op.u !== undefined) changes.url = op.u;
      try {
        await api.update(localId, changes);
      } catch (error) {
        if (op.u !== undefined && isPermanentCreateError(error, kind)) {
          unrepresentable.push(op.gid);
          await persist.addUnrepresentable([op.gid]);
          continue;
        }
        throw new Abort(error);
      }
      if (op.n !== undefined) node.n = op.n;
      if (op.u !== undefined) node.u = op.u;
    }
  }

  /**
   * Gid of a live child as `W` sees it: the Chrome menu placeholder and nodes
   * outside the working copy are excluded as `null`; an unmapped child is `undefined`.
   * @param {BrowserNode} child
   * @returns {string | null | undefined}
   */
  function childGid(child) {
    if (child.id === pinned.menu && kind === 'chrome') return null;
    const gid = idMap.byLocal.get(child.id);
    // A root key, or a mapped node the working copy lacks entirely (projected away as
    // unrepresentable), is not part of the synced child set.
    return gid !== undefined && (ROOT_SET.has(gid) || !model.has(gid)) ? null : gid;
  }

  /**
   * True when the live children (by gid) are exactly the model's children, as sets.
   * @param {(string | null | undefined)[]} liveGids
   * @param {string[]} known
   * @returns {boolean}
   */
  function sameChildSet(liveGids, known) {
    const live = liveGids.filter((g) => g !== null);
    if (live.length !== known.length) return false;
    const set = new Set(known);
    return live.every((g) => g !== undefined && set.has(g));
  }

  /**
   * Per-folder reorders: `move(child, {parentId, index: i})` only where the
   * child at `i` differs, so every move goes from a higher index to a lower one.
   * Children outside the target order (the placeholder, pending removals) keep their slots.
   */
  async function runReorders() {
    for (const op of plan.reorders) {
      const parent = model.get(op.parentGid);
      const parentLocalId = localOf(op.parentGid);
      if (!parent?.children || parentLocalId === null) {
        skipped++;
        continue;
      }
      const children = await orGone(() => api.getChildren(parentLocalId));
      if (!children) {
        skipped++;
        continue;
      }
      const gids = children.map(childGid);
      if (!sameChildSet(gids, parent.children)) {
        skipped++;
        continue;
      }
      const wanted = new Set(op.order);
      const sequence = op.order.filter((g) => parent.children.includes(g));
      const current = children.map((c) => c.id);
      let next = 0;
      const desired = current.map((id, i) => {
        const g = gids[i];
        return g && wanted.has(g) ? /** @type {string} */ (localOf(sequence[next++])) : id;
      });
      for (let i = 0; i < desired.length; i++) {
        if (current[i] === desired[i]) continue;
        const id = desired[i];
        await must(() => api.move(id, { parentId: parentLocalId, index: i }));
        current.splice(current.indexOf(id), 1);
        current.splice(i, 0, id);
      }
      parent.children = current
        .map((id) => idMap.byLocal.get(id))
        .filter((g) => g !== undefined && model.get(g)?.parent === op.parentGid);
    }
  }

  /**
   * Removals, bottom-up. A subtree holding a child `W` does not know keeps
   * that child and its ancestors; only the known descendants go.
   */
  async function runRemovals() {
    for (const op of plan.removals) {
      const localId = localOf(op.gid);
      if (localId === null || !model.has(op.gid)) continue;
      const [sub] = (await orGone(() => api.getSubTree(localId))) ?? [];
      if (!sub) continue; // already gone
      const known = new Set([op.gid, ...op.known]);
      /**
       * @param {BrowserNode} node
       * @returns {boolean}
       */
      const hasUnknown = (node) => {
        const gid = idMap.byLocal.get(node.id);
        return gid === undefined || !known.has(gid) || (node.children ?? []).some(hasUnknown);
      };
      /**
       * @param {BrowserNode} node
       * @returns {Promise<void>}
       */
      const removeKnown = async (node) => {
        const gid = idMap.byLocal.get(node.id);
        if (!hasUnknown(node)) {
          const done = await orGone(() => (node.children ? api.removeTree(node.id) : api.remove(node.id)).then(() => true));
          if (done !== null && gid !== undefined) dropFromModel(gid);
          return;
        }
        if (gid !== undefined && known.has(gid)) skipped++; // kept for an unknown child
        for (const child of node.children ?? []) await removeKnown(child);
      };
      await removeKnown(sub);
    }
  }
}

/**
 * True when a `create` error is permanent (invalid or privileged URL) rather than transient.
 * @param {unknown} error
 * @param {BrowserKind} kind
 * @returns {boolean}
 */
export function isPermanentCreateError(error, kind) {
  void kind; // Both browsers word it as an invalid URL; kept for per-browser rules.
  return PERMANENT_URL_RE.test(messageOf(error));
}
