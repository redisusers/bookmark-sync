import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  APP, FormatError, GID_RE, ROOT_KEYS, SCHEMA, buildMeta, canonicalBytes, canonicalJson, countNodes,
  decodeEnvelope, emptyTree, encodeEnvelope, fromBase64, gunzip, gzip, hashTree, indexTree, newEpochId, newGid,
  parseDeviceEntry, parseEnvelope, parseMeta, randomBytes, serializeDeviceEntry, serializeEnvelope, serializeMeta,
  sha256Hex, toBase64, validateTree,
} from '../src/core/codec.js';

const fixture = (name) => readFileSync(new URL(`fixtures/format/${name}`, import.meta.url), 'utf8');
const fixtureTree = () => JSON.parse(fixture('tree.json'));
const FIXTURE_HASH = fixture('tree.sha256').trim();
const HASH_A = 'a'.repeat(64);
const EPOCH = 'b6a0f0d2-3c4e-4f1a-9b7d-5e8c2a1f0d34';

// Asserts that a sync or async call throws a FormatError with `code`.
async function expectFormatError(fn, code) {
  let error;
  try {
    await fn();
  } catch (e) {
    error = e;
  }
  expect(error, `expected FormatError ${code}`).toBeInstanceOf(FormatError);
  expect(error.code).toBe(code);
}

const bm = (g, n = 'x', u = 'https://example.com/') => ({ g, t: 'b', n, u });
const folder = (g, c = [], n = 'F') => ({ g, t: 'f', n, c });
const sep = (g) => ({ g, t: 's', n: '' });
const gid = (i) => `node${String(i).padStart(12, '0')}`;

function smallTree() {
  const tree = emptyTree();
  tree.roots.toolbar.push(bm(gid(1)), folder(gid(2), [bm(gid(3)), sep(gid(4))]));
  tree.roots.other.push(folder(gid(5)));
  return tree;
}

function envelopeJson(overrides = {}) {
  const base = JSON.parse(fixture('envelope-gzip.json'));
  return JSON.stringify({ ...base, ...overrides });
}

describe('format fixtures', () => {
  it('canonical bytes and hash of the fixture tree match the committed files', async () => {
    const tree = fixtureTree();
    expect(canonicalJson(tree)).toBe(fixture('tree.canonical.txt'));
    const bytes = canonicalBytes(tree);
    expect(Buffer.from(bytes).equals(Buffer.from(fixture('tree.canonical.txt'), 'utf8'))).toBe(true);
    expect(await hashTree(tree)).toBe(FIXTURE_HASH);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(FIXTURE_HASH);
  });

  it('escapes a lone surrogate as lowercase \\udxxx and keeps non-BMP characters literal', () => {
    const text = canonicalJson(fixtureTree());
    expect(text).toContain('lone \\udc00 surrogate, pair \u{1F600}');
    expect(text).toContain('Café 日本 \u{1F600}');
    expect(text).toContain('ctl \\u0001 ls  ');
    expect(text).not.toMatch(/\s(?=[{}[\],:])/);
  });

  it('decodes the gzip envelope with src/core alone', async () => {
    const env = parseEnvelope(fixture('envelope-gzip.json'), 3);
    expect(env.confirmed).toEqual(['folderEmpty00001']);
    const tree = await decodeEnvelope(env);
    expect(tree).toEqual(fixtureTree());
  });

  it('decodes the comp "none" envelope, whose data is base64 of the canonical bytes', async () => {
    const env = parseEnvelope(fixture('envelope-none.json'), 1);
    expect(Buffer.from(env.data, 'base64').toString('utf8')).toBe(fixture('tree.canonical.txt'));
    expect(env.newEpoch).toEqual({ enc: 'none' });
    expect(await decodeEnvelope(env)).toEqual(fixtureTree());
  });

  it('re-serializes fixture envelopes, meta and device entries byte for byte', () => {
    for (const [name, v] of [['envelope-gzip.json', 3], ['envelope-none.json', 1], ['envelope-encrypted.json', 1]]) {
      expect(serializeEnvelope(parseEnvelope(fixture(name), v))).toBe(fixture(name));
    }
    for (const name of ['meta-plain.json', 'meta-encrypted.json']) {
      const parsed = parseMeta(fixture(name));
      expect(parsed.state).toBe('ok');
      expect(serializeMeta(parsed.meta)).toBe(fixture(name));
    }
    expect(serializeDeviceEntry(parseDeviceEntry(fixture('device-entry.json')))).toBe(fixture('device-entry.json'));
  });

  it('an encoded envelope matches what node:zlib and node:crypto produce', async () => {
    const tree = fixtureTree();
    const env = await encodeEnvelope({ tree, v: 3, parentHash: HASH_A, epoch: EPOCH, dev: 'd', ts: 1, enc: 'none' });
    expect(env.hash).toBe(FIXTURE_HASH);
    expect(gunzipSync(Buffer.from(env.data, 'base64')).toString('utf8')).toBe(fixture('tree.canonical.txt'));
  });
});

