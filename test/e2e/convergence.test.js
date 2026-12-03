/*
 * Property test: 2 Chrome devices, 1 Firefox device and one core-only web
 * client make random offline edits and sync in random orders, sometimes with
 * one device's commit interleaved inside another's. Every device must converge
 * to the same tree, no bookmark that was never deleted may be lost or
 * duplicated, and once converged every device's next run sends 1 command.
 */
import 'fake-indexeddb/auto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { approveRemovals } from '../../src/core/session.js';
import { canonicalJson, emptyTree } from '../../src/core/codec.js';
import { createWorld, prng, syncedNodes, syncedRootIds, treeUrls } from './world.js';

// Deterministic gids, so a seed replays the same merges.
let gidCounter = 0;
vi.mock('../../src/core/codec.js', async (importOriginal) => ({
  ...(await importOriginal()),
  newGid: () => `g${String(++gidCounter).padStart(15, '0')}`,
}));

const SEEDS = Array.from({ length: 40 }, (_, i) => i + 1);
const ROUNDS = 15;
const OK = new Set(['idle', 'pulled', 'pushed']);

let world;
afterEach(() => world?.checkIsolation());

// Commits run inside another device's commit request; prove that happened.
let interleaved = 0;
afterAll(() => expect(interleaved).toBeGreaterThan(SEEDS.length / 2));

/* One random world and its bookkeeping. */
async function setup(seed) {
  gidCounter = seed * 1_000_000;
  world = createWorld();
  const devices = [
    { name: 'chrome-a', ...(await world.extDevice('chrome')) },
    { name: 'chrome-b', ...(await world.extDevice('chrome')) },
    { name: 'firefox', ...(await world.extDevice('firefox')) },
  ];
  const web = world.webClient();
  return {
    devices, web, rand: prng(seed), created: new Set(),
    // Causal bookkeeping for the no-loss oracle.
    seq: 0, clock: 0, lastEnd: new Map(), pending: new Map(), edits: new Map(), directDeletes: new Map(), folderDeleted: new Set(),
    moves: new Map(),
  };
}

const nameOf = (who) => (who === 'web' ? 'web' : who.name);

/* A rename or a move to another folder of a bookmark: it must survive a delete that did not see it. */
function noteEdit(ctx, by, url) {
  if (url === undefined) return;
  const edit = { by, seq: ++ctx.seq, commitAt: undefined };
  ctx.edits.set(url, [...(ctx.edits.get(url) ?? []), edit]);
  ctx.pending.set(by, [...(ctx.pending.get(by) ?? []), edit]);
}

/*
 * A move. Only a net parent change since the device's last sync is an edit:
 * a reorder, or moving away and back, does not beat a delete (3-way merge).
 */
function noteMove(ctx, by, url, from, to) {
  if (url === undefined) return;
  const key = `${by}|${url}`;
  const earlier = ctx.moves.get(key);
  if (!earlier) {
    if (to === from) return;
    noteEdit(ctx, by, url);
    ctx.moves.set(key, { from, edit: ctx.pending.get(by).at(-1) });
  } else if (to === earlier.from) {
    ctx.edits.set(url, ctx.edits.get(url).filter((e) => e !== earlier.edit));
    ctx.pending.set(by, ctx.pending.get(by).filter((e) => e !== earlier.edit));
    ctx.moves.delete(key);
  }
}

/*
 * A deletion. Bookmarks inside a deleted folder may go (a concurrent edit of
 * them should survive, but this oracle does not model folder-delete rescue, so
 * it stays conservative); a deleted bookmark records what its device had seen.
 */
function noteDelete(ctx, by, urls, direct) {
  if (!direct) {
    for (const u of urls) ctx.folderDeleted.add(u);
    return;
  }
  const [url] = urls;
  ctx.directDeletes.set(url, [...(ctx.directDeletes.get(url) ?? []), { by, seq: ++ctx.seq, known: ctx.lastEnd.get(by) ?? 0 }]);
}

/* True when a missing bookmark was removed by a delete that had seen every edit of it. */
function mayBeMissing(ctx, url) {
  if (ctx.folderDeleted.has(url)) return true;
  const edits = ctx.edits.get(url) ?? [];
  return (ctx.directDeletes.get(url) ?? []).some((d) => edits.every((e) => (e.by === d.by
    ? e.seq < d.seq
    : e.commitAt !== undefined && e.commitAt <= d.known)));
}

