import { describe, expect, it } from 'vitest';
import { dropNodes, merge3, reinsertNodes, restrictTree } from '../src/core/merge3.js';
import { b, bar, deepFreeze, expectValidTree, f, nodesOf, objectsOf, s, tree } from './helpers/tree-builders.js';

/** @import { Tree } from '../src/core/codec.js' */

/**
 * Runs merge3 on frozen inputs and checks the output is a fresh, valid tree.
 * @param {Tree} B
 * @param {Tree} L
 * @param {Tree} R
 * @returns {import('../src/core/merge3.js').MergeResult}
 */
function run(B, L, R) {
  const inputs = [B, L, R].map((t) => deepFreeze(structuredClone(t)));
  const result = merge3(inputs[0], inputs[1], inputs[2]);
  expectValidTree(result.tree);
  const shared = objectsOf(inputs);
  for (const o of objectsOf(result.tree)) expect(shared.has(o)).toBe(false);
  return result;
}

/**
 * Asserts merge3(B, X, Y) and merge3(B, Y, X) both give `expected` with no
 * conflicts: the rule is symmetric between L and R.
 * @param {Tree} B
 * @param {Tree} X
 * @param {Tree} Y
 * @param {Tree} expected
 */
function both(B, X, Y, expected) {
  for (const [L, R] of [[X, Y], [Y, X]]) {
    const { tree: M, conflicts } = run(B, L, R);
    expect(M).toEqual(expected);
    expect(conflicts).toEqual([]);
  }
}

describe('rule 1: existence', () => {
  const B = bar(b('a'), b('c'));

  it('keeps an add on either side', () => {
    both(B, bar(b('a'), b('x'), b('c')), B, bar(b('a'), b('x'), b('c')));
  });

  it('deletes a node absent from both sides', () => {
    both(B, bar(b('c')), bar(b('c')), bar(b('c')));
  });

  it('lets an unchanged delete win on either side', () => {
    both(B, bar(b('c')), B, bar(b('c')));
  });

  it('lets a rename beat a delete, with the editing side values', () => {
    both(B, bar(b('c')), bar(b('a', 'A2'), b('c')), bar(b('a', 'A2'), b('c')));
  });

  it('lets a URL change beat a delete', () => {
    both(B, bar(b('c')), bar(b('a', 'a', 'https://new.example/'), b('c')), bar(b('a', 'a', 'https://new.example/'), b('c')));
  });

  it('lets a move beat a delete', () => {
    const B2 = bar(b('a'), f('F'));
    both(B2, bar(f('F')), bar(f('F', [b('a')])), bar(f('F', [b('a')])));
  });

  it('keeps a node both sides added with the same gid and values', () => {
    both(bar(), bar(b('x')), bar(b('x')), bar(b('x')));
  });
});

describe('rule 2: folder deletes with children', () => {
  const B = bar(b('x'), f('F', [b('a'), b('b')]), b('y'));

  it('removes unchanged descendants with the folder', () => {
    both(B, bar(b('x'), b('y')), B, bar(b('x'), b('y')));
  });

  it('rescues a child the other side added, at the folder position', () => {
    both(B, bar(b('x'), b('y')), bar(b('x'), f('F', [b('a'), b('c'), b('b')]), b('y')), bar(b('x'), b('c'), b('y')));
  });

  it('rescues a child the other side edited, dropping its unchanged siblings', () => {
    both(B, bar(b('x'), b('y')), bar(b('x'), f('F', [b('a', 'A2'), b('b')]), b('y')), bar(b('x'), b('a', 'A2'), b('y')));
  });

  it('rescues a node the other side moved into the deleted folder', () => {
    both(B, bar(b('x'), b('y')), bar(f('F', [b('a'), b('x'), b('b')]), b('y')), bar(b('x'), b('y')));
    const B2 = bar(b('z'), f('F', [b('a')]), b('y'));
    both(B2, bar(b('z'), b('y')), bar(f('F', [b('a'), b('z')]), b('y')), bar(b('z'), b('y')));
  });

  it('keeps a deleted folder whole when the other side renamed it', () => {
    both(B, bar(b('x'), b('y')), bar(b('x'), f('F', [b('a'), b('b')], 'F2'), b('y')), bar(b('x'), f('F', [b('a'), b('b')], 'F2'), b('y')));
  });

  it('keeps a deleted folder whole, nested folders included, when the other side moved it', () => {
    const B2 = tree({ toolbar: [f('F', [f('G', [b('a')]), b('b')])], other: [f('H')] });
    const moved = tree({ other: [f('H', [f('F', [f('G', [b('a')]), b('b')])])] });
    both(B2, tree({ other: [f('H')] }), moved, moved);
  });

  it('rescues through nested deleted folders, keeping relative order', () => {
    const B2 = bar(b('x'), f('F', [f('G', [b('a')]), b('d')]), b('y'));
    const Y = bar(b('x'), f('F', [f('G', [b('a'), b('c')]), b('d'), b('e')]), b('y'));
    both(B2, bar(b('x'), b('y')), Y, bar(b('x'), b('c'), b('e'), b('y')));
  });

  it('rescues into a surviving ancestor when only the inner folder is deleted', () => {
    const B2 = bar(f('F', [b('p'), f('G', [b('a')]), b('q')]));
    both(B2, bar(f('F', [b('p'), b('q')])), bar(f('F', [b('p'), f('G', [b('a'), b('n')]), b('q')])), bar(f('F', [b('p'), b('n'), b('q')])));
  });
});

