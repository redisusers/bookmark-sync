/**
 * PBKDF2-SHA256 key derivation, AES-GCM-256, AAD strings, the passphrase
 * `check`, KDF minimums, and non-extractable key storage in IndexedDB.
 * Imports base64 and random bytes from `codec.js` (one direction only).
 * @module core/crypto
 */

import { APP, fromBase64, randomBytes, toBase64 } from './codec.js';
import { assertPrefix, formatVersion } from './keys.js';

/** @import { KdfParams, Check, Cipher } from './codec.js' */

export const KDF_ALG = 'PBKDF2-SHA256';
export const DEFAULT_ITER = 600_000;
export const MIN_ITER = 100_000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;

/** Plaintext of the passphrase check. */
export const CHECK_PLAINTEXT = 'bookmark-sync';

/** IndexedDB database that holds derived keys. */
export const KEY_DB_NAME = 'bookmark-sync-keys';


/** Object store inside {@link KEY_DB_NAME}. */
const KEY_STORE = 'keys';

/**
 * Fresh KDF parameters: `PBKDF2-SHA256`, {@link DEFAULT_ITER}, 16 random salt bytes.
 * @returns {KdfParams}
 */
export function newKdfParams() {
  return { alg: KDF_ALG, iter: DEFAULT_ITER, salt: toBase64(randomBytes(SALT_BYTES)) };
}

/**
 * True when the KDF is acceptable: alg `PBKDF2-SHA256`, integer `iter` of at
 * least {@link MIN_ITER}, salt of 16 bytes. Never throws.
 * @param {unknown} kdf
 * @returns {kdf is KdfParams}
 */
export function isAcceptableKdf(kdf) {
  if (typeof kdf !== 'object' || kdf === null) return false;
  const { alg, iter, salt } = /** @type {Record<string, unknown>} */ (kdf);
  if (alg !== KDF_ALG || !Number.isSafeInteger(iter) || /** @type {number} */ (iter) < MIN_ITER) return false;
  if (typeof salt !== 'string') return false;
  try {
    return fromBase64(salt).length === SALT_BYTES;
  } catch {
    return false;
  }
}

/**
 * Derives a non-extractable AES-GCM-256 key from the UTF-8 passphrase.
 * Throws a `RangeError` when the KDF is not acceptable.
 * @param {string} passphrase
 * @param {KdfParams} kdf
 * @returns {Promise<CryptoKey>}
 */
export async function deriveKey(passphrase, kdf) {
  if (!isAcceptableKdf(kdf)) throw new RangeError('KDF parameters are not acceptable');
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64(kdf.salt), iterations: kdf.iter },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Throws a `TypeError` when an epoch cannot appear in an AAD.
 * @param {string} epoch
 */
function assertEpoch(epoch) {
  if (typeof epoch !== 'string' || epoch === '' || epoch.includes('|')) throw new TypeError('invalid epoch for AAD');
}

/**
 * `bookmark-sync|<P>|<epoch>|<v>`, with `v` formatted by `keys.formatVersion`.
 * @param {string} prefix
 * @param {string} epoch
 * @param {number} v
 * @returns {string}
 */
export function snapshotAad(prefix, epoch, v) {
  assertPrefix(prefix);
  assertEpoch(epoch);
  return `${APP}|${prefix}|${epoch}|${formatVersion(v)}`;
}

/**
 * `bookmark-sync|<P>|<epoch>|check`.
 * @param {string} prefix
 * @param {string} epoch
 * @returns {string}
 */
export function checkAad(prefix, epoch) {
  assertPrefix(prefix);
  assertEpoch(epoch);
  return `${APP}|${prefix}|${epoch}|check`;
}

/**
 * AES-GCM encrypt with a fresh 12-byte IV. `ct` is ciphertext followed by the tag.
 * @param {CryptoKey} key
 * @param {Uint8Array} plain
 * @param {string} aad
 * @returns {Promise<{iv: Uint8Array, ct: Uint8Array}>}
 */
export async function encrypt(key, plain, aad) {
  const iv = randomBytes(IV_BYTES);
  const params = { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad), tagLength: 128 };
  const ct = new Uint8Array(await crypto.subtle.encrypt(params, key, plain));
  return { iv, ct };
}

/**
 * AES-GCM decrypt; rejects on a wrong key or AAD.
 * @param {CryptoKey} key
 * @param {Uint8Array} iv
 * @param {Uint8Array} ct
 * @param {string} aad
 * @returns {Promise<Uint8Array>}
 */
