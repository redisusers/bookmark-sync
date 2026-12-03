/**
 * Canonical JSON, SHA-256, gzip, base64, envelope / meta / device-entry build
 * and parse, reader validation, gid generation, and small tree helpers.
 *
 * Import direction: `crypto.js` imports this module (base64, random bytes);
 * this module never imports `crypto.js`. Encryption reaches the envelope code
 * through the {@link Cipher} object that `crypto.js` builds.
 * @module core/codec
 */

/** The `app` marker in meta. */
export const APP = 'bookmark-sync';

/** The schema this code reads and writes. */
export const SCHEMA = 1;

/** Root keys in canonical order. */
export const ROOT_KEYS = /** @type {const} */ (['toolbar', 'menu', 'other', 'mobile']);

/** Gid grammar: 16 base64url characters. */
export const GID_RE = /^[A-Za-z0-9_-]{16}$/;

/** Known `comp` values. Writers always write `gzip`. */
export const COMPRESSIONS = /** @type {const} */ (['gzip', 'none']);

/** Known `enc` values. */
export const ENCRYPTIONS = /** @type {const} */ (['none', 'aes-gcm']);

/**
 * @typedef {'toolbar' | 'menu' | 'other' | 'mobile'} RootKey
 */

/**
 * @typedef {object} BookmarkNode
 * @property {string} g Gid.
 * @property {'b'} t
 * @property {string} n Title, exactly as the browser reports it.
 * @property {string} u Absolute URL (`new URL(u).href` form).
 */

/**
 * @typedef {object} FolderNode
 * @property {string} g Gid.
 * @property {'f'} t
 * @property {string} n Title.
 * @property {TreeNode[]} c Children in order; present even when empty.
 */

/**
 * @typedef {object} SeparatorNode
 * @property {string} g Gid.
 * @property {'s'} t
 * @property {''} n Always the empty string.
 */

/**
 * A synced node. Field order (g, t, n, u | c) is the canonical order.
 * @typedef {BookmarkNode | FolderNode | SeparatorNode} TreeNode
 */

/**
 * @typedef {object} Roots
 * @property {TreeNode[]} toolbar
 * @property {TreeNode[]} menu
 * @property {TreeNode[]} other
 * @property {TreeNode[]} mobile
 */

/**
 * The canonical tree: `{"schema":1,"roots":{"toolbar":[…],"menu":[…],"other":[…],"mobile":[…]}}`.
 * Root gids (`toolbar`, `menu`, `other`, `mobile`) appear only as root keys.
 * @typedef {object} Tree
 * @property {1} schema
 * @property {Roots} roots
 */

/**
 * Position of a node inside a tree, as built by {@link indexTree}.
 * @typedef {object} NodeEntry
 * @property {TreeNode} node
 * @property {string} parent Parent gid, or a {@link RootKey} for a top-level node.
 * @property {number} index Index among the parent's children.
 */

/**
 * @typedef {object} KdfParams
 * @property {'PBKDF2-SHA256'} alg
 * @property {number} iter Integer, at least 100,000 (600,000 by default).
 * @property {string} salt Base64 of 16 random bytes.
 */

/**
 * AES-GCM encryption of the UTF-8 string `bookmark-sync` with AAD
 * `bookmark-sync|<P>|<epoch>|check`.
 * @typedef {object} Check
 * @property {string} iv Base64 of 12 bytes.
 * @property {string} ct Base64 of ciphertext followed by the 128-bit tag.
 */

/**
 * @typedef {'none' | 'aes-gcm'} Enc
 */

/**
 * @typedef {'gzip' | 'none'} Comp
 */

/**
 * Meta at `<P>meta`. Readers ignore unknown fields.
 * @typedef {object} Meta
 * @property {'bookmark-sync'} app
 * @property {number} schema
 * @property {string} epoch Lowercase RFC 4122 UUID.
 * @property {Enc} enc
 * @property {KdfParams} [kdf] Present when `enc` is `aes-gcm`.
 * @property {Check} [check] Present when `enc` is `aes-gcm`.
 */

