// Un-mocked: project() with the real core/merge3 helpers. roots.test.js mocks
// dropNodes file-wide, so the round trip lives here.
import { describe, expect, it } from 'vitest';
import { project, unrepresentableIn } from '../src/ext/roots.js';
import { reinsertNodes } from '../src/core/merge3.js';

/** @import { Tree } from '../src/core/codec.js' */

/**
 * A 16-character gid from a short name.
 * @param {string} name
 * @returns {string}
 */
const gid = (name) => name.padEnd(16, '_');

describe('project round trip', () => {
  /** @type {Tree} */
  const tree = {
    schema: 1,
    roots: {
      toolbar: [
        { g: gid('a'), t: 'b', n: 'A', u: 'https://a.example/' },
        { g: gid('sep'), t: 's', n: '' },
        { g: gid('b'), t: 'b', n: 'B', u: 'https://b.example/' },
      ],
      menu: [{
        g: gid('stored'), t: 'f', n: 'S', c: [
          { g: gid('c'), t: 'b', n: 'C', u: 'https://c.example/' },
          { g: gid('sep2'), t: 's', n: '' },
        ],
      }],
      other: [{ g: gid('place'), t: 'b', n: 'Recent', u: 'place:sort=8' }],
      mobile: [],
    },
  };
  const stored = new Set([gid('stored')]);

  it('drops every unrepresentable subtree on Chrome', () => {
    expect(project(tree, 'chrome', stored)).toEqual({
      schema: 1,
      roots: {
        toolbar: [tree.roots.toolbar[0], tree.roots.toolbar[2]],
        menu: [], other: [], mobile: [],
      },
    });
  });

  it('keeps the tree on Firefox with nothing stored', () => {
    expect(project(tree, 'firefox', new Set())).toEqual(tree);
  });

  it('restores the tree when the dropped nodes are re-inserted', () => {
    for (const kind of /** @type {const} */ (['chrome', 'firefox'])) {
      const gids = unrepresentableIn(tree, kind, stored);
      expect(reinsertNodes(project(tree, kind, stored), tree, gids)).toEqual(tree);
    }
  });
});
