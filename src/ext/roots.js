/**
 * Browser detection, root mapping (Firefox GUIDs, Chrome `folderType` or
 * legacy ids), account/local root-set pick and pinning, the Chrome "Bookmarks
 * Menu" placeholder, the unrepresentable-node policy, and `project()`.
 * @module ext/roots
 */

import { dropNodes } from '../core/merge3.js';

/** @import { Tree, TreeNode, RootKey } from '../core/codec.js' */

/**
 * @typedef {'chrome' | 'firefox'} BrowserKind
 */

/**
 * `bookmarks.BookmarkTreeNode` as both browsers report it. Chrome has no
 * `type`; Firefox has no `folderType` / `syncing`.
 * @typedef {object} BrowserNode
 * @property {string} id
 * @property {string} [parentId]
 * @property {number} [index]
 * @property {string} title
 * @property {string} [url]
 * @property {'bookmark' | 'folder' | 'separator'} [type] Firefox only.
 * @property {'bookmarks-bar' | 'other' | 'mobile' | 'managed'} [folderType] Chrome 134+.
 * @property {boolean} [syncing] Chrome 134+: true for the account set.
 * @property {'managed'} [unmodifiable] Chrome: set on managed nodes.
 * @property {number} [dateAdded]
 * @property {BrowserNode[]} [children]
 */

/**
 * Promise-based subset of `bookmarks` used by the extension (and by the fake).
 * @typedef {object} BookmarksApi
 * @property {() => Promise<BrowserNode[]>} getTree
 * @property {(id: string) => Promise<BrowserNode[]>} getSubTree
 * @property {(idOrIds: string | string[]) => Promise<BrowserNode[]>} get
 * @property {(id: string) => Promise<BrowserNode[]>} getChildren
 * @property {(details: {parentId?: string, index?: number, title?: string, url?: string, type?: 'bookmark' | 'folder' | 'separator'}) => Promise<BrowserNode>} create
 * @property {(id: string, changes: {title?: string, url?: string}) => Promise<BrowserNode>} update
 * @property {(id: string, destination: {parentId?: string, index?: number}) => Promise<BrowserNode>} move
 * @property {(id: string) => Promise<void>} remove
 * @property {(id: string) => Promise<void>} removeTree
 */

/**
 * Local ids of the pinned roots. `menu` is the placeholder folder on Chrome
 * (null until created lazily). `mobile` may be null on Chrome before 134.
 * @typedef {object} PinnedRoots
 * @property {BrowserKind} kind
 * @property {'local' | 'account' | 'only' | 'legacy' | 'firefox'} set Which set was pinned.
 * @property {string} toolbar
 * @property {string | null} menu
 * @property {string} other
 * @property {string | null} mobile
 * @property {boolean} [syncing] Chrome 134+: the pinned set's `syncing` flag
 *   at pin time; a later flip on any pinned root suspends sync.
 */

/** @typedef {'local' | 'account'} RootSetPreference */

/**
 * Pin check result.
 * @typedef {{ok: true} | {ok: false, reason: 'missing' | 'syncing-flipped'}} PinCheck
 */

/** Firefox root GUIDs. `root________` is the tree root; `tags________` is skipped. */
export const FIREFOX_ROOT_IDS = Object.freeze({
  toolbar: 'toolbar_____',
  menu: 'menu________',
  other: 'unfiled_____',
  mobile: 'mobile______',
});

/** Chrome ids used before 134 (no `folderType`). Tree root is `0`. */
export const CHROME_LEGACY_IDS = Object.freeze({ toolbar: '1', other: '2', mobile: '3' });

/** Chrome `folderType` → root key. */
export const CHROME_FOLDER_TYPES = Object.freeze({ 'bookmarks-bar': 'toolbar', other: 'other', mobile: 'mobile' });

/** Title of the Chrome placeholder for the Firefox Menu root. */
export const MENU_PLACEHOLDER_TITLE = 'Bookmarks Menu';

const FIREFOX_TREE_ROOT = 'root________';

/**
 * The extension API namespace: `browser` on Firefox, `chrome` on Chrome.
 * @returns {typeof chrome}
 */