/**
 * Epoch parameters carried by the first envelope of an epoch.
 * @typedef {object} NewEpoch
 * @property {Enc} enc
 * @property {KdfParams} [kdf]
 * @property {Check} [check]
 */

/**
 * Envelope at `<P>snap:<v>`. Readers ignore unknown fields.
 * @typedef {object} Envelope
 * @property {number} schema
 * @property {number} v
 * @property {number} parent Always `v - 1`.
 * @property {string} parentHash Hash of version `v - 1`, or `""` for the first version of an epoch.
 * @property {string} epoch
 * @property {string} dev Committing deviceId.
 * @property {number} ts Milliseconds since the Unix epoch.
 * @property {Comp} comp
 * @property {Enc} enc
 * @property {string} [iv] Base64 of 12 bytes when `enc` is `aes-gcm`.
 * @property {string} hash Lowercase hex SHA-256 of the canonical plaintext bytes.
 * @property {NewEpoch} [newEpoch] Only on the first version of an epoch.
 * @property {string[]} [confirmed] Gids of approved removal roots.
 * @property {string} data Base64 of the encoded tree.
 */

/**
 * @typedef {'chrome' | 'firefox' | 'web'} DeviceKind
 */

/**
 * Device entry, a field of `<P>devices` keyed by deviceId. Readers show unknown kinds as they are.
 * @typedef {object} DeviceEntry
 * @property {string} name
 * @property {DeviceKind | string} kind
 * @property {{v: number, ts: number} | null} lastCommit
 */

/**
 * Encrypts or decrypts one payload, with the AAD already bound by `crypto.js`
 * (`snapshotCipher`). Absent when `enc` is `none`.
 * @typedef {object} Cipher
 * @property {(plain: Uint8Array) => Promise<{iv: Uint8Array, ct: Uint8Array}>} seal
 * @property {(iv: Uint8Array, ct: Uint8Array) => Promise<Uint8Array>} open
 */

/**
 * Input to {@link encodeEnvelope}. `hash` is computed; `parent` is `v - 1`.
 * @typedef {object} EnvelopeInput
 * @property {Tree} tree
 * @property {number} v
 * @property {string} parentHash
 * @property {string} epoch
 * @property {string} dev
 * @property {number} ts
 * @property {Enc} enc
 * @property {Comp} [comp] Defaults to `gzip`.
 * @property {Cipher} [cipher] Required when `enc` is `aes-gcm`.
 * @property {NewEpoch} [newEpoch]
 * @property {string[]} [confirmed]
 */

/**
 * Result of {@link parseMeta}. `foreign`: not JSON, no `app` marker, or no
 * integer `schema` / string `epoch` ("prefix in use"). `update-needed`: a
 * schema this code does not know.
 * @typedef {{state: 'ok', meta: Meta} | {state: 'foreign'} | {state: 'update-needed', schema: number}} MetaParse
 */

/**
 * Error codes of {@link FormatError}. Any of them means reject and never write.
 * @typedef {'bad-json' | 'bad-envelope' | 'bad-tree' | 'hash-mismatch' | 'unknown-schema' | 'unknown-comp' | 'unknown-enc' | 'decrypt-failed'} FormatErrorCode
 */

/** Thrown when stored data breaks the format contract or reader validation. */
export class FormatError extends Error {
  /**
   * @param {FormatErrorCode} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'FormatError';
    /** @type {FormatErrorCode} */
    this.code = code;
  }
}

/** Lowercase hex SHA-256. */
const HASH_RE = /^[0-9a-f]{64}$/;

/** Strict RFC 4648 standard base64 with padding. */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Bytes per `String.fromCharCode` call when base64-encoding. */
const B64_CHUNK = 0x8000;

