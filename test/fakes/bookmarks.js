/**
 * In-memory fake of the promise-based WebExtension `bookmarks` API, with a
 * Chrome mode and a Firefox mode.
 *
 * Chrome mode:
 * - Tree root id `0`. Before 134: top-level folders `1` (Bookmarks bar),
 *   `2` (Other bookmarks), `3` (Mobile bookmarks), no `folderType`/`syncing`.
 *   From 134: the same ids with `folderType` (`bookmarks-bar`, `other`,
 *   `mobile`) and `syncing`; `rootSets: 'both'` adds an account set `4`–`6`
 *   with `syncing: true`. `managed: true` adds a managed folder
 *   (`folderType: 'managed'`, `unmodifiable: 'managed'`).
 * - No separators and no `type` field; passing `type` to `create` throws
 *   (Chrome's schema validation rejects unknown properties).
 * - Events: onCreated, onRemoved, onChanged, onMoved, onChildrenReordered,
 *   onImportBegan, onImportEnded.
 * Firefox mode:
 * - Tree root `root________`, roots `menu________`, `toolbar_____`,
 *   `unfiled_____`, `mobile______` (`tags________` only with `includeTags`).
 * - Nodes carry `type` (`bookmark`, `folder`, `separator`); `create` accepts
 *   `type: 'separator'`. Ids are 12-character GUID-like strings.
 * - Events: onCreated, onRemoved, onChanged, onMoved only.
 *
 * Index rules (assumed from Chromium's BookmarkModel::Move and Firefox
 * Places, not documented on MDN; verify in the browsers):
 * - Same-parent move to a higher index: Chrome counts `index` in the list
 *   before removal (final position `index - 1`); Firefox uses the final
 *   position. Moves to a lower index agree.
 * - `index` past the end: Chrome throws "Index out of bounds."; Firefox appends.
 * URL rules (assumed): Chrome rejects URLs `new URL()` cannot parse; Firefox
 * also rejects the privileged schemes `javascript:`, `data:`, `file:`,
 * `chrome:` and `about:`. URLs are stored as `new URL(u).href`. Override with
 * `rejectUrl`.
 *
 * Events fire synchronously after each mutation. Calls made from inside a
 * `beforeCall` hook do not trigger hooks again.
 */

/** @import { BrowserNode } from '../../src/ext/roots.js' */

/**
 * @typedef {object} StoredNode
 * @property {string} id
 * @property {string | undefined} parentId
 * @property {string} title
 * @property {string} [url]
 * @property {'bookmark' | 'folder' | 'separator'} type
 * @property {string[]} [children] Child ids, for folders.
 * @property {number} dateAdded
 * @property {string} [folderType]
 * @property {boolean} [syncing]
 * @property {'managed'} [unmodifiable]
 */

/**
 * @typedef {object} FakeBookmarksOptions
 * @property {'chrome' | 'firefox'} [mode] Default `chrome`.
 * @property {number} [chromeVersion] Default 134. Below 134 there is no `folderType`/`syncing`.
 * @property {'local' | 'account' | 'both'} [rootSets] Chrome 134+: which root sets exist. Default `local`.
 * @property {boolean} [managed] Chrome: add a managed folder with one bookmark.
 * @property {boolean} [includeTags] Firefox: show `tags________` under the root.
 * @property {(url: string) => string | null} [rejectUrl] Returns an error message to reject a URL.
 * @property {() => number} [now] Clock for `dateAdded`. Default `Date.now`.
 */

/**
 * A queued failure for the next matching call.
 * @typedef {object} CallFailure
 * @property {string} method API method name.
 * @property {Error} [error] Defaults to `Error('injected failure')`.
 * @property {(args: unknown[]) => boolean} [match]
 */

/** @typedef {(...args: unknown[]) => void} Listener */

const FIREFOX_ROOT = 'root________';
const FIREFOX_PRIVILEGED = ['javascript:', 'data:', 'file:', 'chrome:', 'about:'];
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * Creates an event object with `addListener`, `removeListener`, `hasListener`.
 * @returns {{addListener: (fn: Listener) => void, removeListener: (fn: Listener) => void, hasListener: (fn: Listener) => boolean, emit: (...args: unknown[]) => void}}
 */