/* Runs one device to a non-held result, approving held deletions. */
async function sync(ctx, who) {
  for (let i = 0; i < 4; i++) {
    const result = who === 'web' ? await ctx.web.run() : await who.run('poll');
    if (result.stop === 'needs-confirm') {
      if (who === 'web') await approveRemovals(ctx.web.client.store);
      else {
        const approved = await who.run('approve');
        if (approved.stop !== 'needs-confirm') {
          check(approved, who);
          completed(ctx, who);
          return approved;
        }
      }
      continue;
    }
    check(result, who);
    completed(ctx, who);
    return result;
  }
  throw new Error('a held deletion was never cleared');
}

function check(result, who) {
  expect(OK.has(result.status), `${nameOf(who)}: ${JSON.stringify(result)}`).toBe(true);
  return result;
}

/* Records a completed run: the device now knows everything committed before it, and its edits are committed. */
function completed(ctx, who) {
  const name = nameOf(who);
  ctx.clock++;
  ctx.lastEnd.set(name, ctx.clock);
  for (const edit of ctx.pending.get(name) ?? []) edit.commitAt = ctx.clock;
  ctx.pending.set(name, []);
  for (const key of [...ctx.moves.keys()]) if (key.startsWith(`${name}|`)) ctx.moves.delete(key);
}

/* Random edits on an extension device's browser. */
async function editBrowser(ctx, dev, n) {
  const pick = (list) => list[Math.floor(ctx.rand() * list.length)];
  const api = dev.browser.api;
  const placeholder = (await (await dev.store()).getExt('pinned'))?.menu ?? null;
  for (let i = 0; i < n; i++) {
    const nodes = syncedNodes(dev.browser).filter((x) => x.id !== placeholder);
    const folders = [...syncedRootIds(dev.mode), ...nodes.filter((x) => x.url === undefined && x.type !== 'separator').map((x) => x.id)];
    const op = ctx.rand();
    const parentId = pick(folders);
    const index = Math.floor(ctx.rand() * ((await api.getChildren(parentId)).length + 1));
    if (op < 0.35 || nodes.length === 0) {
      const url = `https://u${ctx.created.size}-${Math.floor(ctx.rand() * 1e6)}.example/`;
      ctx.created.add(url);
      await api.create({ parentId, index, title: `b${ctx.created.size}`, url });
    } else if (op < 0.45) {
      await api.create({ parentId, index, title: `f${Math.floor(ctx.rand() * 1000)}` });
    } else if (op < 0.5 && dev.mode === 'firefox') {
      await api.create({ parentId, index, type: 'separator' });
    } else if (op < 0.65) {
      const node = pick(nodes.filter((x) => x.type !== 'separator'));
      if (node) {
        await api.update(node.id, { title: `${node.title}~` });
        noteEdit(ctx, dev.name, node.url);
      }
    } else if (op < 0.85) {
      const node = pick(nodes);
      const inside = new Set(syncedSubtree(node).map((x) => x.id));
      const targets = folders.filter((id) => !inside.has(id));
      const target = pick(targets);
      const max = (await api.getChildren(target)).length;
      await api.move(node.id, { parentId: target, index: Math.floor(ctx.rand() * (max + 1)) });
      noteMove(ctx, dev.name, node.url, node.parentId, target);
    } else {
      const node = pick(nodes.filter((x) => x.url !== undefined || (x.children ?? []).length < 6));
      if (!node) continue;
      noteDelete(ctx, dev.name, syncedSubtree(node).filter((x) => x.url !== undefined).map((x) => x.url), node.url !== undefined);
      await api.removeTree(node.id);
    }
  }
  await (await dev.store()).set('dirty', true);
}

function syncedSubtree(node) {
  const out = [];
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    out.push(n);
    stack.push(...(n.children ?? []));
  }
  return out;
}

/* Random edits on the web client's gid-native working copy. */
function editWeb(ctx, n) {
  const pick = (list) => list[Math.floor(ctx.rand() * list.length)];
  ctx.web.edit((roots) => {
    for (let i = 0; i < n; i++) {
      /** @type {{node: import('../../src/core/codec.js').TreeNode, list: import('../../src/core/codec.js').TreeNode[]}[]} */
      const all = [];
      /** @type {import('../../src/core/codec.js').TreeNode[][]} */
      const lists = Object.values(roots);
      for (const list of lists) for (const node of list) all.push({ node, list });
      for (let j = 0; j < all.length; j++) if (all[j].node.t === 'f') {
        lists.push(all[j].node.c);
        for (const node of all[j].node.c) all.push({ node, list: all[j].node.c });
      }
      const target = pick(lists);
      const op = ctx.rand();
      const gid = `w${String(++gidCounter).padStart(15, '0')}`;
      if (op < 0.4 || all.length === 0) {
        const url = `https://w${ctx.created.size}-${Math.floor(ctx.rand() * 1e6)}.example/`;
        ctx.created.add(url);
        target.splice(Math.floor(ctx.rand() * (target.length + 1)), 0, { g: gid, t: 'b', n: `web${ctx.created.size}`, u: url });
      } else if (op < 0.5) {
        target.splice(Math.floor(ctx.rand() * (target.length + 1)), 0, { g: gid, t: 's', n: '' });
      } else if (op < 0.65) {
        const { node } = pick(all);
        if (node.t !== 's') {
          node.n = `${node.n}*`;
          noteEdit(ctx, 'web', node.u);
        }
      } else if (op < 0.8) {
        const { node, list } = pick(all);
        const inside = new Set(node.t === 'f' ? subtreeLists(node) : []);
        const to = pick(lists.filter((l) => !inside.has(l)));
        list.splice(list.indexOf(node), 1);
        to.splice(Math.floor(ctx.rand() * (to.length + 1)), 0, node);
        noteMove(ctx, 'web', node.u, list, to);
      } else {
        const { node, list } = pick(all);
        if (node.t === 'f' && node.c.length >= 6) continue;
        noteDelete(ctx, 'web', treeUrls({ roots: { toolbar: [node], menu: [], other: [], mobile: [] } }), node.t === 'b');
        list.splice(list.indexOf(node), 1);
      }
    }
  });
}

