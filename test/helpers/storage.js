/**
 * In-memory `storage.local` that round-trips every value through JSON, as
 * Chrome does, so a store that keeps a `Map` or a class instance fails here.
 * @returns {import('../../src/ext/store.js').StorageArea & {data: Map<string, string>, writes: number}}
 */
export function createFakeStorage() {
  /** @type {Map<string, string>} */
  const data = new Map();
  const area = {
    data,
    writes: 0,
    /* @param {string | string[] | null} [keys] */
    async get(keys) {
      const list = keys === null || keys === undefined ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const k of list) if (data.has(k)) out[k] = JSON.parse(/** @type {string} */ (data.get(k)));
      return out;
    },
    /* @param {Record<string, unknown>} items */
    async set(items) {
      area.writes++;
      for (const [k, v] of Object.entries(items)) data.set(k, JSON.stringify(v));
    },
    /* @param {string | string[]} keys */
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
  };
  return area;
}