export function getExtensionApi() {
  const g = /** @type {{browser?: typeof chrome, chrome?: typeof chrome}} */ (globalThis);
  const api = g.browser ?? g.chrome;
  if (!api) throw new Error('no extension API in this context');
  return api;
}

/**
 * Detects the browser from the bookmark tree (Firefox root GUIDs vs Chrome id `0`).
 * @param {BrowserNode} treeRoot `(await getTree())[0]`.
 * @returns {BrowserKind}
 */
export function detectBrowser(treeRoot) {
  return treeRoot.id === FIREFOX_TREE_ROOT ? 'firefox' : 'chrome';
}

/**
 * True for a Chrome managed folder or node.
 * @param {BrowserNode} node
 * @returns {boolean}
 */
function isManaged(node) {
  return node.unmodifiable === 'managed' || node.folderType === 'managed';
}

/**
 * Picks the root set: Firefox GUIDs; Chrome 134+ by `folderType`, local set by
 * default or `preference` when both sets exist, else the only set; legacy ids
 * before 134. Never returns a managed folder. `menu` is the Firefox menu root,
 * or null on Chrome (the placeholder comes from {@link ensureMenuPlaceholder}).
 * Throws when a required root (toolbar and other; menu on Firefox) is missing.
 * @param {BrowserNode} treeRoot
 * @param {RootSetPreference | null} preference
 * @returns {PinnedRoots}
 */
export function pickRoots(treeRoot, preference) {
  const top = treeRoot.children ?? [];
  const ids = new Set(top.map((n) => n.id));
  if (detectBrowser(treeRoot) === 'firefox') {
    for (const key of /** @type {const} */ (['toolbar', 'menu', 'other'])) {
      if (!ids.has(FIREFOX_ROOT_IDS[key])) throw new Error(`root missing: ${FIREFOX_ROOT_IDS[key]}`);
    }
    return {
      kind: 'firefox', set: 'firefox',
      toolbar: FIREFOX_ROOT_IDS.toolbar, menu: FIREFOX_ROOT_IDS.menu, other: FIREFOX_ROOT_IDS.other,
      mobile: ids.has(FIREFOX_ROOT_IDS.mobile) ? FIREFOX_ROOT_IDS.mobile : null,
    };
  }

  const unmanaged = top.filter((n) => !isManaged(n));
  const typed = unmanaged.filter((n) => n.folderType !== undefined && n.folderType in CHROME_FOLDER_TYPES);
  if (typed.length === 0) {
    const legacy = new Set(unmanaged.map((n) => n.id));
    if (!legacy.has(CHROME_LEGACY_IDS.toolbar) || !legacy.has(CHROME_LEGACY_IDS.other)) {
      throw new Error('Chrome roots missing: no folderType and no legacy ids 1 and 2');
    }
    return {
      kind: 'chrome', set: 'legacy',
      toolbar: CHROME_LEGACY_IDS.toolbar, menu: null, other: CHROME_LEGACY_IDS.other,
      mobile: legacy.has(CHROME_LEGACY_IDS.mobile) ? CHROME_LEGACY_IDS.mobile : null,
    };
  }

  const local = typed.filter((n) => n.syncing !== true);
  const account = typed.filter((n) => n.syncing === true);
  /** @type {PinnedRoots['set']} */
  let set;
  /** @type {BrowserNode[]} */
  let chosen;
  if (local.length && account.length) {
    set = preference === 'account' ? 'account' : 'local';
    chosen = set === 'account' ? account : local;
  } else {
    set = 'only';
    chosen = local.length ? local : account;
  }
  /** @type {Partial<Record<RootKey, string>>} */
  const byRoot = {};
  for (const node of chosen) {
    const key = CHROME_FOLDER_TYPES[/** @type {keyof typeof CHROME_FOLDER_TYPES} */ (node.folderType)];
    byRoot[key] ??= node.id;
  }
  if (!byRoot.toolbar || !byRoot.other) throw new Error(`Chrome ${set} root set lacks the bookmarks bar or Other bookmarks`);
  return {
    kind: 'chrome', set,
    toolbar: byRoot.toolbar, menu: null, other: byRoot.other, mobile: byRoot.mobile ?? null,
    syncing: chosen[0].syncing === true,
  };
}