/* Child lists of a folder and of every folder inside it. */
function subtreeLists(folder) {
  const out = [folder.c];
  for (let i = 0; i < out.length; i++) for (const n of out[i]) if (n.t === 'f') out.push(n.c);
  return out;
}

/* Shuffles in place. */
function shuffle(list, rand) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

describe('multi-device convergence', () => {
  it.each(SEEDS)('seed %i: 2 Chrome, 1 Firefox and a web client converge with no lost or duplicated bookmark', async (seed) => {
    const ctx = await setup(seed);
    const all = [...ctx.devices, 'web'];
    for (const who of shuffle([...all], ctx.rand)) await sync(ctx, who);

    for (let round = 0; round < ROUNDS; round++) {
      for (const who of all) {
        if (ctx.rand() < 0.6) {
          const n = 1 + Math.floor(ctx.rand() * 4);
          if (who === 'web') editWeb(ctx, n);
          else await editBrowser(ctx, who, n);
        }
      }
      const order = shuffle([...all], ctx.rand);
      // Some rounds run a second device inside the first one's commit request.
      if (ctx.rand() < 0.5 && order.length > 1) {
        const inner = order.pop();
        let fired = false;
        const unhook = world.upstash.before(async (req) => {
          if (fired || req.endpoint !== 'multi-exec' || !req.commands.some((c) => c[0] === 'SET')) return;
          fired = true;
          interleaved++;
          await sync(ctx, inner);
        });
        await sync(ctx, order[0]);
        unhook();
        if (!fired) await sync(ctx, inner);
        order.shift();
      }
      for (const who of order) await sync(ctx, who);
    }

    // Quiesce: a bounded number of full passes until no device pushes.
    let quiet = false;
    for (let pass = 0; pass < 4 && !quiet; pass++) {
      quiet = true;
      for (const who of all) if ((await sync(ctx, who)).status === 'pushed') quiet = false;
    }
    expect(quiet, `seed ${seed}: devices still pushing after 4 passes`).toBe(true);

    // Every device holds the same base at the same version.
    const bases = [];
    for (const dev of ctx.devices) {
      const store = await dev.store();
      bases.push({ v: await store.get('lastV'), base: canonicalJson(await store.get('base') ?? emptyTree()) });
    }
    bases.push({ v: ctx.web.state.lastV, base: canonicalJson(ctx.web.state.base ?? emptyTree()) });
    for (const b of bases) expect(b, `seed ${seed}`).toEqual(bases[0]);

    // No bookmark that was never deleted is lost, and none is duplicated.
    const urls = treeUrls(JSON.parse(bases[0].base));
    expect(new Set(urls).size, `seed ${seed}: duplicated bookmarks`).toBe(urls.length);
    const present = new Set(urls);
    const lost = [...ctx.created].filter((u) => !present.has(u) && !mayBeMissing(ctx, u));
    expect(lost, `seed ${seed}: lost bookmarks`).toEqual([]);

    // Loop check: with dirty forced, every device's next run sends exactly 1 command.
    for (const dev of ctx.devices) {
      await (await dev.store()).set('dirty', true);
      world.upstash.clearLog();
      expect(await dev.run('poll'), `seed ${seed} ${dev.name}`).toMatchObject({ status: 'idle' });
      expect(world.upstash.log.map((e) => e.name)).toEqual(['ZSCORE']);
    }
    ctx.web.state.dirty = true;
    world.upstash.clearLog();
    expect(await ctx.web.run()).toMatchObject({ status: 'idle', commands: 1 });
  });
});
