// Checks the documentation against the code and against itself: the format
// examples in docs/data-format.md decode and verify with plain Web Crypto and
// zlib, the ACL lines match the protocol's allowlist, the limits table follows
// its formula, links resolve, and CI runs the agreed steps.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ALLOWED_COMMANDS } from '../src/core/protocol.js';
import { DEFAULT_PREFIX, PREFIX_RE } from '../src/core/keys.js';
import { APP, GID_RE, ROOT_KEYS, SCHEMA } from '../src/core/codec.js';
import { CHECK_PLAINTEXT, IV_BYTES, KDF_ALG, MIN_ITER, SALT_BYTES } from '../src/core/crypto.js';
import { K } from '../src/core/protocol.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

const DOCS = ['README.md', 'docs/data-format.md', 'docs/access-control.md', 'docs/limits.md',
  'docs/known-issues.md', 'docs/development.md'];
const fixture = (name) => readFileSync(path.join(root, 'test/fixtures/format', name), 'utf8');
const PARAMS = JSON.parse(fixture('params.json'));
const PASSPHRASE = PARAMS.passphrase;
const subtle = webcrypto.subtle;
const utf8 = (s) => new TextEncoder().encode(s);
const fromB64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const sha256Hex = async (bytes) => Buffer.from(await subtle.digest('SHA-256', bytes)).toString('hex');

/**
 * Returns the fenced block that follows `<!-- <kind>: <name> -->`.
 * @param {string} text
 * @param {string} kind
 * @param {string} name
 * @returns {string}
 */
function marked(text, kind, name) {
  const re = new RegExp(`<!-- ${kind}: ${name} -->\\n\\s*\`\`\`[a-z]*\\n([\\s\\S]*?)\\n\\s*\`\`\``);
  const m = re.exec(text);
  if (!m) throw new Error(`no ${kind} block named ${name}`);
  return m[1];
}

// Removes fenced code blocks and UUIDs, so prose checks skip examples.
const prose = (text) => text.replace(/```[\s\S]*?```/g, '')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');

const STRICT_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// Checks the tree shape rules of reader validation; returns the node count.
function validateTree(tree) {
  expect(Object.keys(tree)).toEqual(['schema', 'roots']);
  expect(tree.schema).toBe(SCHEMA);
  expect(Object.keys(tree.roots)).toEqual([...ROOT_KEYS]);
  const seen = new Set();
  const walk = (nodes) => {
    for (const node of nodes) {
      expect(node.g).toMatch(GID_RE);
      expect(seen.has(node.g)).toBe(false);
      seen.add(node.g);
      const fields = { b: ['g', 't', 'n', 'u'], f: ['g', 't', 'n', 'c'], s: ['g', 't', 'n'] }[node.t];
      expect(fields).toBeDefined();
      expect(Object.keys(node)).toEqual(fields);
      if (node.t === 's') expect(node.n).toBe('');
      if (node.t === 'b') expect(new URL(node.u).href).toBe(node.u);
      if (node.t === 'f') walk(node.c);
    }
  };
  for (const key of ROOT_KEYS) walk(tree.roots[key]);
  return seen.size;
}

async function deriveKey(kdf) {
  const base = await subtle.importKey('raw', utf8(PASSPHRASE), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(kdf.salt), iterations: kdf.iter },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
}

async function open(key, iv, ct, aad) {
  return new Uint8Array(await subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(iv), additionalData: utf8(aad) }, key, fromB64(ct)));
}