describe('rule 3: fields', () => {
  const B = bar(b('a', 'A', 'https://a.example/'));

  it('takes the side that changed a field', () => {
    both(B, B, bar(b('a', 'A2', 'https://a.example/')), bar(b('a', 'A2', 'https://a.example/')));
    both(B, B, bar(b('a', 'A', 'https://a2.example/')), bar(b('a', 'A', 'https://a2.example/')));
  });

  it('takes a value both sides changed to the same thing, with no conflict', () => {
    both(B, bar(b('a', 'Z', 'https://a.example/')), bar(b('a', 'Z', 'https://a.example/')), bar(b('a', 'Z', 'https://a.example/')));
  });

  it('merges different fields changed on different sides', () => {
    both(B, bar(b('a', 'A2', 'https://a.example/')), bar(b('a', 'A', 'https://a2.example/')), bar(b('a', 'A2', 'https://a2.example/')));
  });

  it('lets R win a title conflict and logs the losing value', () => {
    const { tree: M, conflicts } = run(B, bar(b('a', 'L', 'https://a.example/')), bar(b('a', 'R', 'https://a.example/')));
    expect(M).toEqual(bar(b('a', 'R', 'https://a.example/')));
    expect(conflicts).toEqual([{ gid: 'a', field: 'n', base: 'A', local: 'L', remote: 'R' }]);
    const swapped = run(B, bar(b('a', 'R', 'https://a.example/')), bar(b('a', 'L', 'https://a.example/')));
    expect(swapped.tree).toEqual(bar(b('a', 'L', 'https://a.example/')));
    expect(swapped.conflicts).toEqual([{ gid: 'a', field: 'n', base: 'A', local: 'R', remote: 'L' }]);
  });

  it('lets R win a URL conflict and logs it', () => {
    const { tree: M, conflicts } = run(B, bar(b('a', 'A', 'https://l.example/')), bar(b('a', 'A', 'https://r.example/')));
    expect(M).toEqual(bar(b('a', 'A', 'https://r.example/')));
    expect(conflicts).toEqual([{ gid: 'a', field: 'u', base: 'https://a.example/', local: 'https://l.example/', remote: 'https://r.example/' }]);
  });

  it('logs a conflict with a null base for the same gid added with different values', () => {
    const { tree: M, conflicts } = run(bar(), bar(b('x', 'L')), bar(b('x', 'R')));
    expect(M).toEqual(bar(b('x', 'R')));
    expect(conflicts).toEqual([{ gid: 'x', field: 'n', base: null, local: 'L', remote: 'R' }]);
  });

  it('renames folders by the same rule', () => {
    both(bar(f('F')), bar(f('F', [], 'F2')), bar(f('F')), bar(f('F', [], 'F2')));
  });
});

