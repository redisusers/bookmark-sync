import { describe, expect, it } from 'vitest';
import { checkGuard, confirmedFor, limits, MIN_REMOVED, MIN_ROOTS, removals } from '../src/core/guard.js';
import { merge3 } from '../src/core/merge3.js';
import { b, bar, deepFreeze, f, s, tree } from './helpers/tree-builders.js';

/**
 * A folder of `n` bookmarks.
 * @param {string} g
 * @param {number} n
 * @returns {import('../src/core/codec.js').FolderNode}
 */
const bigFolder = (g, n) => f(g, Array.from({ length: n }, (_, i) => b(`${g}_${i}`)));

describe('limits', () => {
  it('uses the floors for small trees and the shares for large ones', () => {
    expect(limits(0)).toEqual({ maxRoots: MIN_ROOTS, maxRemoved: MIN_REMOVED });
    expect(limits(200)).toEqual({ maxRoots: 20, maxRemoved: 50 });
    expect(limits(2000)).toEqual({ maxRoots: 40, maxRemoved: 500 });
    expect(limits(5001)).toEqual({ maxRoots: 100, maxRemoved: 1250 });
  });
});

describe('removals', () => {
  it('counts top-most removed nodes as roots and every removed node', () => {
    const from = bar(b('a'), f('F', [b('c'), f('G', [b('d')])]), s('s'));
    expect(removals(from, bar(b('a')))).toEqual({ roots: ['F', 's'], count: 5 });
  });

  it('does not count a move as a removal', () => {
    const from = tree({ toolbar: [f('F', [b('c')])], other: [] });
    expect(removals(from, tree({ toolbar: [f('F')], other: [b('c')] }))).toEqual({ roots: [], count: 0 });
  });

  it('counts a child moved out of a removed folder as kept', () => {
    const from = bar(f('F', [b('c'), b('d')]));
    expect(removals(from, tree({ other: [b('c')] }))).toEqual({ roots: ['F'], count: 2 });
  });
});