describe('docs/data-format.md examples', () => {
  const doc = read('docs/data-format.md');
  const treeText = marked(doc, 'fixture', 'tree');
  const treeHash = marked(doc, 'fixture', 'tree-hash').trim();
  const json = (name) => JSON.parse(marked(doc, 'fixture', name));
  const P = DEFAULT_PREFIX;

  it('tree is canonical, valid, and hashes to the stated hash', async () => {
    const tree = JSON.parse(treeText);
    expect(JSON.stringify(tree)).toBe(treeText);
    expect(validateTree(tree)).toBe(7);
    expect(treeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await sha256Hex(utf8(treeText))).toBe(treeHash);
  });

  it('tree shows the escaping rules the prose describes', () => {
    expect(treeText).toContain('\\udc00');
    expect(treeText).toContain('\u{1F600}');
    expect(treeText).toContain('\\u0001');
    expect(treeText).toMatch(/\u2028"/);
    expect(JSON.parse(treeText).roots.other[1].n.endsWith('\u2028')).toBe(true);
    expect(doc).toContain('ends with a literal U+2028');
  });

  it('every example equals its fixture file', () => {
    expect(treeText).toBe(fixture('tree.canonical.txt').replace(/\n$/, ''));
    expect(treeHash).toBe(fixture('tree.sha256').trim());
    const files = { 'meta-plain': 'meta-plain.json', 'envelope-none': 'envelope-none.json',
      'envelope-gzip': 'envelope-gzip.json', 'meta-encrypted': 'meta-encrypted.json',
      'envelope-encrypted': 'envelope-encrypted.json', device: 'device-entry.json' };
    for (const [name, file] of Object.entries(files)) {
      expect(marked(doc, 'fixture', name), name).toBe(JSON.stringify(JSON.parse(fixture(file)), null, 2));
    }
    expect(doc).toContain(`\`${PASSPHRASE}\``);
    expect(PARAMS.prefix).toBe(P);
  });

  it('plain meta has exactly the documented fields', () => {
    const meta = json('meta-plain');
    expect(Object.keys(meta)).toEqual(['app', 'schema', 'epoch', 'enc']);
    expect(meta.app).toBe(APP);
    expect(meta.schema).toBe(SCHEMA);
    expect(meta.epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(meta.enc).toBe('none');
  });

  const envelopeFields = ['schema', 'v', 'parent', 'parentHash', 'epoch', 'dev', 'ts', 'comp', 'enc', 'iv',
    'hash', 'newEpoch', 'confirmed', 'data'];

  // Checks shared envelope rules and returns the decoded data bytes.
  function checkEnvelope(env, meta) {
    const keys = Object.keys(env);
    expect(keys).toEqual(envelopeFields.filter((k) => keys.includes(k)));
    expect(env.schema).toBe(SCHEMA);
    expect(Number.isInteger(env.v) && env.v >= 1).toBe(true);
    expect(env.parent).toBe(env.v - 1);
    expect(env.epoch).toBe(meta.epoch);
    expect(env.dev).toMatch(GID_RE);
    expect(Number.isInteger(env.ts)).toBe(true);
    expect(env.hash).toBe(treeHash);
    expect(env.data).toMatch(STRICT_B64);
    expect(env.enc).toBe(meta.enc);
    if ('newEpoch' in env) {
      expect(env.parentHash).toBe('');
      expect(env.newEpoch).toEqual({ enc: meta.enc, ...(meta.kdf && { kdf: meta.kdf, check: meta.check }) });
    } else {
      expect(env.parentHash).toMatch(/^[0-9a-f]{64}$/);
    }
    if ('confirmed' in env) for (const gid of env.confirmed) expect(gid).toMatch(GID_RE);
    return fromB64(env.data);
  }

  it('comp "none" envelope holds base64 of the canonical bytes', async () => {
    const env = json('envelope-none');
    expect(env.comp).toBe('none');
    expect('iv' in env).toBe(false);
    const bytes = checkEnvelope(env, json('meta-plain'));
    expect(new TextDecoder().decode(bytes)).toBe(treeText);
    expect(await sha256Hex(bytes)).toBe(env.hash);
  });

  it('gzip envelope gunzips to the canonical bytes', async () => {
    const env = json('envelope-gzip');
    expect(env.comp).toBe('gzip');
    expect(env.v).toBeGreaterThan(1);
    expect(env.confirmed.length).toBeGreaterThan(0);
    const bytes = checkEnvelope(env, json('meta-plain'));
    expect([bytes[0], bytes[1]]).toEqual([0x1f, 0x8b]);
    const plain = gunzipSync(bytes);
    expect(plain.toString('utf8')).toBe(treeText);
    expect(await sha256Hex(plain)).toBe(env.hash);
  });

  it('gzip envelope also decodes with DecompressionStream', async () => {
    const env = json('envelope-gzip');
    const stream = new Blob([fromB64(env.data)]).stream().pipeThrough(new DecompressionStream('gzip'));
    expect(await new Response(stream).text()).toBe(treeText);
  });

  it('encrypted meta has valid kdf and a check that opens with the example passphrase', async () => {
    const meta = json('meta-encrypted');
    expect(Object.keys(meta)).toEqual(['app', 'schema', 'epoch', 'enc', 'kdf', 'check']);
    expect(meta.enc).toBe('aes-gcm');
    expect(Object.keys(meta.kdf)).toEqual(['alg', 'iter', 'salt']);
    expect(meta.kdf.alg).toBe(KDF_ALG);
    expect(meta.kdf.iter).toBeGreaterThanOrEqual(MIN_ITER);
    expect(fromB64(meta.kdf.salt)).toHaveLength(SALT_BYTES);
    expect(Object.keys(meta.check)).toEqual(['iv', 'ct']);
    expect(fromB64(meta.check.iv)).toHaveLength(IV_BYTES);
    expect(fromB64(meta.check.ct)).toHaveLength(CHECK_PLAINTEXT.length + 16);
    const key = await deriveKey(meta.kdf);
    const plain = await open(key, meta.check.iv, meta.check.ct, `bookmark-sync|${P}|${meta.epoch}|check`);
    expect(new TextDecoder().decode(plain)).toBe(CHECK_PLAINTEXT);
  });

  it('encrypted envelope decrypts with the version AAD, gunzips and verifies', async () => {
    const meta = json('meta-encrypted');
    const env = json('envelope-encrypted');
    expect(env.comp).toBe('gzip');
    expect(env.v).toBe(1);
    checkEnvelope(env, meta);
    expect(fromB64(env.iv)).toHaveLength(IV_BYTES);
    const key = await deriveKey(meta.kdf);
    const gz = await open(key, env.iv, env.data, `bookmark-sync|${P}|${env.epoch}|${env.v}`);
    const plain = gunzipSync(gz);
    expect(plain.toString('utf8')).toBe(treeText);
    expect(await sha256Hex(plain)).toBe(env.hash);
  });

  it('encrypted envelope refuses a replay under another version, prefix or epoch', async () => {
    const meta = json('meta-encrypted');
    const env = json('envelope-encrypted');
    const key = await deriveKey(meta.kdf);
    for (const aad of [`bookmark-sync|${P}|${env.epoch}|2`, `bookmark-sync|other:|${env.epoch}|1`,
      `bookmark-sync|${P}|${json('meta-plain').epoch}|1`]) {
      await expect(open(key, env.iv, env.data, aad)).rejects.toThrow();
    }
  });

  it('device entry has the documented shape', () => {
    const entry = json('device');
    expect(Object.keys(entry)).toEqual(['name', 'kind', 'lastCommit']);
    expect(['chrome', 'firefox', 'web']).toContain(entry.kind);
    expect(Object.keys(entry.lastCommit)).toEqual(['v', 'ts']);
  });

  it('the shared codec parses and decodes the examples', async (ctx) => {
    const codec = await import('../src/core/codec.js');
    try {
      codec.parseMeta(JSON.stringify(json('meta-plain')));
    } catch (error) {
      if (/not implemented/.test(String(error))) return ctx.skip();
      throw error;
    }
    expect(codec.parseMeta(JSON.stringify(json('meta-plain'))).state).toBe('ok');
    expect(codec.parseMeta(JSON.stringify(json('meta-encrypted'))).state).toBe('ok');
    for (const name of ['envelope-none', 'envelope-gzip']) {
      const env = json(name);
      const tree = await codec.decodeEnvelope(codec.parseEnvelope(JSON.stringify(env), env.v));
      expect(codec.canonicalJson(tree)).toBe(treeText);
    }
  });

  it('states the protocol constants the code uses', () => {
    expect(K).toBe(10);
    expect(doc).toContain('`K = 10`');
    expect(doc).toContain(`\`${DEFAULT_PREFIX}\``);
    for (const shape of ['`<P>meta`', '`<P>head`', '`<P>snap:<v>`', '`<P>devices`']) expect(doc).toContain(shape);
    expect(doc).toContain('`^[A-Za-z0-9_-]{16}$`');
    expect(GID_RE.source).toBe('^[A-Za-z0-9_-]{16}$');
    expect(PREFIX_RE.test('{bookmarks}:')).toBe(true);
    expect(PREFIX_RE.test(DEFAULT_PREFIX)).toBe(true);
  });

  it('lists every protocol command in its prose', () => {
    for (const cmd of ALLOWED_COMMANDS) expect(doc).toContain(`\`${cmd.toUpperCase()}\``);
  });

  it('matches the shared codec once it is implemented', async (ctx) => {
    const codec = await import('../src/core/codec.js');
    let text;
    try {
      text = codec.canonicalJson(JSON.parse(treeText));
    } catch (error) {
      if (/not implemented/.test(String(error))) return ctx.skip();
      throw error;
    }
    expect(text).toBe(treeText);
    expect(await codec.sha256Hex(utf8(text))).toBe(treeHash);
  });
});

describe('ACL commands in the docs', () => {
  const expected = (pattern, commands) => `on ><password> ~${pattern}* -@all ${commands.map((c) => `+${c}`).join(' ')}`;
  const access = read('docs/access-control.md');

  it('the Upstash and self-hosted SETUSER lines allow exactly ALLOWED_COMMANDS', () => {
    for (const name of ['setuser', 'setuser-self-hosted']) {
      const line = marked(access, 'acl', name).trim();
      expect(line).toBe(`ACL SETUSER bookmark-sync ${expected(DEFAULT_PREFIX, [...ALLOWED_COMMANDS])}`);
    }
  });

  it('the README quick start uses the same SETUSER line', () => {
    const line = read('README.md').split('\n').map((l) => l.trim()).find((l) => l.startsWith('ACL SETUSER'));
    expect(line).toBe(`ACL SETUSER bookmark-sync ${expected(DEFAULT_PREFIX, [...ALLOWED_COMMANDS])}`);
  });

  it('the viewer user reads only, a subset of the allowlist', () => {
    const line = marked(access, 'acl', 'viewer').trim();
    const viewer = ['get', 'exists', 'zscore', 'hgetall', 'ping'];
    expect(line).toBe(`ACL SETUSER bookmark-sync-viewer ${expected(DEFAULT_PREFIX, viewer)}`);
    for (const cmd of viewer) expect(ALLOWED_COMMANDS).toContain(cmd);
    for (const write of ['set', 'del', 'zadd', 'hset', 'hdel', 'multi', 'exec']) expect(viewer).not.toContain(write);
  });

  it('lists the allowed commands in prose, in the same order', () => {
    const listed = [...access.matchAll(/`([A-Z]+)`/g)].map((m) => m[1].toLowerCase());
    const start = listed.indexOf('get');
    expect(listed.slice(start, start + ALLOWED_COMMANDS.length)).toEqual([...ALLOWED_COMMANDS]);
  });

  it('covers GENTOKEN, RESTTOKEN, the SRH tokens.json, and the nested prefix caveat', () => {
    expect(access).toContain('ACL GENTOKEN bookmark-sync');
    expect(access).toContain('ACL RESTTOKEN bookmark-sync <password>');
    const tokens = JSON.parse(access.match(/```json\n([\s\S]*?)\n\s*```/)[1].replace(/^ {3}/gm, ''));
    const entry = tokens['<srh-token>'];
    expect(entry.connection_string).toBe('redis://bookmark-sync:<password>@redis:6379');
    expect(entry.srh_id).toBeTypeOf('string');
    expect(access).toMatch(/## Nested prefixes[\s\S]*bookmarks:work:[\s\S]*bookmarks-home:[\s\S]*bookmarks-work:/);
  });
});

describe('docs/limits.md demo table', () => {
  const doc = read('docs/limits.md');
  const num = (s) => Number(s.replace(/[,%≈ GB]/g, ''));
  const rows = doc.split('<!-- limits: demo -->')[1].split('\n\n')[0]
    .split('\n').filter((l) => /^\| \d/.test(l))
    .map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
  const CHANGES = 600;

  it('has the six example rows and says they are examples', () => {
    expect(rows).toHaveLength(6);
    expect(doc).toMatch(/example figures, not measurements/i);
  });

  for (const [i, row] of rows.entries()) {
    it(`row ${i + 1} follows the formula`, () => {
      const [devices, hours, polls, total, share, bandwidth, bwShare] = row;
      const d = num(devices);
      const p = d * num(hours) * 12 * 30;
      expect(num(polls)).toBe(p);
      const [t, tb] = total.match(/[\d,]+/g).map(num);
      expect(t).toBe(p + CHANGES * (d + 5));
      expect(tb).toBe(p + CHANGES * (d + 7));
      const [s, sb] = share.match(/[\d.]+/g).map(Number);
      expect(s).toBeCloseTo((t / 500_000) * 100, 1);
      expect(sb).toBeCloseTo((tb / 500_000) * 100, 1);
      const gb = (CHANGES * 0.4 * d + p * 0.0003) / 1000;
      expect(num(bandwidth)).toBeCloseTo(gb, 2);
      // Shares under 10% show one decimal, larger ones a whole percent.
      const shown = num(bwShare);
      expect(Math.abs(shown - (num(bandwidth) / 10) * 100)).toBeLessThanOrEqual(bwShare.includes('.') || shown < 10 ? 0.051 : 0.5);
    });
  }

  it('the README limits summary matches the 3-device, 12-hour row', () => {
    const row = rows.find((r) => r[0] === '3' && r[1] === '12');
    const readme = read('README.md');
    expect(readme).toContain(`about ${Math.round(num(row[4].split(' ')[0]))}% of Upstash's free monthly commands`);
    expect(readme).toContain(`${Math.round(num(row[6]))}% of its`);
  });
});

describe('docs/known-issues.md', () => {
  const doc = read('docs/known-issues.md');
  // One phrase per open question of the design.
  const topics = ['`MULTI` and `EXEC`', 'Response-size limit', '`ZADD GT CH`', 'Minimum alarm period',
    '`idle.queryState`', 'Chrome 134+', 'Typical snapshot size', 'free plan', 'CORS'];
  for (const topic of topics) it(`covers ${topic}`, () => expect(doc).toContain(topic));
});

describe('docs/development.md and CI', () => {
  const scripts = JSON.parse(read('package.json')).scripts;

  it('every npm script it names exists', () => {
    const doc = read('docs/development.md');
    for (const [, name] of doc.matchAll(/npm run ([a-z:]+)/g)) expect(scripts).toHaveProperty(name);
    for (const name of ['lint', 'test', 'build', 'lint:firefox']) expect(doc).toContain(name);
    expect(doc).toContain('Load unpacked');
    expect(doc).toContain('dist/firefox/manifest.json');
  });

  it('ci.yml runs one job on push and pull_request to main', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n {4}branches: \[main\]\n/m);
    expect(ci.match(/^ {2}[a-z-]+:\n {4}runs-on:/gm)).toHaveLength(1);
    expect(ci).not.toMatch(/matrix/);
    expect(ci).toMatch(/permissions:\n {2}contents: read/);
    const runs = [...ci.matchAll(/- run: (.+)/g)].map((m) => m[1]);
    expect(runs).toEqual(['npm ci', 'npm run lint', 'npm test', 'npm run build']);
    for (const run of runs.slice(1)) {
      const name = run === 'npm test' ? 'test' : run.replace('npm run ', '');
      expect(scripts).toHaveProperty(name);
    }
    expect(ci).toMatch(/actions\/checkout@v\d+\n/);
    expect(ci).toMatch(/actions\/setup-node@v\d+\n/);
  });
});

describe('all docs', () => {
  for (const file of DOCS) {
    const text = read(file);

    it(`${file}: relative links and anchors resolve`, () => {
      for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/.test(target)) continue;
        const [rel, anchor] = target.split('#');
        const dest = rel ? path.join(path.dirname(file), rel) : file;
        expect(existsSync(path.join(root, dest)), `${file} -> ${target}`).toBe(true);
        if (anchor && dest.endsWith('.md')) {
          const slugs = [...read(dest).matchAll(/^#+ (.+)$/gm)].map((m) => m[1].toLowerCase()
            .replace(/[^\p{L}\p{N} -]/gu, '').replace(/ /g, '-'));
          expect(slugs, `${file} -> ${target}`).toContain(anchor);
        }
      }
    });

    it(`${file}: no personal details, real hosts or secrets`, () => {
      expect(text).not.toMatch(/\/home\/|\/Users\/|[A-Z]:\\Users\\|[\w.+-]+@[\w-]+\.[\w.]+/);
      for (const [, host] of text.matchAll(/https?:\/\/([^/\s)`'"]+)/g)) {
        expect(host, file).toMatch(/^(<[a-z]+>\.(upstash\.io|example\.com)|example\.(com|org|net)|upstash\.com|console\.upstash\.com|github\.com)$/);
      }
      // Long opaque strings outside examples would look like real tokens.
      expect(prose(text)).not.toMatch(/[A-Za-z0-9+/_=-]{32,}/);
      expect(text).not.toMatch(/Generated with|Co-Authored-By/i);
      // GitHub treats a bare <word> in prose as HTML and drops it.
      expect(prose(text).replace(/`[^`\n]*`/g, '').replace(/<!--[\s\S]*?-->/g, '')).not.toMatch(/<[a-z]/);
    });

    it(`${file}: every table row has its header's cell count`, () => {
      const cells = (line) => line.replace(/\\\|/g, '').split('|').length;
      const lines = prose(text).split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('|') || lines[i - 1]?.startsWith('|')) continue;
        const width = cells(lines[i]);
        for (let j = i + 1; lines[j]?.startsWith('|'); j++) expect(cells(lines[j]), `${file}:${lines[j]}`).toBe(width);
      }
    });
  }
});