describe('rule 4: parents (moves)', () => {
  const B = tree({ toolbar: [b('a'), f('F'), f('G')] });

  it('takes the side that moved', () => {
    both(B, B, tree({ toolbar: [f('F', [b('a')]), f('G')] }), tree({ toolbar: [f('F', [b('a')]), f('G')] }));
  });

  it('accepts both sides moving to the same parent', () => {
    const moved = tree({ toolbar: [f('F'), f('G', [b('a')])] });
    both(B, moved, moved, moved);
  });

  it('lets R win concurrent moves to different parents and logs it', () => {
    const toF = tree({ toolbar: [f('F', [b('a')]), f('G')] });
    const toG = tree({ toolbar: [f('F'), f('G', [b('a')])] });
    let r = run(B, toF, toG);
    expect(r.tree).toEqual(toG);
    expect(r.conflicts).toEqual([{ gid: 'a', field: 'parent', base: 'toolbar', local: 'F', remote: 'G' }]);
    r = run(B, toG, toF);
    expect(r.tree).toEqual(toF);
    expect(r.conflicts).toEqual([{ gid: 'a', field: 'parent', base: 'toolbar', local: 'G', remote: 'F' }]);
  });

  it('moves between roots', () => {
    both(B, B, tree({ toolbar: [f('F'), f('G')], other: [b('a')] }), tree({ toolbar: [f('F'), f('G')], other: [b('a')] }));
  });

  it('keeps a move and a rename of the same node from different sides', () => {
    both(B, tree({ toolbar: [f('F', [b('a')]), f('G')] }), tree({ toolbar: [b('a', 'A2'), f('F'), f('G')] }),
      tree({ toolbar: [f('F', [b('a', 'A2')]), f('G')] }));
  });
});

describe('rule 5: cycles', () => {
  const B = tree({ toolbar: [f('A'), f('C')] });

  it('breaks a 2-cycle by undoing the L move', () => {
    const lMoves = tree({ toolbar: [f('C', [f('A')])] });
    const rMoves = tree({ toolbar: [f('A', [f('C')])] });
    let r = run(B, lMoves, rMoves);
    expect(r.tree).toEqual(rMoves);
    expect(r.conflicts).toEqual([{ gid: 'A', field: 'parent', base: 'toolbar', local: 'C', remote: 'toolbar' }]);
    r = run(B, rMoves, lMoves);
    expect(r.tree).toEqual(lMoves);
    expect(r.conflicts).toEqual([{ gid: 'C', field: 'parent', base: 'toolbar', local: 'A', remote: 'toolbar' }]);
  });

  it('breaks a 3-cycle in gid order', () => {
    const B3 = tree({ toolbar: [f('A'), f('C'), f('D')] });
    const L = tree({ toolbar: [f('D', [f('C', [f('A')])])] });
    const R = tree({ toolbar: [f('A', [f('D')]), f('C')] });
    const r = run(B3, L, R);
    expect(r.tree).toEqual(tree({ toolbar: [f('A', [f('D', [f('C')])])] }));
    expect(r.conflicts.map((c) => c.gid)).toEqual(['A']);
  });

  it('breaks a cycle through a folder L added, which has no R or B parent', () => {
    // gid '0new' sorts first but cannot fall back, so A takes R's parent.
    const L = tree({ toolbar: [f('C', [f('0new', [f('A')])])] });
    const R = tree({ toolbar: [f('A', [f('C')])] });
    const r = run(B, L, R);
    expect(r.tree).toEqual(tree({ toolbar: [f('A', [f('C', [f('0new')])])] }));
  });

  it('keeps the child order of non-cycle siblings while breaking a cycle', () => {
    const B4 = tree({ toolbar: [b('p'), f('A'), b('q'), f('C')] });
    const L = tree({ toolbar: [b('p'), b('q'), f('C', [f('A')])] });
    const R = tree({ toolbar: [b('p'), f('A', [f('C')]), b('q')] });
    expect(run(B4, L, R).tree).toEqual(R);
  });
});