export async function decrypt(key, iv, ct, aad) {
  if (iv.length !== IV_BYTES) throw new TypeError(`iv must be ${IV_BYTES} bytes`);
  const params = { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad), tagLength: 128 };
  return new Uint8Array(await crypto.subtle.decrypt(params, key, ct));
}

/**
 * A {@link Cipher} bound to the snapshot AAD of one version.
 * @param {CryptoKey} key
 * @param {string} prefix
 * @param {string} epoch
 * @param {number} v
 * @returns {Cipher}
 */
export function snapshotCipher(key, prefix, epoch, v) {
  const aad = snapshotAad(prefix, epoch, v);
  return {
    seal: (plain) => encrypt(key, plain, aad),
    open: (iv, ct) => decrypt(key, iv, ct, aad),
  };
}

/**
 * Builds the meta / `newEpoch` passphrase check.
 * @param {CryptoKey} key
 * @param {string} prefix
 * @param {string} epoch
 * @returns {Promise<Check>}
 */
export async function makeCheck(key, prefix, epoch) {
  const { iv, ct } = await encrypt(key, new TextEncoder().encode(CHECK_PLAINTEXT), checkAad(prefix, epoch));
  return { iv: toBase64(iv), ct: toBase64(ct) };
}

/**
 * True when `check` decrypts to {@link CHECK_PLAINTEXT}; false on a wrong
 * passphrase, another prefix or epoch, or a malformed check.
 * @param {CryptoKey} key
 * @param {string} prefix
 * @param {string} epoch
 * @param {Check} check
 * @returns {Promise<boolean>}
 */
export async function verifyCheck(key, prefix, epoch, check) {
  const aad = checkAad(prefix, epoch);
  try {
    const plain = await decrypt(key, fromBase64(check.iv), fromBase64(check.ct), aad);
    return new TextDecoder().decode(plain) === CHECK_PLAINTEXT;
  } catch {
    return false;
  }
}

/**
 * Wraps an IDBRequest in a promise.
 * @template T
 * @param {IDBRequest<T>} request
 * @returns {Promise<T>}
 */
function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Opens the key database, creating its store on first use.
 * @param {IDBFactory | undefined} idb
 * @returns {Promise<IDBDatabase>}
 */
function openKeyDb(idb) {
  if (!idb) throw new Error('IndexedDB is not available');
  const request = idb.open(KEY_DB_NAME, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(KEY_STORE);
  return requestResult(request);
}

/**
 * Runs one operation in a transaction and resolves when the transaction
 * completes (so a write is durable when it returns), closing the database.
 * @template T
 * @param {IDBFactory | undefined} idb
 * @param {'readonly' | 'readwrite'} mode
 * @param {(store: IDBObjectStore) => IDBRequest<T>} op
 * @returns {Promise<T>}
 */
async function withKeyStore(idb, mode, op) {
  const db = await openKeyDb(idb);
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(KEY_STORE, mode);
      const request = op(tx.objectStore(KEY_STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error ?? request.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

/**
 * Stores a non-extractable key in IndexedDB under a scope id (endpoint,
 * prefix and epoch). Refuses an extractable key.
 * @param {string} scope
 * @param {CryptoKey} key
 * @param {IDBFactory} [idb] Defaults to `globalThis.indexedDB`; injectable for tests and other clients.
 * @returns {Promise<void>}
 */
export async function saveKey(scope, key, idb = globalThis.indexedDB) {
  if (key.extractable) throw new TypeError('refusing to store an extractable key');
  await withKeyStore(idb, 'readwrite', (store) => store.put(key, scope));
}

/**
 * Loads a stored key, or null.
 * @param {string} scope
 * @param {IDBFactory} [idb] Defaults to `globalThis.indexedDB`.
 * @returns {Promise<CryptoKey | null>}
 */
export async function loadKey(scope, idb = globalThis.indexedDB) {
  const key = await withKeyStore(idb, 'readonly', (store) => store.get(scope));
  return key ?? null;
}

/**
 * Deletes a stored key.
 * @param {string} scope
 * @param {IDBFactory} [idb] Defaults to `globalThis.indexedDB`.
 * @returns {Promise<void>}
 */
export async function deleteKey(scope, idb = globalThis.indexedDB) {
  await withKeyStore(idb, 'readwrite', (store) => store.delete(scope));
}