describe('canonical JSON', () => {
  it('uses canonical field order whatever the input order', () => {
    const tree = { roots: { mobile: [], other: [], menu: [], toolbar: [{ u: 'https://a/', n: 'A', t: 'b', g: gid(1) }] }, schema: 1 };
    expect(canonicalJson(tree)).toBe(
      `{"schema":1,"roots":{"toolbar":[{"g":"${gid(1)}","t":"b","n":"A","u":"https://a/"}],"menu":[],"other":[],"mobile":[]}}`,
    );
  });

  it('writes c on empty folders and only g, t, n on separators', () => {
    const tree = emptyTree();
    tree.roots.menu.push(folder(gid(1)), sep(gid(2)));
    expect(canonicalJson(tree)).toContain(`{"g":"${gid(1)}","t":"f","n":"F","c":[]},{"g":"${gid(2)}","t":"s","n":""}`);
  });

  it('throws on an unknown node type', () => {
    const tree = emptyTree();
    tree.roots.menu.push({ g: gid(1), t: 'x', n: '' });
    expect(() => canonicalJson(tree)).toThrow(TypeError);
  });

  it('emptyTree has the four roots in order', () => {
    expect(Object.keys(emptyTree().roots)).toEqual([...ROOT_KEYS]);
    expect(canonicalJson(emptyTree())).toBe('{"schema":1,"roots":{"toolbar":[],"menu":[],"other":[],"mobile":[]}}');
  });
});