describe('rule 6: child order', () => {
  const B = bar(b('a'), b('b'), b('c'));

  it('takes L order when only L reordered', () => {
    both(B, bar(b('c'), b('a'), b('b')), B, bar(b('c'), b('a'), b('b')));
  });

  it('takes R order when both reordered', () => {
    expect(run(B, bar(b('c'), b('b'), b('a')), bar(b('b'), b('a'), b('c'))).tree).toEqual(bar(b('b'), b('a'), b('c')));
    expect(run(B, bar(b('b'), b('a'), b('c')), bar(b('c'), b('b'), b('a'))).tree).toEqual(bar(b('c'), b('b'), b('a')));
  });

  it('does not count a delete or a move out as a reorder', () => {
    // L deletes b (not a reorder); R reordered, so R order is primary.
    expect(run(B, bar(b('a'), b('c')), bar(b('c'), b('a'), b('b'))).tree).toEqual(bar(b('c'), b('a')));
    // R deletes b; L reordered: only L reordered, so L order wins.
    expect(run(B, bar(b('c'), b('b'), b('a')), bar(b('a'), b('c'))).tree).toEqual(bar(b('c'), b('a')));
  });

  it('inserts adds after their nearest placed preceding sibling', () => {
    expect(run(B, bar(b('a'), b('x'), b('b'), b('c')), bar(b('a'), b('b'), b('y'), b('c'))).tree)
      .toEqual(bar(b('a'), b('x'), b('b'), b('y'), b('c')));
  });

  it('puts the L add before the R add at the same anchor (R is primary)', () => {
    expect(run(B, bar(b('a'), b('x'), b('b'), b('c')), bar(b('a'), b('y'), b('b'), b('c'))).tree)
      .toEqual(bar(b('a'), b('x'), b('y'), b('b'), b('c')));
    expect(run(B, bar(b('a'), b('y'), b('b'), b('c')), bar(b('a'), b('x'), b('b'), b('c'))).tree)
      .toEqual(bar(b('a'), b('y'), b('x'), b('b'), b('c')));
  });

  it('keeps consecutive adds together, first if nothing precedes them', () => {
    expect(run(B, bar(b('x1'), b('x2'), b('a'), b('b'), b('c')), B).tree).toEqual(bar(b('x1'), b('x2'), b('a'), b('b'), b('c')));
  });

  it('applies an R add into a list L reordered', () => {
    expect(run(B, bar(b('c'), b('b'), b('a')), bar(b('a'), b('b'), b('c'), b('d'))).tree)
      .toEqual(bar(b('c'), b('d'), b('b'), b('a')));
  });

  it('places a node moved in on one side at that side position', () => {
    const B2 = tree({ toolbar: [b('a'), b('b')], other: [b('m')] });
    both(B2, B2, tree({ toolbar: [b('a'), b('m'), b('b')] }), tree({ toolbar: [b('a'), b('m'), b('b')] }));
  });
});

describe('rule 7: unrepresentable nodes', () => {
  it('re-attaches separators at R position after a Chrome-side merge', () => {
    const R = bar(b('a'), s('sep'), b('b'));
    const hidden = new Set(['sep']);
    const B = dropNodes(R, hidden);
    const L = bar(b('a'), b('b'), b('x'));
    const { tree: M } = run(B, L, dropNodes(R, hidden));
    expect(reinsertNodes(M, R, hidden)).toEqual(bar(b('a'), s('sep'), b('b'), b('x')));
  });

  it('puts a separator first when no preceding remote sibling survives', () => {
    const R = bar(b('a'), s('sep'), b('b'));
    const hidden = new Set(['sep']);
    const { tree: M } = run(dropNodes(R, hidden), bar(b('b')), dropNodes(R, hidden));
    expect(reinsertNodes(M, R, hidden)).toEqual(bar(s('sep'), b('b')));
  });

  it('does not re-insert a separator whose folder is gone', () => {
    const R = bar(f('F', [s('sep')]), b('b'));
    const hidden = new Set(['sep']);
    const { tree: M } = run(dropNodes(R, hidden), bar(b('b')), dropNodes(R, hidden));
    expect(reinsertNodes(M, R, hidden)).toEqual(bar(b('b')));
  });

  it('round-trips a Firefox separator through a Chrome device unchanged', () => {
    const head = bar(b('a'), s('s1'), f('F', [s('s2'), b('c')]));
    const hidden = new Set(['s1', 's2']);
    const chromeView = dropNodes(head, hidden);
    const { tree: M } = run(chromeView, chromeView, chromeView);
    expect(reinsertNodes(M, head, hidden)).toEqual(head);
  });
});

describe('rule 8: duplicates', () => {
  it('keeps the same URL added on both sides under two gids', () => {
    const { tree: M } = run(bar(), bar(b('x1', 'Same', 'https://same.example/')), bar(b('x2', 'Same', 'https://same.example/')));
    expect(M).toEqual(bar(b('x1', 'Same', 'https://same.example/'), b('x2', 'Same', 'https://same.example/')));
  });
});