/**
 * Checks that the pinned roots still exist and their `syncing` flag is unchanged.
 * The Chrome menu placeholder is not checked: deleting it syncs its
 * children's deletes, and it is recreated lazily.
 * @param {BrowserNode} treeRoot
 * @param {PinnedRoots} pinned
 * @returns {PinCheck}
 */
export function checkPinned(treeRoot, pinned) {
  const top = new Map((treeRoot.children ?? []).map((n) => [n.id, n]));
  const required = [pinned.toolbar, pinned.other, pinned.mobile];
  if (pinned.kind === 'firefox') required.push(pinned.menu);
  for (const id of required) {
    if (id === null) continue;
    const node = top.get(id);
    if (!node || isManaged(node)) return { ok: false, reason: 'missing' };
    if (pinned.kind === 'chrome' && pinned.syncing !== undefined && (node.syncing === true) !== pinned.syncing) {
      return { ok: false, reason: 'syncing-flipped' };
    }
  }
  return { ok: true };
}

/**
 * Local id under which a root's children live (`menu` on Chrome is the placeholder).
 * @param {PinnedRoots} pinned
 * @param {RootKey} root
 * @returns {string | null}
 */
export function rootLocalId(pinned, root) {
  return pinned[root] ?? null;
}

/**
 * Chrome: returns the "Bookmarks Menu" placeholder's id: `pinned.menu` while
 * that folder still exists, else a new folder created at the end of Other
 * bookmarks. The placeholder is identified by id only, never by title.
 * Firefox: returns the menu root id. It does not mutate `pinned`: the caller
 * stores a new id in `pinned.menu` and records it in `idMap` as the
 * placeholder for `menu`.
 * @param {BookmarksApi} api
 * @param {PinnedRoots} pinned
 * @returns {Promise<string>}
 */
export async function ensureMenuPlaceholder(api, pinned) {
  if (pinned.kind === 'firefox') return /** @type {string} */ (pinned.menu);
  if (pinned.menu !== null) {
    try {
      const [node] = await api.get(pinned.menu);
      if (node && node.url === undefined) return node.id;
    } catch {
      // Gone: recreate below.
    }
  }
  const created = await api.create({ parentId: pinned.other, title: MENU_PLACEHOLDER_TITLE });
  return created.id;
}

/**
 * Policy: true when this browser cannot hold the node (separators and
 * `place:` URLs on Chrome). Managed nodes never reach a tree: local-tree skips them.
 * @param {TreeNode} node
 * @param {BrowserKind} kind
 * @returns {boolean}
 */
export function isUnrepresentable(node, kind) {
  if (kind !== 'chrome') return false;
  return node.t === 's' || (node.t === 'b' && node.u.startsWith('place:'));
}

/**
 * Gids in `tree` this device cannot hold: the stored `unrepresentable` set
 * plus the nodes {@link isUnrepresentable} flags, each with all its
 * descendants, so re-insertion after the merge restores whole subtrees.
 * @param {Tree} tree
 * @param {BrowserKind} kind
 * @param {ReadonlySet<string>} stored
 * @returns {Set<string>}
 */
export function unrepresentableIn(tree, kind, stored) {
  /** @type {Set<string>} */
  const out = new Set();
  /**
   * @param {TreeNode[]} nodes
   * @param {boolean} inherited
   */
  const walk = (nodes, inherited) => {
    for (const node of nodes) {
      const hit = inherited || stored.has(node.g) || isUnrepresentable(node, kind);
      if (hit) out.add(node.g);
      if (node.t === 'f') walk(node.c, hit);
    }
  };
  for (const children of Object.values(tree.roots)) walk(children, false);
  return out;
}

/**
 * `project(tree)`: drops every node in {@link unrepresentableIn} (via `core/merge3.dropNodes`).
 * @param {Tree} tree
 * @param {BrowserKind} kind
 * @param {ReadonlySet<string>} stored
 * @returns {Tree}
 */
export function project(tree, kind, stored) {
  return dropNodes(tree, unrepresentableIn(tree, kind, stored));
}