describe('bytes helpers', () => {
  it('sha256Hex matches node:crypto', async () => {
    const bytes = new TextEncoder().encode('abc');
    expect(await sha256Hex(bytes)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('gzip round-trips and node:zlib reads it', async () => {
    const bytes = randomBytes(5000);
    const gz = await gzip(bytes);
    expect(Buffer.from(gunzipSync(gz)).equals(Buffer.from(bytes))).toBe(true);
    expect(Buffer.from(await gunzip(gz)).equals(Buffer.from(bytes))).toBe(true);
  });

  it('gunzip accepts a gzip stream from another implementation', async () => {
    const other = gzipSync(Buffer.from('hello'), { level: 1 });
    expect(new TextDecoder().decode(await gunzip(new Uint8Array(other)))).toBe('hello');
  });

  it('gunzip rejects corrupt data with a FormatError', async () => {
    await expectFormatError(() => gunzip(new Uint8Array([1, 2, 3, 4])), 'bad-envelope');
    const gz = gzipSync(Buffer.from('hello world hello world'));
    await expectFormatError(() => gunzip(new Uint8Array(gz.subarray(0, gz.length - 6))), 'bad-envelope');
  });

  it('base64 matches node for all lengths and large inputs', () => {
    for (let n = 0; n < 8; n++) {
      const bytes = randomBytes(n);
      const text = toBase64(bytes);
      expect(text).toBe(Buffer.from(bytes).toString('base64'));
      expect(Array.from(fromBase64(text))).toEqual(Array.from(bytes));
    }
    const big = randomBytes(1_200_000);
    const text = toBase64(big);
    expect(text).toBe(Buffer.from(big).toString('base64'));
    expect(Buffer.from(fromBase64(text)).equals(Buffer.from(big))).toBe(true);
  });

  it('fromBase64 is strict: padding required, no base64url, no whitespace', () => {
    for (const bad of ['QQ', 'QQ=', 'Q===', 'ab-_', 'QQ==\n', ' QQ==', 'QQ==QQ==', '@@@@']) {
      expect(() => fromBase64(bad), bad).toThrow(FormatError);
    }
    expect(fromBase64('')).toEqual(new Uint8Array(0));
  });

  it('newGid is 16 base64url characters and random', () => {
    const gids = new Set(Array.from({ length: 500 }, newGid));
    expect(gids.size).toBe(500);
    for (const g of gids) expect(g).toMatch(GID_RE);
  });

  it('newEpochId is a lowercase RFC 4122 UUID', () => {
    expect(newEpochId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('validateTree', () => {
  it('accepts valid trees and returns the same object', () => {
    const tree = fixtureTree();
    expect(validateTree(tree)).toBe(tree);
    expect(validateTree(emptyTree())).toEqual(emptyTree());
  });

  const cases = [
    ['not an object', () => null],
    ['an array', () => []],
    ['an extra top-level field', () => ({ ...emptyTree(), extra: 1 })],
    ['a missing root', () => ({ schema: 1, roots: { toolbar: [], menu: [], other: [] } })],
    ['an extra root', () => ({ schema: 1, roots: { ...emptyTree().roots, unfiled: [] } })],
    ['roots out of order', () => ({ schema: 1, roots: { menu: [], toolbar: [], other: [], mobile: [] } })],
    ['a root that is not an array', () => ({ schema: 1, roots: { ...emptyTree().roots, menu: {} } })],
    ['a node that is not an object', () => withNode('x')],
    ['an unknown type', () => withNode({ g: gid(1), t: 'q', n: '' })],
    ['a bookmark without u', () => withNode({ g: gid(1), t: 'b', n: 'a' })],
    ['a bookmark with c', () => withNode({ ...bm(gid(1)), c: [] })],
    ['a folder without c', () => withNode({ g: gid(1), t: 'f', n: 'a' })],
    ['a folder with u', () => withNode({ ...folder(gid(1)), u: 'https://a/' })],
    ['a separator with a title', () => withNode({ g: gid(1), t: 's', n: '-' })],
    ['a separator with u', () => withNode({ ...sep(gid(1)), u: '' })],
    ['a non-string title', () => withNode({ ...bm(gid(1)), n: 3 })],
    ['a null title', () => withNode({ ...bm(gid(1)), n: null })],
    ['a non-string url', () => withNode({ ...bm(gid(1)), u: null })],
    ['children not an array', () => withNode({ ...folder(gid(1)), c: {} })],
    ['a short gid', () => withNode(bm('abc'))],
    ['a gid with a bad character', () => withNode(bm('node00000000000+'))],
    ['a root name as gid', () => withNode(bm('toolbar'))],
    ['a duplicate gid', () => withNode(bm(gid(1)), folder(gid(2), [bm(gid(1))]))],
    ['a deep invalid node', () => withNode(folder(gid(1), [folder(gid(2), [{ g: gid(3), t: 'b', n: '' }])]))],
  ];
  function withNode(...nodes) {
    const tree = emptyTree();
    tree.roots.other.push(...nodes);
    return tree;
  }
  for (const [label, make] of cases) {
    it(`rejects ${label}`, async () => {
      await expectFormatError(() => validateTree(make()), 'bad-tree');
    });
  }

  it('rejects an unknown tree schema as unknown-schema', async () => {
    await expectFormatError(() => validateTree({ ...emptyTree(), schema: 2 }), 'unknown-schema');
  });

  it('handles very deep trees without overflowing the stack', () => {
    const tree = emptyTree();
    let parent = tree.roots.other;
    for (let i = 0; i < 20_000; i++) {
      const f = folder(gid(i));
      parent.push(f);
      parent = f.c;
    }
    expect(() => validateTree(tree)).not.toThrow();
    const text = canonicalJson(tree);
    expect(canonicalJson(validateTree(JSON.parse(text)))).toBe(text);
    expect(countNodes(tree)).toBe(20_000);
    expect(indexTree(tree).get(gid(19_999))).toMatchObject({ parent: gid(19_998), index: 0 });
  });
});

it('handles a very wide folder', () => {
  const tree = emptyTree();
  const wide = folder(gid(0));
  for (let i = 1; i <= 300_000; i++) wide.c.push(bm(gid(i)));
  tree.roots.toolbar.push(wide);
  expect(() => validateTree(tree)).not.toThrow();
  expect(countNodes(tree)).toBe(300_001);
});

describe('indexTree and countNodes', () => {
  it('indexes every node with parent and index', () => {
    const tree = smallTree();
    const index = indexTree(tree);
    expect(index.size).toBe(5);
    expect(index.get(gid(1))).toEqual({ node: tree.roots.toolbar[0], parent: 'toolbar', index: 0 });
    expect(index.get(gid(4))).toMatchObject({ parent: gid(2), index: 1 });
    expect(index.get(gid(5))).toMatchObject({ parent: 'other', index: 0 });
    expect(countNodes(tree)).toBe(5);
    expect(countNodes(emptyTree())).toBe(0);
  });
});

describe('envelopes', () => {
  const input = (overrides = {}) => ({
    tree: smallTree(), v: 5, parentHash: HASH_A, epoch: EPOCH, dev: 'devA', ts: 1234, enc: 'none', ...overrides,
  });

  it('encodes in canonical field order and round-trips', async () => {
    const env = await encodeEnvelope(input({ confirmed: [gid(5)] }));
    expect(Object.keys(env)).toEqual(['schema', 'v', 'parent', 'parentHash', 'epoch', 'dev', 'ts', 'comp', 'enc', 'hash', 'confirmed', 'data']);
    expect(env).toMatchObject({ schema: SCHEMA, v: 5, parent: 4, comp: 'gzip', enc: 'none' });
    expect(env.hash).toBe(await hashTree(smallTree()));
    const json = serializeEnvelope(env);
    expect(Object.keys(JSON.parse(json))).toEqual(Object.keys(env));
    const back = parseEnvelope(json, 5);
    expect(back).toEqual(env);
    expect(await decodeEnvelope(back)).toEqual(smallTree());
  });

  it('encodes comp "none" as base64 of the canonical bytes', async () => {
    const env = await encodeEnvelope(input({ comp: 'none' }));
    expect(Buffer.from(env.data, 'base64').toString('utf8')).toBe(canonicalJson(smallTree()));
  });

  it('carries newEpoch only with parentHash ""', async () => {
    const env = await encodeEnvelope(input({ parentHash: '', newEpoch: { enc: 'none' } }));
    expect(env.newEpoch).toEqual({ enc: 'none' });
    await expect(encodeEnvelope(input({ newEpoch: { enc: 'none' } }))).rejects.toThrow(TypeError);
    await expect(encodeEnvelope(input({ parentHash: '', newEpoch: { enc: 'aes-gcm' } }))).rejects.toThrow(TypeError);
  });

  it('omits an empty confirmed list', async () => {
    const env = await encodeEnvelope(input({ confirmed: [] }));
    expect(env).not.toHaveProperty('confirmed');
  });

  it('refuses writer fields that readers would reject', async () => {
    for (const bad of [{ epoch: '' }, { epoch: 'a|b' }, { dev: 1 }, { ts: 1.5 }, { ts: '1' }, { confirmed: ['x'] }]) {
      await expect(encodeEnvelope(input(bad)), JSON.stringify(bad)).rejects.toThrow(TypeError);
    }
  });

  it('refuses bad writer input', async () => {
    await expect(encodeEnvelope(input({ v: 0 }))).rejects.toThrow(RangeError);
    await expect(encodeEnvelope(input({ v: 1.5 }))).rejects.toThrow(RangeError);
    await expect(encodeEnvelope(input({ comp: 'br' }))).rejects.toThrow(TypeError);
    await expect(encodeEnvelope(input({ enc: 'rot13' }))).rejects.toThrow(TypeError);
    await expect(encodeEnvelope(input({ enc: 'aes-gcm' }))).rejects.toThrow(TypeError);
    await expect(encodeEnvelope(input({ parentHash: 'ABC' }))).rejects.toThrow(TypeError);
    const bad = smallTree();
    bad.roots.menu.push(bm(gid(1)));
    await expect(encodeEnvelope(input({ tree: bad }))).rejects.toThrow(FormatError);
  });

  it('seals through the cipher and records iv', async () => {
    const calls = [];
    const cipher = {
      seal: async (plain) => {
        calls.push(plain);
        return { iv: new Uint8Array(12).fill(7), ct: plain.map((b) => b ^ 0x5a) };
      },
      open: async (iv, ct) => ct.map((b) => b ^ 0x5a),
    };
    const env = await encodeEnvelope(input({ enc: 'aes-gcm', cipher }));
    expect(env.iv).toBe(toBase64(new Uint8Array(12).fill(7)));
    expect(Object.keys(env).indexOf('iv')).toBe(Object.keys(env).indexOf('enc') + 1);
    // Compression happens before encryption.
    expect(gunzipSync(Buffer.from(calls[0])).toString('utf8')).toBe(canonicalJson(smallTree()));
    expect(await decodeEnvelope(parseEnvelope(serializeEnvelope(env), 5), cipher)).toEqual(smallTree());
    await expect(decodeEnvelope(env)).rejects.toThrow(TypeError);
  });

  it('maps a failing cipher.open to decrypt-failed', async () => {
    const cipher = { seal: async (p) => ({ iv: new Uint8Array(12), ct: p }), open: async () => { throw new Error('tag'); } };
    const env = await encodeEnvelope(input({ enc: 'aes-gcm', cipher }));
    await expectFormatError(() => decodeEnvelope(env, cipher), 'decrypt-failed');
  });

  it('rejects a hash mismatch', async () => {
    const env = await encodeEnvelope(input());
    await expectFormatError(() => decodeEnvelope({ ...env, hash: HASH_A }), 'hash-mismatch');
  });

  it('rejects plaintext that is not UTF-8 JSON, after the hash check', async () => {
    const notUtf8 = new Uint8Array([0xff, 0xfe]);
    const notJson = new TextEncoder().encode('{nope');
    for (const plain of [notUtf8, notJson]) {
      const env = { ...(await encodeEnvelope(input({ comp: 'none' }))), data: toBase64(plain), hash: await sha256Hex(plain) };
      await expectFormatError(() => decodeEnvelope(env), 'bad-json');
    }
  });

  it('rejects a valid-hash plaintext whose tree breaks validation', async () => {
    const plain = new TextEncoder().encode('{"schema":1,"roots":{}}');
    const env = { ...(await encodeEnvelope(input({ comp: 'none' }))), data: toBase64(plain), hash: await sha256Hex(plain) };
    await expectFormatError(() => decodeEnvelope(env), 'bad-tree');
  });

  it('rejects corrupt base64 and gzip data', async () => {
    const env = await encodeEnvelope(input());
    await expectFormatError(() => decodeEnvelope({ ...env, data: 'not base64!' }), 'bad-envelope');
    await expectFormatError(() => decodeEnvelope({ ...env, data: toBase64(new Uint8Array([1, 2, 3])) }), 'bad-envelope');
  });

  it('decodeEnvelope refuses unknown comp and enc', async () => {
    const env = await encodeEnvelope(input());
    await expectFormatError(() => decodeEnvelope({ ...env, comp: 'br' }), 'unknown-comp');
    await expectFormatError(() => decodeEnvelope({ ...env, enc: 'x' }), 'unknown-enc');
  });

  it('parseEnvelope ignores unknown fields and drops them', () => {
    const env = parseEnvelope(envelopeJson({ future: { x: 1 } }), 3);
    expect(env).not.toHaveProperty('future');
  });

  const parseCases = [
    ['bad-json', 'not JSON', () => '{'],
    ['bad-json', 'null input', () => null],
    ['bad-envelope', 'a JSON array', () => '[]'],
    ['bad-envelope', 'JSON null', () => 'null'],
    ['bad-envelope', 'a non-integer schema', () => envelopeJson({ schema: '1' })],
    ['unknown-schema', 'an unknown schema', () => envelopeJson({ schema: 2 })],
    ['unknown-schema', 'an unknown schema before other errors', () => envelopeJson({ schema: 9, comp: 'br', v: 'x' })],
    ['unknown-comp', 'an unknown comp', () => envelopeJson({ comp: 'br' })],
    ['unknown-comp', 'a missing comp', () => envelopeJson({ comp: undefined })],
    ['unknown-enc', 'an unknown enc', () => envelopeJson({ enc: 'aes-cbc' })],
    ['bad-envelope', 'v not matching the key', () => envelopeJson({ v: 4, parent: 3 })],
    ['bad-envelope', 'v of 0', () => envelopeJson({ v: 0, parent: -1 })],
    ['bad-envelope', 'a string v', () => envelopeJson({ v: '3' })],
    ['bad-envelope', 'parent not v - 1', () => envelopeJson({ parent: 1 })],
    ['bad-envelope', 'an uppercase parentHash', () => envelopeJson({ parentHash: 'A'.repeat(64) })],
    ['bad-envelope', 'a short parentHash', () => envelopeJson({ parentHash: 'abc' })],
    ['bad-envelope', 'a missing epoch', () => envelopeJson({ epoch: undefined })],
    ['bad-envelope', 'an epoch with the AAD separator', () => envelopeJson({ epoch: 'a|b' })],
    ['bad-envelope', 'a numeric dev', () => envelopeJson({ dev: 1 })],
    ['bad-envelope', 'a fractional ts', () => envelopeJson({ ts: 1.5 })],
    ['bad-envelope', 'a bad hash', () => envelopeJson({ hash: 'zz' })],
    ['bad-envelope', 'a missing data', () => envelopeJson({ data: undefined })],
    ['bad-envelope', 'iv on a plain envelope', () => envelopeJson({ iv: toBase64(new Uint8Array(12)) })],
    ['bad-envelope', 'no iv on an encrypted envelope', () => JSON.stringify({ ...JSON.parse(fixture('envelope-encrypted.json')), iv: undefined })],
    ['bad-envelope', 'a 16-byte iv', () => JSON.stringify({ ...JSON.parse(fixture('envelope-encrypted.json')), iv: toBase64(new Uint8Array(16)) })],
    ['bad-envelope', 'newEpoch with a parentHash', () => envelopeJson({ newEpoch: { enc: 'none' } })],
    ['bad-envelope', 'newEpoch with another enc', () => envelopeJson({ parentHash: '', newEpoch: { enc: 'aes-gcm', kdf: {}, check: {} } })],
    ['bad-envelope', 'newEpoch aes-gcm without kdf', () => JSON.stringify({ ...JSON.parse(fixture('envelope-encrypted.json')), newEpoch: { enc: 'aes-gcm' } })],
    ['bad-envelope', 'newEpoch that is not an object', () => envelopeJson({ parentHash: '', newEpoch: 'none' })],
    ['bad-envelope', 'confirmed with a bad gid', () => envelopeJson({ confirmed: ['x'] })],
    ['bad-envelope', 'confirmed that is not an array', () => envelopeJson({ confirmed: gid(1) })],
  ];
  for (const [code, label, make] of parseCases) {
    it(`parseEnvelope refuses ${label} (${code})`, async () => {
      await expectFormatError(() => parseEnvelope(make(), 3), code);
    });
  }
});

describe('meta', () => {
  const kdf = { alg: 'PBKDF2-SHA256', iter: 600000, salt: toBase64(new Uint8Array(16)) };
  const check = { iv: toBase64(new Uint8Array(12)), ct: toBase64(new Uint8Array(29)) };

  it('builds plain and encrypted meta in canonical order', () => {
    expect(serializeMeta(buildMeta({ epoch: EPOCH, enc: 'none' }))).toBe(
      `{"app":"bookmark-sync","schema":1,"epoch":"${EPOCH}","enc":"none"}`,
    );
    const meta = buildMeta({ check, kdf, enc: 'aes-gcm', epoch: EPOCH });
    expect(Object.keys(meta)).toEqual(['app', 'schema', 'epoch', 'enc', 'kdf', 'check']);
    expect(parseMeta(serializeMeta(meta))).toEqual({ state: 'ok', meta });
  });

  it('refuses inconsistent meta input', () => {
    expect(() => buildMeta({ epoch: EPOCH, enc: 'aes-gcm' })).toThrow(TypeError);
    expect(() => buildMeta({ epoch: EPOCH, enc: 'none', kdf })).toThrow(TypeError);
    expect(() => buildMeta({ epoch: '', enc: 'none' })).toThrow(TypeError);
    expect(() => buildMeta({ epoch: 'a|b', enc: 'none' })).toThrow(TypeError);
    expect(() => buildMeta({ epoch: EPOCH, enc: 'rot13' })).toThrow(TypeError);
  });

  it('parses fixture meta and ignores unknown fields', () => {
    const parsed = parseMeta(JSON.stringify({ ...JSON.parse(fixture('meta-plain.json')), note: 'x' }));
    expect(parsed).toEqual({ state: 'ok', meta: { app: APP, schema: 1, epoch: EPOCH, enc: 'none' } });
  });

  it('reports an unknown integer schema as update-needed', () => {
    expect(parseMeta(JSON.stringify({ app: APP, schema: 2, epoch: 'e', enc: 'whatever' }))).toEqual({ state: 'update-needed', schema: 2 });
  });

  const foreign = [
    ['null (a nil GET)', null],
    ['not JSON', 'hello'],
    ['a JSON string', '"x"'],
    ['an array', '[]'],
    ['no app marker', JSON.stringify({ schema: 1, epoch: EPOCH, enc: 'none' })],
    ['another app', JSON.stringify({ app: 'other', schema: 1, epoch: EPOCH, enc: 'none' })],
    ['a string schema', JSON.stringify({ app: APP, schema: '1', epoch: EPOCH, enc: 'none' })],
    ['no epoch', JSON.stringify({ app: APP, schema: 1, enc: 'none' })],
    ['an empty epoch', JSON.stringify({ app: APP, schema: 1, epoch: '', enc: 'none' })],
    ['an epoch with the AAD separator', JSON.stringify({ app: APP, schema: 1, epoch: 'a|b', enc: 'none' })],
    ['an unknown enc', JSON.stringify({ app: APP, schema: 1, epoch: EPOCH, enc: 'x' })],
    ['aes-gcm without kdf', JSON.stringify({ app: APP, schema: 1, epoch: EPOCH, enc: 'aes-gcm', check })],
    ['aes-gcm without check', JSON.stringify({ app: APP, schema: 1, epoch: EPOCH, enc: 'aes-gcm', kdf })],
    ['a malformed kdf', JSON.stringify({ app: APP, schema: 1, epoch: EPOCH, enc: 'aes-gcm', kdf: { ...kdf, iter: '1' }, check })],
  ];
  for (const [label, json] of foreign) {
    it(`treats ${label} as foreign`, () => {
      expect(parseMeta(json)).toEqual({ state: 'foreign' });
    });
  }
});

describe('device entries', () => {
  it('round-trips and accepts unknown kinds', () => {
    const entry = { name: 'Web', kind: 'tablet', lastCommit: null };
    expect(parseDeviceEntry(serializeDeviceEntry(entry))).toEqual(entry);
    expect(serializeDeviceEntry({ name: 'A', kind: 'chrome', lastCommit: { v: 2, ts: 5 } })).toBe(
      '{"name":"A","kind":"chrome","lastCommit":{"v":2,"ts":5}}',
    );
  });

  it('drops unknown fields and treats a missing lastCommit as null', () => {
    expect(parseDeviceEntry('{"name":"A","kind":"web","extra":1}')).toEqual({ name: 'A', kind: 'web', lastCommit: null });
  });

  for (const bad of [null, '{', '[]', '{"kind":"web"}', '{"name":"A","kind":3}', '{"name":"A","kind":"web","lastCommit":{"v":0,"ts":1}}', '{"name":"A","kind":"web","lastCommit":5}']) {
    it(`returns null for ${bad}`, () => {
      expect(parseDeviceEntry(bad)).toBeNull();
    });
  }
});