describe('identities', () => {
  const B = tree({ toolbar: [b('a'), f('F', [b('c'), s('s')])], other: [b('d')] });
  const X = tree({ toolbar: [f('F', [s('s'), b('a', 'A2'), b('n')])], menu: [b('d')] });

  it('merge3(M, M, M) = M', () => {
    expect(run(X, X, X)).toEqual({ tree: X, conflicts: [] });
  });

  it('merge3(B, B, R) = R and merge3(B, L, B) = L', () => {
    expect(run(B, B, X).tree).toEqual(X);
    expect(run(B, X, B).tree).toEqual(X);
  });

  it('merge3(B, X, X) = X', () => {
    expect(run(B, X, X)).toEqual({ tree: X, conflicts: [] });
  });

  it('never removes or empties a root', () => {
    const M = run(tree(), tree(), tree()).tree;
    expect(M).toEqual(tree());
  });

  it('merges a 5,000-node tree quickly', () => {
    const big = (tag) => {
      const folders = [];
      for (let i = 0; i < 50; i++) {
        const c = [];
        for (let j = 0; j < 99; j++) c.push(b(`b${i}_${j}`, `${tag}${j}`));
        folders.push(f(`f${i}`, c));
      }
      return tree({ other: folders });
    };
    const B = big('t');
    const L = structuredClone(B);
    L.roots.other[0].c.reverse();
    L.roots.other[1].c.push(b('newL'));
    const R = structuredClone(B);
    R.roots.other.splice(3, 1);
    R.roots.other[5].c[7].n = 'renamed';
    const start = performance.now();
    const { tree: M } = merge3(B, L, R);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(nodesOf(M).size).toBe(50 * 100 - 100 + 1);
  });
});

describe('dropNodes', () => {
  it('drops nodes with their subtrees and leaves the input alone', () => {
    const t = deepFreeze(bar(b('a'), f('F', [b('c'), f('G', [b('d')])]), s('s')));
    expect(dropNodes(t, new Set(['G', 's']))).toEqual(bar(b('a'), f('F', [b('c')])));
    expect(dropNodes(t, new Set())).toEqual(t);
  });
});

describe('restrictTree', () => {
  it('keeps listed nodes, lifting orphans to the nearest kept ancestor in place', () => {
    const t = deepFreeze(bar(b('a'), f('F', [b('c'), f('G', [b('d')]), b('e')]), b('z')));
    expect(restrictTree(t, new Set(['F', 'd', 'z']))).toEqual(bar(f('F', [b('d')]), b('z')));
    expect(restrictTree(t, new Set(['c', 'd', 'z']))).toEqual(bar(b('c'), b('d'), b('z')));
  });

  it('gives a first-sync base whose merge never deletes', () => {
    const L = bar(b('a'), f('F', [b('c'), b('l1')]), b('l2'));
    const R = tree({ toolbar: [b('a', 'A-remote'), f('F', [b('r1'), b('c')])], other: [b('r2')] });
    const matched = new Set(['a', 'F', 'c']);
    const { tree: M } = run(restrictTree(L, matched), L, R);
    const gids = new Set(nodesOf(M).keys());
    for (const g of [...nodesOf(L).keys(), ...nodesOf(R).keys()]) expect(gids.has(g)).toBe(true);
    expect(nodesOf(M).get('a').node.n).toBe('A-remote');
  });
});

describe('reinsertNodes', () => {
  it('restores dropped folders with their subtrees and never duplicates a gid', () => {
    const R = bar(b('a'), f('F', [b('c'), f('G', [b('d')]), s('s')]), b('e'));
    for (const hidden of [['F'], ['G', 'd'], ['F', 'G', 's'], ['s', 'a', 'e'], []]) {
      const set = new Set(hidden);
      const back = reinsertNodes(dropNodes(R, set), R, set);
      expectValidTree(back);
      expect(back).toEqual(R);
    }
  });

  it('skips gids merged already holds', () => {
    const R = bar(b('a'), b('b'));
    expect(reinsertNodes(bar(b('b'), b('a')), R, new Set(['a']))).toEqual(bar(b('b'), b('a')));
  });

  it('does not copy a descendant merged already holds elsewhere', () => {
    const R = bar(f('F', [b('c')]));
    const M = tree({ other: [b('c')] });
    expect(reinsertNodes(M, R, new Set(['F']))).toEqual(tree({ toolbar: [f('F')], other: [b('c')] }));
  });
});
