/**
 * Prefix validation, key builders and the version grammar.
 * This is the only module that forms Redis keys. Every key is the profile
 * prefix `P` followed by one of the fixed suffixes `meta`, `head`, `devices`
 * or `snap:<v>`.
 * @module core/keys
 */

/** Default profile prefix. */
export const DEFAULT_PREFIX = 'bookmarks:';

/** The single member of the `<P>head` sorted set. */
export const HEAD_MEMBER = 'h';

/** Maximum prefix length in characters. */
export const PREFIX_MAX_LENGTH = 64;

/** Allowed prefix characters: `A-Z a-z 0-9 : _ - . / { }`, 1 to 64 of them. */
export const PREFIX_RE = /^[A-Za-z0-9:_\-./{}]{1,64}$/;

/** Version grammar: base-10, no sign, no leading zeros, 1 or more. */
export const VERSION_RE = /^[1-9][0-9]*$/;

/**
 * Result of {@link validatePrefix}. `warning` is set when the prefix is valid
 * but does not end with `:`; the options page shows it without rejecting.
 * @typedef {{ok: true, warning?: 'no-trailing-colon'} | {ok: false, reason: 'empty' | 'too-long' | 'bad-char'}} PrefixCheck
 */

/**
 * Validates a profile prefix.
 * @param {string} prefix
 * @returns {PrefixCheck}
 */
export function validatePrefix(prefix) {
  if (typeof prefix !== 'string') return { ok: false, reason: 'bad-char' };
  if (prefix.length === 0) return { ok: false, reason: 'empty' };
  if (prefix.length > PREFIX_MAX_LENGTH) return { ok: false, reason: 'too-long' };
  if (!PREFIX_RE.test(prefix)) return { ok: false, reason: 'bad-char' };
  return prefix.endsWith(':') ? { ok: true } : { ok: true, warning: 'no-trailing-colon' };
}

/**
 * Throws a `TypeError` when the prefix is invalid.
 * @param {string} prefix
 * @returns {void}
 */
export function assertPrefix(prefix) {
  const check = validatePrefix(prefix);
  if (!check.ok) throw new TypeError(`invalid key prefix (${check.reason}): ${JSON.stringify(prefix)}`);
}

/**
 * Formats a version for a key or an AAD. Throws a `RangeError` unless `v` is
 * a safe integer of 1 or more, so no key below version 1 is ever formed.
 * @param {number} v
 * @returns {string}
 */
export function formatVersion(v) {
  if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`invalid snapshot version: ${v}`);
  return String(v);
}

/**
 * Parses a version string by the grammar; returns null when it does not match
 * or is not a safe integer.
 * @param {string} s
 * @returns {number | null}
 */
export function parseVersion(s) {
  if (typeof s !== 'string' || !VERSION_RE.test(s)) return null;
  const v = Number(s);
  return Number.isSafeInteger(v) ? v : null;
}

/**
 * `<P>meta`.
 * @param {string} prefix
 * @returns {string}
 */
export function metaKey(prefix) {
  assertPrefix(prefix);
  return `${prefix}meta`;
}

/**
 * `<P>head`.
 * @param {string} prefix
 * @returns {string}
 */
export function headKey(prefix) {
  assertPrefix(prefix);
  return `${prefix}head`;
}

/**
 * `<P>devices`.
 * @param {string} prefix
 * @returns {string}
 */
export function devicesKey(prefix) {
  assertPrefix(prefix);
  return `${prefix}devices`;
}

/**
 * `<P>snap:<v>`, with `v` formatted by {@link formatVersion}.
 * @param {string} prefix
 * @param {number} v
 * @returns {string}
 */
export function snapKey(prefix, v) {
  assertPrefix(prefix);
  return `${prefix}snap:${formatVersion(v)}`;
}
