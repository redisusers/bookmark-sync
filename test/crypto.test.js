import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  FormatError, decodeEnvelope, encodeEnvelope, emptyTree, fromBase64, parseEnvelope, parseMeta, serializeEnvelope,
  toBase64,
} from '../src/core/codec.js';
import {
  CHECK_PLAINTEXT, DEFAULT_ITER, IV_BYTES, KDF_ALG, KEY_DB_NAME, MIN_ITER, SALT_BYTES, checkAad, decrypt, deleteKey,
  deriveKey, encrypt, isAcceptableKdf, loadKey, makeCheck, newKdfParams, saveKey, snapshotAad, snapshotCipher,
  verifyCheck,
} from '../src/core/crypto.js';

const fixture = (name) => readFileSync(new URL(`fixtures/format/${name}`, import.meta.url), 'utf8');
const PARAMS = JSON.parse(fixture('params.json'));
const PREFIX = 'bookmarks:';
const EPOCH = '3f1c9a52-7d4e-4b8a-9c61-2e5f0a7b8d94';
const OTHER_EPOCH = 'c0ffee00-0000-4000-8000-000000000000';
const fastKdf = () => ({ ...newKdfParams(), iter: MIN_ITER });

let key;
let otherKey;
beforeAll(async () => {
  const kdf = fastKdf();
  key = await deriveKey('pass one', kdf);
  otherKey = await deriveKey('pass two', kdf);
});

function tree() {
  const t = emptyTree();
  t.roots.toolbar.push({ g: 'node000000000001', t: 'b', n: 'A', u: 'https://a.example/' });
  return t;
}