const NODE_KEYS = {
  b: ['g', 't', 'n', 'u'],
  f: ['g', 't', 'n', 'c'],
  s: ['g', 't', 'n'],
};

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when `obj` has exactly the keys in `keys` (any order).
 * @param {Record<string, unknown>} obj
 * @param {readonly string[]} keys
 * @returns {boolean}
 */
function hasExactKeys(obj, keys) {
  const own = Object.keys(obj);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(obj, k));
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isVersion(value) {
  return Number.isSafeInteger(value) && /** @type {number} */ (value) >= 1;
}

/**
 * An epoch usable in keys' AAD: a non-empty string without the `|` separator.
 * @param {unknown} value
 * @returns {value is string}
 */
function isEpoch(value) {
  return typeof value === 'string' && value !== '' && !value.includes('|');
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isGidList(value) {
  return Array.isArray(value) && value.every((g) => typeof g === 'string' && GID_RE.test(g));
}

/**
 * @param {FormatErrorCode} code
 * @param {string} message
 * @returns {never}
 */
function fail(code, message) {
  throw new FormatError(code, message);
}

/**
 * A tree with four empty roots.
 * @returns {Tree}
 */
export function emptyTree() {
  return { schema: SCHEMA, roots: { toolbar: [], menu: [], other: [], mobile: [] } };
}

/**
 * Appends the canonical JSON of a node list to `out`. Iterative, so a very
 * deep tree cannot overflow the call stack.
 * @param {TreeNode[]} nodes
 * @param {string[]} out
 */
function writeNodes(nodes, out) {
  out.push('[');
  /** @type {Array<{list: TreeNode[], i: number}>} */
  const frames = [{ list: nodes, i: 0 }];
  while (frames.length > 0) {
    const frame = frames[frames.length - 1];
    if (frame.i === frame.list.length) {
      frames.pop();
      out.push(frames.length > 0 ? ']}' : ']');
      continue;
    }
    const node = frame.list[frame.i];
    if (frame.i > 0) out.push(',');
    frame.i += 1;
    const head = `{"g":${JSON.stringify(node.g)},"t":${JSON.stringify(node.t)},"n":${JSON.stringify(node.n)}`;
    if (node.t === 'b') {
      out.push(head, `,"u":${JSON.stringify(node.u)}}`);
    } else if (node.t === 's') {
      out.push(head, '}');
    } else if (node.t === 'f') {
      out.push(head, ',"c":[');
      frames.push({ list: node.c, i: 0 });
    } else {
      throw new TypeError(`unknown node type: ${JSON.stringify(/** @type {{t: unknown}} */ (node).t)}`);
    }
  }
}

/**
 * Canonical JSON text: canonical key order, absent keys omitted, no
 * whitespace, ES2019 well-formed `JSON.stringify` escaping.
 * @param {Tree} tree
 * @returns {string}
 */
export function canonicalJson(tree) {
  /** @type {string[]} */
  const out = [`{"schema":${JSON.stringify(tree.schema)},"roots":{`];
  ROOT_KEYS.forEach((root, i) => {
    out.push(`${i > 0 ? ',' : ''}"${root}":`);
    writeNodes(tree.roots[root], out);
  });
  out.push('}}');
  return out.join('');
}

/**
 * UTF-8 bytes of {@link canonicalJson}.
 * @param {Tree} tree
 * @returns {Uint8Array}
 */
export function canonicalBytes(tree) {
  return new TextEncoder().encode(canonicalJson(tree));
}

/**
 * Lowercase hex SHA-256.
 * @param {Uint8Array} bytes
 * @returns {Promise<string>}
 */
export async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/**
 * Hash of the canonical bytes of a tree (the envelope `hash`).
 * @param {Tree} tree
 * @returns {Promise<string>}
 */
export function hashTree(tree) {
  return sha256Hex(canonicalBytes(tree));
}

/**
 * Pipes bytes through a transform stream and collects the output.
 * @param {Uint8Array} bytes
 * @param {CompressionStream | DecompressionStream} transform
 * @returns {Promise<Uint8Array>}
 */
async function pipeBytes(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Gzip with `CompressionStream("gzip")`.
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
export function gzip(bytes) {
  return pipeBytes(bytes, new CompressionStream('gzip'));
}

/**
 * Gunzip with `DecompressionStream("gzip")`; accepts any valid gzip stream.
 * Throws a {@link FormatError} (`bad-envelope`) on a corrupt stream.
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
export async function gunzip(bytes) {
  try {
    return await pipeBytes(bytes, new DecompressionStream('gzip'));
  } catch (error) {
    throw new FormatError('bad-envelope', `invalid gzip data: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * RFC 4648 standard base64 with padding.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + B64_CHUNK));
  }
  return btoa(binary);
}

/**
 * Decodes standard base64; throws a {@link FormatError} on bad input.
 * @param {string} text
 * @returns {Uint8Array}
 */
export function fromBase64(text) {
  if (typeof text !== 'string' || !BASE64_RE.test(text)) fail('bad-envelope', 'invalid base64');
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * `n` bytes from `crypto.getRandomValues`, filled in 64 KiB chunks (its per-call limit).
 * @param {number} n
 * @returns {Uint8Array}
 */
export function randomBytes(n) {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  return bytes;
}

/**
 * A new gid: 96 random bits as 16 base64url characters.
 * @returns {string}
 */
export function newGid() {
  return toBase64(randomBytes(12)).replaceAll('+', '-').replaceAll('/', '_');
}

/**
 * A new epoch id: `crypto.randomUUID()` (lowercase RFC 4122).
 * @returns {string}
 */
export function newEpochId() {
  return crypto.randomUUID();
}

/**
 * Reader validation of a decoded tree object: exactly the four roots in
 * order, exact node fields per type, `n === ""` for separators, gids valid
 * and unique. Returns the same object typed, or throws a {@link FormatError}.
 * @param {unknown} value
 * @returns {Tree}
 */
export function validateTree(value) {
  if (!isPlainObject(value) || !hasExactKeys(value, ['schema', 'roots'])) {
    fail('bad-tree', 'tree must have exactly "schema" and "roots"');
  }
  if (!Number.isInteger(value.schema)) fail('bad-tree', 'tree schema must be an integer');
  if (value.schema !== SCHEMA) fail('unknown-schema', `unknown tree schema ${value.schema}`);
  const roots = value.roots;
  if (!isPlainObject(roots) || Object.keys(roots).join() !== ROOT_KEYS.join()) {
    fail('bad-tree', `roots must be exactly ${ROOT_KEYS.join(', ')} in order`);
  }
  const seen = new Set();
  /** @type {unknown[]} */
  const stack = [];
  for (const root of ROOT_KEYS) {
    const children = roots[root];
    if (!Array.isArray(children)) fail('bad-tree', `root ${root} must be an array`);
    for (const child of children) stack.push(child);
  }
  while (stack.length > 0) {
    const node = stack.pop();
    if (!isPlainObject(node)) fail('bad-tree', 'node must be an object');
    const t = node.t;
    if (t !== 'b' && t !== 'f' && t !== 's') fail('bad-tree', `unknown node type ${JSON.stringify(t)}`);
    if (!hasExactKeys(node, NODE_KEYS[t])) fail('bad-tree', `node of type ${t} must have exactly ${NODE_KEYS[t].join(', ')}`);
    if (typeof node.g !== 'string' || !GID_RE.test(node.g)) fail('bad-tree', `invalid gid ${JSON.stringify(node.g)}`);
    if (seen.has(node.g)) fail('bad-tree', `duplicate gid ${node.g}`);
    seen.add(node.g);
    if (typeof node.n !== 'string') fail('bad-tree', `title of ${node.g} must be a string`);
    if (t === 'b' && typeof node.u !== 'string') fail('bad-tree', `url of ${node.g} must be a string`);
    if (t === 's' && node.n !== '') fail('bad-tree', `separator ${node.g} must have an empty title`);
    if (t === 'f') {
      if (!Array.isArray(node.c)) fail('bad-tree', `children of ${node.g} must be an array`);
      for (const child of node.c) stack.push(child);
    }
  }
  return /** @type {Tree} */ (value);
}

/**
 * Builds a gid index of every node under the four roots.
 * @param {Tree} tree
 * @returns {Map<string, NodeEntry>}
 */
export function indexTree(tree) {
  /** @type {Map<string, NodeEntry>} */
  const index = new Map();
  /** @type {Array<[string, TreeNode[]]>} */
  const stack = ROOT_KEYS.map((root) => [root, tree.roots[root]]);
  while (stack.length > 0) {
    const [parent, children] = /** @type {[string, TreeNode[]]} */ (stack.pop());
    children.forEach((node, index_) => {
      index.set(node.g, { node, parent, index: index_ });
      if (node.t === 'f') stack.push([node.g, node.c]);
    });
  }
  return index;
}

/**
 * Number of nodes under the four roots (roots not counted).
 * @param {Tree} tree
 * @returns {number}
 */
export function countNodes(tree) {
  let count = 0;
  /** @type {TreeNode[][]} */
  const stack = ROOT_KEYS.map((root) => tree.roots[root]);
  while (stack.length > 0) {
    const children = /** @type {TreeNode[]} */ (stack.pop());
    count += children.length;
    for (const node of children) if (node.t === 'f') stack.push(node.c);
  }
  return count;
}

/**
 * Structural check of KDF parameters (minimums are `crypto.isAcceptableKdf`'s job).
 * @param {unknown} kdf
 * @returns {boolean}
 */
function isKdfShape(kdf) {
  return isPlainObject(kdf) && typeof kdf.alg === 'string' && Number.isInteger(kdf.iter) && typeof kdf.salt === 'string';
}

/**
 * @param {unknown} check
 * @returns {boolean}
 */
function isCheckShape(check) {
  return isPlainObject(check) && typeof check.iv === 'string' && typeof check.ct === 'string';
}

/**
 * Copies `enc`, and `kdf` / `check` when encrypted, in canonical order.
 * Returns null when the shape is wrong for `enc`.
 * @param {Record<string, unknown>} src
 * @returns {NewEpoch | null}
 */
function pickEpochParams(src) {
  if (src.enc === 'none') return { enc: 'none' };
  if (src.enc !== 'aes-gcm' || !isKdfShape(src.kdf) || !isCheckShape(src.check)) return null;
  const kdf = /** @type {KdfParams} */ (src.kdf);
  const check = /** @type {Check} */ (src.check);
  return {
    enc: 'aes-gcm',
    kdf: { alg: kdf.alg, iter: kdf.iter, salt: kdf.salt },
    check: { iv: check.iv, ct: check.ct },
  };
}

/**
 * Serializes, hashes, gzips (when `comp` is `gzip`), seals (when `enc` is
 * `aes-gcm`) and base64-encodes a tree into an envelope.
 * @param {EnvelopeInput} input
 * @returns {Promise<Envelope>}
 */
export async function encodeEnvelope(input) {
  const { tree, v, parentHash, epoch, dev, ts, enc, cipher, newEpoch, confirmed } = input;
  const comp = input.comp ?? 'gzip';
  if (!isVersion(v)) throw new RangeError(`invalid snapshot version: ${v}`);
  if (!COMPRESSIONS.includes(comp)) throw new TypeError(`unknown comp: ${comp}`);
  if (!ENCRYPTIONS.includes(enc)) throw new TypeError(`unknown enc: ${enc}`);
  if (enc === 'aes-gcm' && !cipher) throw new TypeError('enc "aes-gcm" needs a cipher');
  if (parentHash !== '' && !HASH_RE.test(parentHash)) throw new TypeError('parentHash must be "" or a lowercase hex SHA-256');
  if (!isEpoch(epoch)) throw new TypeError('epoch must be a non-empty string without "|"');
  if (typeof dev !== 'string') throw new TypeError('dev must be a string');
  if (!Number.isSafeInteger(ts)) throw new TypeError('ts must be an integer');
  if (confirmed !== undefined && !isGidList(confirmed)) throw new TypeError('confirmed must be an array of gids');
  if (newEpoch && newEpoch.enc !== enc) throw new TypeError('newEpoch.enc must equal enc');
  if (newEpoch && parentHash !== '') throw new TypeError('the first version of an epoch has parentHash ""');
  validateTree(tree);

  const plain = canonicalBytes(tree);
  const hash = await sha256Hex(plain);
  let payload = comp === 'gzip' ? await gzip(plain) : plain;
  /** @type {string | undefined} */
  let iv;
  if (enc === 'aes-gcm') {
    const sealed = await /** @type {Cipher} */ (cipher).seal(payload);
    iv = toBase64(sealed.iv);
    payload = sealed.ct;
  }
  /** @type {Envelope} */
  const envelope = { schema: SCHEMA, v, parent: v - 1, parentHash, epoch, dev, ts, comp, enc };
  if (iv !== undefined) envelope.iv = iv;
  envelope.hash = hash;
  if (newEpoch) {
    const params = pickEpochParams(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (newEpoch)));
    if (!params) throw new TypeError('newEpoch needs kdf and check when enc is "aes-gcm"');
    envelope.newEpoch = params;
  }
  if (confirmed && confirmed.length > 0) envelope.confirmed = [...confirmed];
  envelope.data = toBase64(payload);
  return envelope;
}

/**
 * Structural reader validation of envelope JSON read from `<P>snap:<v>`:
 * JSON shape, `v` equals `expectV`, `parent === v - 1`, known `comp` and
 * `enc`, `iv` present exactly when encrypted, known `schema`. Epoch acceptance
 * is the protocol's job. Unknown fields are dropped. Throws a {@link FormatError}.
 * @param {string} json
 * @param {number} expectV The version in the key.
 * @returns {Envelope}
 */
export function parseEnvelope(json, expectV) {
  if (typeof json !== 'string') fail('bad-json', 'envelope must be a JSON string');
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    fail('bad-json', 'envelope is not valid JSON');
  }
  if (!isPlainObject(value)) fail('bad-envelope', 'envelope must be a JSON object');
  const e = value;
  if (!Number.isInteger(e.schema)) fail('bad-envelope', 'schema must be an integer');
  if (e.schema !== SCHEMA) fail('unknown-schema', `unknown schema ${e.schema}`);
  if (!COMPRESSIONS.includes(/** @type {Comp} */ (e.comp))) fail('unknown-comp', `unknown comp ${JSON.stringify(e.comp)}`);
  if (!ENCRYPTIONS.includes(/** @type {Enc} */ (e.enc))) fail('unknown-enc', `unknown enc ${JSON.stringify(e.enc)}`);
  if (!isVersion(e.v)) fail('bad-envelope', 'v must be an integer of 1 or more');
  if (e.v !== expectV) fail('bad-envelope', `envelope v ${e.v} does not match key version ${expectV}`);
  if (e.parent !== e.v - 1) fail('bad-envelope', 'parent must be v - 1');
  if (typeof e.parentHash !== 'string' || (e.parentHash !== '' && !HASH_RE.test(e.parentHash))) {
    fail('bad-envelope', 'parentHash must be "" or a lowercase hex SHA-256');
  }
  if (!isEpoch(e.epoch)) fail('bad-envelope', 'epoch must be a non-empty string without "|"');
  if (typeof e.dev !== 'string') fail('bad-envelope', 'dev must be a string');
  if (!Number.isSafeInteger(e.ts)) fail('bad-envelope', 'ts must be an integer');
  if (typeof e.hash !== 'string' || !HASH_RE.test(e.hash)) fail('bad-envelope', 'hash must be a lowercase hex SHA-256');
  if (typeof e.data !== 'string') fail('bad-envelope', 'data must be a string');
  if (e.enc === 'aes-gcm') {
    if (typeof e.iv !== 'string' || fromBase64(e.iv).length !== 12) fail('bad-envelope', 'iv must be 12 bytes of base64');
  } else if (e.iv !== undefined) {
    fail('bad-envelope', 'iv must be absent when enc is "none"');
  }
  /** @type {NewEpoch | null} */
  let newEpoch = null;
  if (e.newEpoch !== undefined) {
    newEpoch = isPlainObject(e.newEpoch) ? pickEpochParams(e.newEpoch) : null;
    if (!newEpoch) fail('bad-envelope', 'invalid newEpoch');
    if (newEpoch.enc !== e.enc) fail('bad-envelope', 'newEpoch.enc must equal enc');
    if (e.parentHash !== '') fail('bad-envelope', 'the first version of an epoch must have parentHash ""');
  }
  if (e.confirmed !== undefined) {
    if (!isGidList(e.confirmed)) fail('bad-envelope', 'confirmed must be an array of gids');
  }

  /** @type {Envelope} */
  const envelope = {
    schema: e.schema,
    v: e.v,
    parent: e.parent,
    parentHash: e.parentHash,
    epoch: e.epoch,
    dev: e.dev,
    ts: e.ts,
    comp: /** @type {Comp} */ (e.comp),
    enc: /** @type {Enc} */ (e.enc),
  };
  if (e.enc === 'aes-gcm') envelope.iv = /** @type {string} */ (e.iv);
  envelope.hash = e.hash;
  if (newEpoch) envelope.newEpoch = newEpoch;
  if (e.confirmed !== undefined) envelope.confirmed = [.../** @type {string[]} */ (e.confirmed)];
  envelope.data = e.data;
  return envelope;
}

/**
 * Reverses the encoding steps, checks `hash` against the plaintext, then
 * parses and validates the tree. Throws a {@link FormatError}; throws a
 * `TypeError` when the envelope is encrypted and no cipher is given.
 * @param {Envelope} envelope
 * @param {Cipher} [cipher] Required when `envelope.enc` is `aes-gcm`.
 * @returns {Promise<Tree>}
 */
export async function decodeEnvelope(envelope, cipher) {
  if (!COMPRESSIONS.includes(envelope.comp)) fail('unknown-comp', `unknown comp ${JSON.stringify(envelope.comp)}`);
  if (!ENCRYPTIONS.includes(envelope.enc)) fail('unknown-enc', `unknown enc ${JSON.stringify(envelope.enc)}`);
  let payload = fromBase64(envelope.data);
  if (envelope.enc === 'aes-gcm') {
    if (!cipher) throw new TypeError('envelope is encrypted: a cipher is required');
    const iv = fromBase64(/** @type {string} */ (envelope.iv));
    try {
      payload = await cipher.open(iv, payload);
    } catch {
      fail('decrypt-failed', 'decryption failed: wrong key, or data bound to another version, prefix or epoch');
    }
  }
  const plain = envelope.comp === 'gzip' ? await gunzip(payload) : payload;
  if ((await sha256Hex(plain)) !== envelope.hash) fail('hash-mismatch', 'plaintext hash does not match envelope hash');
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    fail('bad-json', 'snapshot plaintext is not valid UTF-8 JSON');
  }
  return validateTree(value);
}

