import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PREFIX, HEAD_MEMBER, PREFIX_MAX_LENGTH, assertPrefix, devicesKey, formatVersion, headKey, metaKey,
  parseVersion, snapKey, validatePrefix,
} from '../src/core/keys.js';

describe('keys: prefix validation', () => {
  it('defaults to bookmarks: with head member h', () => {
    expect(DEFAULT_PREFIX).toBe('bookmarks:');
    expect(HEAD_MEMBER).toBe('h');
    expect(PREFIX_MAX_LENGTH).toBe(64);
    expect(validatePrefix(DEFAULT_PREFIX)).toEqual({ ok: true });
  });

  it.each(['bookmarks:', '{bookmarks}:', 'a', 'A-Z_a.z/0:9-', 'bookmarks-home:', 'bookmarks:work:', 'x'.repeat(63) + ':'])(
    'accepts %s', (p) => {
      expect(validatePrefix(p).ok).toBe(true);
      expect(() => assertPrefix(p)).not.toThrow();
    });

  it('warns without rejecting when the prefix lacks a trailing colon', () => {
    expect(validatePrefix('bookmarks')).toEqual({ ok: true, warning: 'no-trailing-colon' });
    expect(() => assertPrefix('bookmarks')).not.toThrow();
  });

  it('rejects an empty prefix', () => {
    expect(validatePrefix('')).toEqual({ ok: false, reason: 'empty' });
    expect(() => assertPrefix('')).toThrow(TypeError);
  });

  it('rejects more than 64 characters', () => {
    expect(validatePrefix('x'.repeat(64)).ok).toBe(true);
    expect(validatePrefix('x'.repeat(65))).toEqual({ ok: false, reason: 'too-long' });
    expect(() => assertPrefix('x'.repeat(65))).toThrow(/too-long/);
  });

  it.each([' ', 'a b:', '\t', 'a\n', 'a|b:', 'a*', 'a?:', 'a[b]:', 'é:', 'a\\b', 'a,b', 'a"b', 'a\u0000'])(
    'rejects bad characters in %j', (p) => {
      expect(validatePrefix(p)).toEqual({ ok: false, reason: 'bad-char' });
      expect(() => assertPrefix(p)).toThrow(TypeError);
    });

  it('rejects non-strings', () => {
    for (const p of [undefined, null, 1, {}, ['a:']]) {
      expect(validatePrefix(p).ok).toBe(false);
      expect(() => assertPrefix(p)).toThrow(TypeError);
    }
  });
});

describe('keys: version grammar', () => {
  it.each([[1, '1'], [10, '10'], [42, '42'], [Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)]])(
    'formats %d', (v, s) => {
      expect(formatVersion(v)).toBe(s);
      expect(parseVersion(s)).toBe(v);
    });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null])('refuses to format %j', (v) => {
    expect(() => formatVersion(v)).toThrow(RangeError);
  });

  it.each(['', '0', '01', '-1', '+1', '1.0', '1e3', ' 1', '1 ', 'abc', '0x1', '9007199254740992'])(
    'refuses to parse %j', (s) => {
      expect(parseVersion(s)).toBeNull();
    });

  it('refuses non-strings', () => {
    expect(parseVersion(5)).toBeNull();
    expect(parseVersion(null)).toBeNull();
  });
});

describe('keys: builders', () => {
  it('forms the four key shapes from the prefix', () => {
    expect(metaKey('bookmarks:')).toBe('bookmarks:meta');
    expect(headKey('bookmarks:')).toBe('bookmarks:head');
    expect(devicesKey('bookmarks:')).toBe('bookmarks:devices');
    expect(snapKey('bookmarks:', 42)).toBe('bookmarks:snap:42');
    expect(snapKey('{bookmarks}:', 1)).toBe('{bookmarks}:snap:1');
  });

  it('never forms a key below version 1', () => {
    expect(() => snapKey('bookmarks:', 0)).toThrow(RangeError);
    expect(() => snapKey('bookmarks:', -9)).toThrow(RangeError);
    expect(() => snapKey('bookmarks:', 2.5)).toThrow(RangeError);
  });

  it('refuses invalid prefixes', () => {
    for (const build of [metaKey, headKey, devicesKey, (/** @type {string} */ p) => snapKey(p, 1)]) {
      expect(() => build('')).toThrow(TypeError);
      expect(() => build('bad*')).toThrow(TypeError);
    }
  });

  it('keeps nested profiles disjoint', () => {
    const outer = ['meta', 'head', 'devices'].map((s) => `bookmarks:${s}`);
    const inner = [metaKey('bookmarks:work:'), headKey('bookmarks:work:'), devicesKey('bookmarks:work:'),
      snapKey('bookmarks:work:', 1)];
    for (const k of inner) expect(outer).not.toContain(k);
    // An inner key never matches the outer snapshot grammar.
    for (const k of inner) expect(/^bookmarks:snap:[1-9][0-9]*$/.test(k)).toBe(false);
  });
});