describe('KDF parameters', () => {
  it('newKdfParams uses PBKDF2-SHA256, 600,000 iterations and a fresh 16-byte salt', () => {
    const a = newKdfParams();
    const b = newKdfParams();
    expect(a).toMatchObject({ alg: KDF_ALG, iter: DEFAULT_ITER });
    expect(DEFAULT_ITER).toBe(600_000);
    expect(fromBase64(a.salt)).toHaveLength(SALT_BYTES);
    expect(a.salt).not.toBe(b.salt);
    expect(isAcceptableKdf(a)).toBe(true);
  });

  const salt = toBase64(new Uint8Array(16));
  const rejected = [
    ['null', null],
    ['a string', 'PBKDF2'],
    ['another alg', { alg: 'PBKDF2-SHA1', iter: DEFAULT_ITER, salt }],
    ['iter below the minimum', { alg: KDF_ALG, iter: MIN_ITER - 1, salt }],
    ['a fractional iter', { alg: KDF_ALG, iter: 100000.5, salt }],
    ['a string iter', { alg: KDF_ALG, iter: '600000', salt }],
    ['a short salt', { alg: KDF_ALG, iter: DEFAULT_ITER, salt: toBase64(new Uint8Array(8)) }],
    ['a non-base64 salt', { alg: KDF_ALG, iter: DEFAULT_ITER, salt: '***' }],
    ['a missing salt', { alg: KDF_ALG, iter: DEFAULT_ITER }],
  ];
  for (const [label, kdf] of rejected) {
    it(`refuses ${label}`, async () => {
      expect(isAcceptableKdf(kdf)).toBe(false);
      await expect(deriveKey('x', kdf)).rejects.toThrow(RangeError);
    });
  }

  it('accepts exactly the minimum', () => {
    expect(isAcceptableKdf({ alg: KDF_ALG, iter: MIN_ITER, salt })).toBe(true);
  });

  it('derives a non-extractable AES-GCM-256 key equal to node PBKDF2', async () => {
    expect(key.extractable).toBe(false);
    expect(key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect([...key.usages].sort()).toEqual(['decrypt', 'encrypt']);
    // Same key as node's PBKDF2: node encrypts, Web Crypto decrypts.
    const kdf = fastKdf();
    const raw = pbkdf2Sync('pässphrase', Buffer.from(kdf.salt, 'base64'), kdf.iter, 32, 'sha256');
    const derived = await deriveKey('pässphrase', kdf);
    const { iv, ct } = await encrypt(derived, new TextEncoder().encode('hi'), 'aad');
    const d = createDecipheriv('aes-256-gcm', raw, iv);
    d.setAAD(Buffer.from('aad'));
    d.setAuthTag(Buffer.from(ct.subarray(ct.length - 16)));
    expect(Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString()).toBe('hi');
  });
});

describe('AAD', () => {
  it('formats snapshot and check AAD', () => {
    expect(snapshotAad('bookmarks:', EPOCH, 42)).toBe(`bookmark-sync|bookmarks:|${EPOCH}|42`);
    expect(checkAad('{bookmarks}:', EPOCH)).toBe(`bookmark-sync|{bookmarks}:|${EPOCH}|check`);
  });

  it('refuses versions below 1, invalid prefixes and epochs with the separator', () => {
    expect(() => snapshotAad(PREFIX, EPOCH, 0)).toThrow(RangeError);
    expect(() => snapshotAad(PREFIX, EPOCH, 1.5)).toThrow(RangeError);
    expect(() => snapshotAad('a|b', EPOCH, 1)).toThrow();
    expect(() => snapshotAad('', EPOCH, 1)).toThrow();
    expect(() => checkAad(PREFIX, 'x|y')).toThrow(TypeError);
    expect(() => checkAad(PREFIX, '')).toThrow(TypeError);
  });
});

describe('AES-GCM', () => {
  it('round-trips with a fresh 12-byte IV and a 16-byte tag', async () => {
    const plain = new TextEncoder().encode('hello');
    const a = await encrypt(key, plain, 'aad');
    const b = await encrypt(key, plain, 'aad');
    expect(a.iv).toHaveLength(IV_BYTES);
    expect(a.ct).toHaveLength(plain.length + 16);
    expect(toBase64(a.iv)).not.toBe(toBase64(b.iv));
    expect(new TextDecoder().decode(await decrypt(key, a.iv, a.ct, 'aad'))).toBe('hello');
  });

  it('rejects a wrong key, a wrong AAD, a tampered ciphertext and a bad IV length', async () => {
    const { iv, ct } = await encrypt(key, new Uint8Array([1, 2, 3]), 'aad');
    await expect(decrypt(otherKey, iv, ct, 'aad')).rejects.toThrow();
    await expect(decrypt(key, iv, ct, 'aae')).rejects.toThrow();
    const tampered = ct.slice();
    tampered[0] ^= 1;
    await expect(decrypt(key, iv, tampered, 'aad')).rejects.toThrow();
    await expect(decrypt(key, new Uint8Array(16), ct, 'aad')).rejects.toThrow(TypeError);
  });
});

describe('check', () => {
  it('verifies with the right key, prefix and epoch only', async () => {
    const check = await makeCheck(key, PREFIX, EPOCH);
    expect(fromBase64(check.iv)).toHaveLength(12);
    expect(fromBase64(check.ct)).toHaveLength(CHECK_PLAINTEXT.length + 16);
    expect(await verifyCheck(key, PREFIX, EPOCH, check)).toBe(true);
    expect(await verifyCheck(otherKey, PREFIX, EPOCH, check)).toBe(false);
    expect(await verifyCheck(key, 'other:', EPOCH, check)).toBe(false);
    expect(await verifyCheck(key, PREFIX, OTHER_EPOCH, check)).toBe(false);
  });

  it('returns false for a malformed check or another plaintext', async () => {
    expect(await verifyCheck(key, PREFIX, EPOCH, { iv: 'x', ct: 'y' })).toBe(false);
    expect(await verifyCheck(key, PREFIX, EPOCH, { iv: toBase64(new Uint8Array(16)), ct: '' })).toBe(false);
    const { iv, ct } = await encrypt(key, new TextEncoder().encode('something else'), checkAad(PREFIX, EPOCH));
    expect(await verifyCheck(key, PREFIX, EPOCH, { iv: toBase64(iv), ct: toBase64(ct) })).toBe(false);
  });
});

describe('encrypted snapshots', () => {
  const encode = (k, v, prefix = PREFIX, epoch = EPOCH) => encodeEnvelope({
    tree: tree(), v, parentHash: '', epoch, dev: 'devA', ts: 1, enc: 'aes-gcm', cipher: snapshotCipher(k, prefix, epoch, v),
  });

  it('round-trips through JSON', async () => {
    const env = await encode(key, 7);
    const back = parseEnvelope(serializeEnvelope(env), 7);
    expect(await decodeEnvelope(back, snapshotCipher(key, PREFIX, EPOCH, 7))).toEqual(tree());
  });

  it('refuses a wrong passphrase', async () => {
    const env = await encode(key, 7);
    await expect(decodeEnvelope(env, snapshotCipher(otherKey, PREFIX, EPOCH, 7))).rejects.toMatchObject({ code: 'decrypt-failed' });
  });

  it('refuses a replay under another version, prefix or epoch (AAD mismatch)', async () => {
    const env = await encode(key, 7);
    for (const cipher of [
      snapshotCipher(key, PREFIX, EPOCH, 8),
      snapshotCipher(key, 'bookmarks:work:', EPOCH, 7),
      snapshotCipher(key, PREFIX, OTHER_EPOCH, 7),
    ]) {
      await expect(decodeEnvelope(env, cipher)).rejects.toBeInstanceOf(FormatError);
      await expect(decodeEnvelope(env, cipher)).rejects.toMatchObject({ code: 'decrypt-failed' });
    }
  });
});

describe('encrypted format fixture', () => {
  it('matches the published parameters', () => {
    expect(PARAMS).toEqual({ passphrase: expect.any(String), prefix: PREFIX, epoch: EPOCH });
  });

  it('verifies the meta check and decodes the envelope with src/core alone', async () => {
    const meta = parseMeta(fixture('meta-encrypted.json'));
    expect(meta.state).toBe('ok');
    expect(isAcceptableKdf(meta.meta.kdf)).toBe(true);
    const k = await deriveKey(PARAMS.passphrase, meta.meta.kdf);
    expect(await verifyCheck(k, PARAMS.prefix, PARAMS.epoch, meta.meta.check)).toBe(true);
    expect(await verifyCheck(key, PARAMS.prefix, PARAMS.epoch, meta.meta.check)).toBe(false);

    const env = parseEnvelope(fixture('envelope-encrypted.json'), 1);
    expect(env.newEpoch).toEqual({ enc: 'aes-gcm', kdf: meta.meta.kdf, check: meta.meta.check });
    const decoded = await decodeEnvelope(env, snapshotCipher(k, PARAMS.prefix, PARAMS.epoch, 1));
    expect(decoded).toEqual(JSON.parse(fixture('tree.json')));
    expect(env.hash).toBe(fixture('tree.sha256').trim());
  });

  it('refuses the fixture with the wrong passphrase', async () => {
    const meta = parseMeta(fixture('meta-encrypted.json'));
    const wrong = await deriveKey('wrong passphrase', meta.meta.kdf);
    const env = parseEnvelope(fixture('envelope-encrypted.json'), 1);
    await expect(decodeEnvelope(env, snapshotCipher(wrong, PARAMS.prefix, PARAMS.epoch, 1))).rejects.toMatchObject({ code: 'decrypt-failed' });
  });
});

describe('IndexedDB key storage', () => {
  it('saves, loads and deletes a non-extractable key in an injected factory', async () => {
    const idb = new IDBFactory();
    expect(await loadKey('scope-a', idb)).toBeNull();
    await saveKey('scope-a', key, idb);
    await saveKey('scope-b', otherKey, idb);
    const loaded = await loadKey('scope-a', idb);
    expect(loaded).toBeInstanceOf(CryptoKey);
    expect(loaded.extractable).toBe(false);
    // The loaded key still decrypts what the original encrypted.
    const { iv, ct } = await encrypt(key, new Uint8Array([9]), 'a');
    expect(Array.from(await decrypt(loaded, iv, ct, 'a'))).toEqual([9]);
    await deleteKey('scope-a', idb);
    expect(await loadKey('scope-a', idb)).toBeNull();
    expect(await loadKey('scope-b', idb)).not.toBeNull();
    const dbs = await idb.databases();
    expect(dbs.map((d) => d.name)).toEqual([KEY_DB_NAME]);
  });

  it('overwrites a key saved under the same scope', async () => {
    const idb = new IDBFactory();
    await saveKey('s', key, idb);
    await saveKey('s', otherKey, idb);
    const { iv, ct } = await encrypt(otherKey, new Uint8Array([1]), 'a');
    expect(Array.from(await decrypt(await loadKey('s', idb), iv, ct, 'a'))).toEqual([1]);
  });

  it('refuses an extractable key', async () => {
    const extractable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    await expect(saveKey('s', extractable, new IDBFactory())).rejects.toThrow(TypeError);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('defaults to globalThis.indexedDB', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    await saveKey('g', key);
    expect(await loadKey('g')).toBeInstanceOf(CryptoKey);
    await deleteKey('g');
    expect(await loadKey('g')).toBeNull();
  });

  it('fails clearly when IndexedDB is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(loadKey('s')).rejects.toThrow('IndexedDB is not available');
  });
});