/**
 * Serializes an envelope as JSON in canonical field order.
 * @param {Envelope} envelope
 * @returns {string}
 */
export function serializeEnvelope(envelope) {
  const e = envelope;
  /** @type {Record<string, unknown>} */
  const out = {
    schema: e.schema, v: e.v, parent: e.parent, parentHash: e.parentHash, epoch: e.epoch,
    dev: e.dev, ts: e.ts, comp: e.comp, enc: e.enc,
  };
  if (e.iv !== undefined) out.iv = e.iv;
  out.hash = e.hash;
  if (e.newEpoch !== undefined) out.newEpoch = pickEpochParams(/** @type {Record<string, unknown>} */ (e.newEpoch)) ?? e.newEpoch;
  if (e.confirmed !== undefined) out.confirmed = e.confirmed;
  out.data = e.data;
  return JSON.stringify(out);
}

/**
 * Builds meta for a new profile or a won epoch change. Throws a `TypeError`
 * when `kdf` / `check` do not match `enc`.
 * @param {{epoch: string, enc: Enc, kdf?: KdfParams, check?: Check}} fields
 * @returns {Meta}
 */
export function buildMeta(fields) {
  const { epoch, enc, kdf, check } = fields;
  if (!isEpoch(epoch)) throw new TypeError('epoch must be a non-empty string without "|"');
  if (enc === 'none' && (kdf || check)) throw new TypeError('kdf and check are only for enc "aes-gcm"');
  const params = pickEpochParams({ enc, kdf, check });
  if (!params) throw new TypeError(`enc ${JSON.stringify(enc)} needs matching kdf and check`);
  return { app: APP, schema: SCHEMA, epoch, ...params };
}