describe('checkGuard', () => {
  it('passes one 500-node folder delete in a 2,100-node tree', () => {
    const others = Array.from({ length: 16 }, (_, i) => bigFolder(`o${i}`, 99));
    const L = deepFreeze(tree({ other: [bigFolder('big', 499), ...others] }));
    const M = tree({ other: others });
    const result = checkGuard({ local: L, remote: L, merged: M });
    expect(result.syncedCount).toBe(500 + 16 * 100);
    expect(result.removalRoots).toEqual(['big']);
    expect(result.removedCount).toBe(500);
    expect(result.tripped).toBe(false);
    expect(result.summary).toEqual([
      { gid: 'big', t: 'f', n: 'big', count: 500, side: 'local' },
      { gid: 'big', t: 'f', n: 'big', count: 500, side: 'remote' },
    ]);
  });

  it('trips on a folder holding more than a quarter of a small tree', () => {
    const L = tree({ other: [bigFolder('big', 99), bigFolder('keep', 99)] });
    const result = checkGuard({ local: L, remote: L, merged: tree({ other: [bigFolder('keep', 99)] }) });
    expect(result.removedCount).toBe(100);
    expect(result.limits.maxRemoved).toBe(50);
    expect(result.tripped).toBe(true);
  });

  it('trips on id churn: many small removal roots', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => b(`n${i}`));
    const L = tree({ other: [...nodes, bigFolder('pad', 300)] });
    const M = tree({ other: [bigFolder('pad', 300)] });
    const result = checkGuard({ local: L, remote: L, merged: M });
    expect(result.removalRoots).toHaveLength(30);
    expect(result.removedCount).toBe(30);
    expect(result.tripped).toBe(true);
  });

  it('passes exactly at the limits (exceed is strict)', () => {
    const nodes = Array.from({ length: 20 }, (_, i) => b(`n${i}`));
    const L = tree({ other: [...nodes, bigFolder('pad', 300)] });
    const result = checkGuard({ local: L, remote: L, merged: tree({ other: [bigFolder('pad', 300)] }) });
    expect(result.removalRoots).toHaveLength(20);
    expect(result.tripped).toBe(false);
  });

  it('trips when a root vanishes from the local tree', () => {
    const toolbar = Array.from({ length: 40 }, (_, i) => b(`t${i}`));
    const R = tree({ toolbar, other: [bigFolder('pad', 200)] });
    const L = tree({ other: [bigFolder('pad', 200)] });
    // The local toolbar is empty: merging against base R reads as 40 deletes.
    const M = merge3(R, L, R).tree;
    const result = checkGuard({ local: L, remote: R, merged: M });
    expect(result.removalRoots).toHaveLength(40);
    expect(result.summary.every((entry) => entry.side === 'remote')).toBe(true);
    expect(result.tripped).toBe(true);
  });

  it('counts local-side removals of remote deletes', () => {
    const L = bar(b('a'), b('x'));
    const result = checkGuard({ local: L, remote: bar(b('a')), merged: bar(b('a')) });
    expect(result.summary).toEqual([{ gid: 'x', t: 'b', n: 'x', u: 'https://x.example/', count: 1, side: 'local' }]);
    expect(result.removalRoots).toEqual(['x']);
  });

  it('excludes approved roots and their subtrees, and trips on removals outside them', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => b(`n${i}`));
    const L = tree({ toolbar: nodes, other: [bigFolder('pad', 300)] });
    const M = tree({ other: [bigFolder('pad', 300)] });
    const approved = new Set(nodes.map((n) => n.g));
    let result = checkGuard({ local: L, remote: L, merged: M, approved });
    expect(result.tripped).toBe(false);
    expect(result.removalRoots).toEqual([]);
    expect(result.removedCount).toBe(0);
    expect(result.summary).toHaveLength(60);

    approved.delete('n0');
    for (let i = 0; i < 25; i++) approved.delete(`n${i}`);
    result = checkGuard({ local: L, remote: L, merged: M, approved });
    expect(result.removalRoots).toHaveLength(25);
    expect(result.tripped).toBe(true);
  });

  it('does not count roots another device confirmed', () => {
    const L = tree({ other: [bigFolder('big', 299), bigFolder('keep', 99)] });
    const M = tree({ other: [bigFolder('keep', 99)] });
    // The receiving device: R already lacks the folder and carries confirmed.
    const result = checkGuard({ local: L, remote: M, merged: M, confirmed: ['big'] });
    expect(result.removedCount).toBe(0);
    expect(result.tripped).toBe(false);
    expect(result.summary).toEqual([{ gid: 'big', t: 'f', n: 'big', count: 300, side: 'local' }]);
    // Without it, the same pull trips.
    expect(checkGuard({ local: L, remote: M, merged: M }).tripped).toBe(true);
  });
});

describe('confirmedFor', () => {
  it('lists approved roots this commit removes from R, sorted', () => {
    const R = bar(b('z'), b('a'), b('k'));
    const L = bar(b('k'));
    const result = checkGuard({ local: L, remote: R, merged: L, approved: new Set(['z', 'a']) });
    expect(confirmedFor(result, new Set(['z', 'a', 'other']))).toEqual(['a', 'z']);
  });

  it('ignores approved roots that are only local-side removals', () => {
    const L = bar(b('a'), b('x'));
    const R = bar(b('a'));
    const result = checkGuard({ local: L, remote: R, merged: R, approved: new Set(['x']) });
    expect(confirmedFor(result, new Set(['x']))).toEqual([]);
  });

  it('keeps the remote entry when a gid is also a local-side root', () => {
    const T = bar(b('a'), b('x'));
    const result = checkGuard({ local: T, remote: T, merged: bar(b('a')), approved: new Set(['x']) });
    expect(confirmedFor(result, new Set(['x']))).toEqual(['x']);
  });
});