function createEvent() {
  const listeners = new Set();
  return {
    addListener: (fn) => void listeners.add(fn),
    removeListener: (fn) => void listeners.delete(fn),
    hasListener: (fn) => listeners.has(fn),
    emit: (...args) => {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}

// eslint-disable-next-line jsdoc/require-returns -- the return type is inferred from the object literal
/**
 * Creates a fake bookmarks API.
 * @param {FakeBookmarksOptions} [options]
 */
export function createFakeBookmarks(options = {}) {
  const mode = options.mode ?? 'chrome';
  const chromeVersion = options.chromeVersion ?? 134;
  const now = options.now ?? Date.now;
  const isChrome = mode === 'chrome';
  const modern = isChrome && chromeVersion >= 134;

  /** @type {Map<string, StoredNode>} */
  const nodes = new Map();
  /** Ids that are roots or top-level folders: cannot be changed or removed. */
  const fixed = new Set();
  let nextId = 0;
  let inHook = false;
  /** @type {Set<(method: string, args: unknown[]) => unknown>} */
  const hooks = new Set();
  /** @type {CallFailure[]} */
  const failures = [];
  /** @type {{method: string, args: unknown[]}[]} */
  const calls = [];

  const events = {
    onCreated: createEvent(),
    onRemoved: createEvent(),
    onChanged: createEvent(),
    onMoved: createEvent(),
    ...(isChrome ? { onChildrenReordered: createEvent(), onImportBegan: createEvent(), onImportEnded: createEvent() } : {}),
  };

  /**
   * @returns {string}
   */
  function newId() {
    if (isChrome) return String(nextId++);
    let id;
    do {
      id = Array.from({ length: 12 }, () => ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)]).join('');
    } while (nodes.has(id));
    return id;
  }

  /**
   * @param {Partial<StoredNode> & {id: string, title: string, type: StoredNode['type']}} fields
   * @param {boolean} [isFixed]
   * @returns {StoredNode}
   */
  function insertRaw(fields, isFixed = false) {
    /** @type {StoredNode} */
    const node = { parentId: undefined, dateAdded: now(), ...fields };
    if (node.type === 'folder') node.children = [];
    nodes.set(node.id, node);
    if (node.parentId !== undefined) nodes.get(node.parentId).children.push(node.id);
    if (isFixed) fixed.add(node.id);
    return node;
  }

  // Build the initial tree.
  if (isChrome) {
    nextId = 0;
    insertRaw({ id: newId(), title: '', type: 'folder' }, true);
    const sets = !modern ? ['legacy'] : options.rootSets === 'both' ? ['local', 'account'] : [options.rootSets ?? 'local'];
    for (const set of sets) {
      for (const [title, folderType] of [['Bookmarks bar', 'bookmarks-bar'], ['Other bookmarks', 'other'], ['Mobile bookmarks', 'mobile']]) {
        insertRaw({
          id: newId(), parentId: '0', title, type: 'folder',
          ...(modern ? { folderType, syncing: set === 'account' } : {}),
        }, true);
      }
    }
    if (options.managed) {
      const folder = insertRaw({
        id: newId(), parentId: '0', title: 'Managed bookmarks', type: 'folder', unmodifiable: 'managed',
        ...(modern ? { folderType: 'managed', syncing: false } : {}),
      }, true);
      insertRaw({ id: newId(), parentId: folder.id, title: 'Intranet', url: 'https://intranet.example.com/', type: 'bookmark', unmodifiable: 'managed' });
    }
  } else {
    insertRaw({ id: FIREFOX_ROOT, title: '', type: 'folder' }, true);
    const roots = [['menu________', 'Bookmarks Menu'], ['toolbar_____', 'Bookmarks Toolbar']];
    if (options.includeTags) roots.push(['tags________', 'Tags']);
    roots.push(['unfiled_____', 'Other Bookmarks'], ['mobile______', 'Mobile Bookmarks']);
    for (const [id, title] of roots) insertRaw({ id, parentId: FIREFOX_ROOT, title, type: 'folder' }, true);
  }
  const treeRootId = isChrome ? '0' : FIREFOX_ROOT;
  const defaultParent = isChrome ? '2' : 'unfiled_____';

  /**
   * @param {string} id
   * @returns {StoredNode}
   */
  function find(id) {
    const node = nodes.get(String(id));
    if (!node) throw new Error(isChrome ? "Can't find bookmark for id." : `Bookmark not found: ${id}`);
    return node;
  }

  /**
   * @param {StoredNode} node
   */
  function assertModifiable(node) {
    if (fixed.has(node.id)) {
      throw new Error(isChrome ? "Can't modify the root bookmark folders." : 'The bookmark root cannot be modified');
    }
    if (node.unmodifiable === 'managed') throw new Error("Can't modify managed bookmarks.");
  }

  /**
   * @param {string} url
   * @returns {string} Normalized URL.
   */
  function checkUrl(url) {
    const custom = options.rejectUrl?.(url);
    if (custom) throw new Error(custom);
    let href;
    try {
      href = new URL(url).href;
    } catch {
      throw new Error(isChrome ? 'Invalid URL.' : `Invalid bookmark URL: ${url}`);
    }
    if (!isChrome && FIREFOX_PRIVILEGED.some((s) => href.startsWith(s))) {
      throw new Error(`Invalid bookmark URL: ${url}`);
    }
    return href;
  }

  /**
   * Public view of a node.
   * @param {StoredNode} node
   * @param {boolean} deep Include `children` recursively.
   * @returns {BrowserNode}
   */
  function view(node, deep) {
    /** @type {BrowserNode} */
    const out = { id: node.id, title: node.title, dateAdded: node.dateAdded };
    if (node.parentId !== undefined) {
      out.parentId = node.parentId;
      out.index = nodes.get(node.parentId).children.indexOf(node.id);
    }
    if (node.url !== undefined) out.url = node.url;
    if (!isChrome) out.type = node.type;
    if (node.folderType !== undefined) out.folderType = /** @type {BrowserNode['folderType']} */ (node.folderType);
    if (node.syncing !== undefined) out.syncing = node.syncing;
    if (node.unmodifiable) out.unmodifiable = node.unmodifiable;
    if (deep && node.type === 'folder') out.children = node.children.map((id) => view(nodes.get(id), true));
    return out;
  }

  /**
   * @param {StoredNode} parent
   * @param {number | undefined} index
   * @param {number} length Children count used for the bounds check.
   * @returns {number}
   */
  function resolveIndex(parent, index, length) {
    if (index === undefined) return length;
    if (!Number.isInteger(index) || index < 0) throw new Error('Index out of bounds.');
    if (index > length) {
      if (isChrome) throw new Error('Index out of bounds.');
      return length;
    }
    return index;
  }

  /**
   * @param {string} parentId
   * @returns {StoredNode}
   */
  function folderOf(parentId) {
    const parent = find(parentId);
    if (parent.type !== 'folder') throw new Error(isChrome ? "Can't find parent bookmark for id." : 'Parent is not a folder');
    if (parent.id === treeRootId) {
      throw new Error(isChrome ? "Can't modify the root bookmark folders." : 'The bookmark root cannot be modified');
    }
    if (parent.unmodifiable === 'managed') throw new Error("Can't modify managed bookmarks.");
    return parent;
  }

  /**
   * Runs hooks and injected failures, then the implementation.
   * @template T
   * @param {string} method
   * @param {unknown[]} args
   * @param {() => T} impl
   * @returns {Promise<T>}
   */
  async function call(method, args, impl) {
    calls.push({ method, args });
    if (!inHook && hooks.size) {
      inHook = true;
      try {
        for (const hook of [...hooks]) await hook(method, args);
      } finally {
        inHook = false;
      }
    }
    const i = failures.findIndex((f) => f.method === method && (!f.match || f.match(args)));
    if (i !== -1) {
      const [failure] = failures.splice(i, 1);
      throw failure.error ?? new Error('injected failure');
    }
    return impl();
  }

  /**
   * @param {StoredNode} node
   * @returns {void}
   */
  function removeSubtree(node) {
    if (node.children) for (const id of [...node.children]) removeSubtree(nodes.get(id));
    nodes.delete(node.id);
  }

  /**
   * @param {StoredNode} node
   * @param {boolean} recursive
   */
  function removeNode(node, recursive) {
    assertModifiable(node);
    if (node.type === 'folder' && node.children.length && !recursive) {
      throw new Error("Can't remove non-empty folder (use recursive to force).");
    }
    const parent = nodes.get(node.parentId);
    const index = parent.children.indexOf(node.id);
    const removed = view(node, true);
    parent.children.splice(index, 1);
    removeSubtree(node);
    events.onRemoved.emit(node.id, { parentId: parent.id, index, node: removed });
  }

  const api = {
    ...events,

    getTree: () => call('getTree', [], () => [view(nodes.get(treeRootId), true)]),

    getSubTree: (id) => call('getSubTree', [id], () => [view(find(id), true)]),

    get: (idOrIds) => call('get', [idOrIds], () => (Array.isArray(idOrIds) ? idOrIds : [idOrIds]).map((id) => view(find(id), false))),

    getChildren: (id) => call('getChildren', [id], () => {
      const node = find(id);
      return node.type === 'folder' ? node.children.map((c) => view(nodes.get(c), false)) : [];
    }),

    create: (details) => call('create', [details], () => {
      if (isChrome && 'type' in details) throw new Error("Unexpected property: 'type'.");
      const parent = folderOf(details.parentId ?? defaultParent);
      const type = isChrome ? (details.url === undefined ? 'folder' : 'bookmark')
        : details.type ?? (details.url === undefined ? 'folder' : 'bookmark');
      const url = type === 'bookmark' ? checkUrl(details.url ?? '') : undefined;
      const index = resolveIndex(parent, details.index, parent.children.length);
      const node = insertRaw({
        id: newId(), title: type === 'separator' ? '' : details.title ?? '', type, ...(url ? { url } : {}),
        ...(modern ? { syncing: nodes.get(parent.id).syncing ?? false } : {}),
      });
      node.parentId = parent.id;
      parent.children.splice(index, 0, node.id);
      const created = view(node, type === 'folder');
      events.onCreated.emit(node.id, created);
      return created;
    }),

    update: (id, changes) => call('update', [id, changes], () => {
      const node = find(id);
      assertModifiable(node);
      if (node.type === 'separator') throw new Error('Cannot update a separator');
      if (changes.url !== undefined && node.type === 'folder') throw new Error("Can't set URL of a bookmark folder.");
      if (changes.url !== undefined) node.url = checkUrl(changes.url);
      if (changes.title !== undefined) node.title = changes.title;
      const info = { title: node.title, ...(node.url !== undefined ? { url: node.url } : {}) };
      events.onChanged.emit(node.id, info);
      return view(node, false);
    }),

    move: (id, destination) => call('move', [id, destination], () => {
      const node = find(id);
      assertModifiable(node);
      const oldParent = nodes.get(node.parentId);
      const parent = folderOf(destination.parentId ?? oldParent.id);
      for (let p = parent; p; p = nodes.get(p.parentId)) {
        if (p.id === node.id) throw new Error("Can't move a folder into itself or its descendant.");
      }
      const oldIndex = oldParent.children.indexOf(node.id);
      let index;
      if (parent === oldParent) {
        const requested = resolveIndex(parent, destination.index, parent.children.length);
        oldParent.children.splice(oldIndex, 1);
        index = isChrome && requested > oldIndex ? requested - 1 : Math.min(requested, parent.children.length);
      } else {
        index = resolveIndex(parent, destination.index, parent.children.length);
        oldParent.children.splice(oldIndex, 1);
      }
      parent.children.splice(index, 0, node.id);
      node.parentId = parent.id;
      events.onMoved.emit(node.id, { parentId: parent.id, index, oldParentId: oldParent.id, oldIndex });
      return view(node, false);
    }),

    remove: (id) => call('remove', [id], () => void removeNode(find(id), false)),

    removeTree: (id) => call('removeTree', [id], () => void removeNode(find(id), true)),
  };

  return {
    mode,
    /** The API object to pass as `bookmarks`. */
    api,
    /** Every API call, in order. */
    calls,

    /**
     * Runs `hook` before each API call (not for calls made inside a hook), e.g.
     * to simulate a user edit during an apply. Returns an unsubscribe function.
     * @param {(method: string, args: unknown[]) => unknown} hook
     * @returns {() => void}
     */
    beforeCall(hook) {
      hooks.add(hook);
      return () => hooks.delete(hook);
    },

    /**
     * Makes the next matching call reject (a transient or permanent failure).
     * @param {CallFailure} failure
     * @returns {void}
     */
    failNext(failure) {
      failures.push(failure);
    },

    /**
     * Full tree, without triggering hooks or logging a call.
     * @returns {BrowserNode}
     */
    snapshot() {
      return view(nodes.get(treeRootId), true);
    },

    /**
     * Chrome 134+: flips a top-level folder's `syncing` flag.
     * @param {string} id
     * @param {boolean} syncing
     */
    setSyncing(id, syncing) {
      find(id).syncing = syncing;
    },

    /**
     * Removes any node, roots included, with no event (e.g. a vanished root set).
     * @param {string} id
     */
    vanish(id) {
      const node = find(id);
      const parent = nodes.get(node.parentId);
      if (parent) parent.children.splice(parent.children.indexOf(id), 1);
      removeSubtree(node);
      fixed.delete(id);
    },

    /**
     * Reorders a folder's children (as the UI's sort does) and fires
     * `onChildrenReordered` in Chrome mode.
     * @param {string} parentId
     * @param {string[]} childIds A permutation of the current children.
     */
    reorder(parentId, childIds) {
      const parent = find(parentId);
      if ([...childIds].sort().join() !== [...parent.children].sort().join()) throw new Error('not a permutation');
      parent.children = [...childIds];
      events.onChildrenReordered?.emit(parentId, { childIds: [...childIds] });
    },

    /**
     * Chrome: fires `onImportBegan` or `onImportEnded`.
     * @param {'began' | 'ended'} phase
     */
    importPhase(phase) {
      if (!isChrome) throw new Error('Firefox has no import events');
      (phase === 'began' ? events.onImportBegan : events.onImportEnded).emit();
    },
  };
}