/**
 * Parses meta JSON without throwing. A nil GET (null) or any non-string is
 * reported as `foreign`: callers handle an absent meta before parsing.
 * @param {string | null} json
 * @returns {MetaParse}
 */
export function parseMeta(json) {
  if (typeof json !== 'string') return { state: 'foreign' };
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return { state: 'foreign' };
  }
  if (!isPlainObject(value) || value.app !== APP) return { state: 'foreign' };
  if (!Number.isInteger(value.schema) || typeof value.epoch !== 'string') return { state: 'foreign' };
  const schema = /** @type {number} */ (value.schema);
  if (schema !== SCHEMA) return { state: 'update-needed', schema };
  if (!isEpoch(value.epoch)) return { state: 'foreign' };
  const params = pickEpochParams(value);
  if (!params) return { state: 'foreign' };
  return { state: 'ok', meta: { app: APP, schema: SCHEMA, epoch: value.epoch, ...params } };
}

/**
 * Serializes meta as JSON in canonical field order.
 * @param {Meta} meta
 * @returns {string}
 */
export function serializeMeta(meta) {
  return JSON.stringify(buildMeta(meta));
}

/**
 * Parses a device entry; returns null when it is not valid JSON of the shape.
 * Unknown fields are dropped.
 * @param {string} json
 * @returns {DeviceEntry | null}
 */
export function parseDeviceEntry(json) {
  if (typeof json !== 'string') return null;
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isPlainObject(value) || typeof value.name !== 'string' || typeof value.kind !== 'string') return null;
  const lc = value.lastCommit;
  if (lc === null || lc === undefined) return { name: value.name, kind: value.kind, lastCommit: null };
  if (!isPlainObject(lc) || !isVersion(lc.v) || !Number.isSafeInteger(lc.ts)) return null;
  return { name: value.name, kind: value.kind, lastCommit: { v: lc.v, ts: /** @type {number} */ (lc.ts) } };
}

/**
 * Serializes a device entry as JSON.
 * @param {DeviceEntry} entry
 * @returns {string}
 */
export function serializeDeviceEntry(entry) {
  const lastCommit = entry.lastCommit ? { v: entry.lastCommit.v, ts: entry.lastCommit.ts } : null;
  return JSON.stringify({ name: entry.name, kind: entry.kind, lastCommit });
}
