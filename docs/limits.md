# Limits and command budget

The Upstash free tier allows 500K commands, 250 MB of storage and 10 GB of
bandwidth a month, counted per database. Every figure here is one profile's
own share of that allowance; other services on the same database use it too.

Every command inside a `/pipeline` or `/multi-exec` request is billed as one
command. Upstash's pricing page does not say whether `MULTI` and `EXEC` are
billed themselves, so figures in brackets add 2 per commit for them.

## Cost per operation

For 5,000 bookmarks, where one snapshot is about 0.4 MB:

| Operation | Commands | Bandwidth |
| --- | --- | --- |
| Idle poll | 1 (`ZSCORE`) | ≈ 0.3 KB |
| One change, originating device | 6 [8]: `ZSCORE` + commit (`ZSCORE`, `SET NX`, `ZADD`, `DEL`) + registry `HSET` | ≈ 0.4 MB up |
| One change, each other open device | +1 `GET` (its poll is already counted) | ≈ 0.4 MB down |
| Commit conflict, per retry | +1 `GET` + 4 [6] | ≈ 0.8 MB |
| Settling a lost reply | 2 (`ZSCORE` + `GET`), +1 `DEL` for a stray | ≈ 0.4 MB down |
| First sync, new profile | `GET meta` + `EXISTS` + `SET meta NX` + `ZSCORE` + commit of version 1 (3, no `DEL`) + `HSET` = 8 [10] | ≈ 0.4 MB |
| First sync, joining device | `GET meta` + `ZSCORE` + `GET snap` + commit + `HSET` = 8 [10], or 4 if nothing to push | ≈ 0.8 MB |
| Web app load (list devices) | `GET meta` + `ZSCORE` + `GET snap` + `HGETALL` = 4, plus the commit costs above when it saves | ≈ 0.4 MB down |

## Formula

At the default 5-minute poll interval:

- **Polls a month** = devices × hours open a day × 12 × 30. A web app tab left
  open and polling counts as one more device.
- **Commands per change** = 6 [8] on the originating device + 1 `GET` per
  other open device. Commits of versions 1 to 10 send no `DEL`, so they cost
  one less.
- **Commands a month** = polls + changes × (devices + 5) [devices + 7].
- **Bandwidth a month** ≈ changes × 0.4 MB × devices + polls × 0.3 KB.

The `GET` count is an upper bound: a device that was closed through several
changes fetches only the newest snapshot, once, when it opens.

## Examples

These are example figures, not measurements: each row assumes 20 changes a
day (600 a month), 5,000 bookmarks and the 5-minute poll interval. Your own
numbers depend on your tree size, how often you change bookmarks and how long
your browsers stay open.

<!-- limits: demo -->
| Devices | Hours open a day | Polls | Total commands | Share of 500K | Bandwidth | Share of 10 GB |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 8 | 2,880 | 6,480 [7,680] | 1.3% [1.5%] | ≈ 0.24 GB | 2.4% |
| 2 | 8 | 5,760 | 9,960 [11,160] | 2.0% [2.2%] | ≈ 0.48 GB | 4.8% |
| 3 | 12 | 12,960 | 17,760 [18,960] | 3.6% [3.8%] | ≈ 0.72 GB | 7.2% |
| 3 | 24 | 25,920 | 30,720 [31,920] | 6.1% [6.4%] | ≈ 0.73 GB | 7.3% |
| 5 | 10 | 18,000 | 24,000 [25,200] | 4.8% [5.0%] | ≈ 1.21 GB | 12% |
| 10 | 24 | 86,400 | 95,400 [96,600] | 19.1% [19.3%] | ≈ 2.43 GB | 24% |

**How many always-on devices fit.** On a database used by nothing else, each
always-on device adds 8,640 polls and 600 `GET`s a month, so commands allow
about 53 devices. Each adds about 0.24 GB of bandwidth, so bandwidth allows
about 41. Bandwidth binds first: about 40 always-on devices fit at this load,
and fewer with a larger tree, more changes, or other services on the database.

## Poll interval

Polling cost scales with 5 / interval in minutes. A 1-minute interval
multiplies the polls column by 5; 15 minutes divides it by 3. The default is
5 minutes, adjustable from 1 to 15. Polls are skipped while the screen is
locked, which cuts the real figures further.

## Bandwidth is the binding limit

At about 0.4 MB per device per change, 10 GB covers about 8,000 changes a
month for 3 devices. With 20,000 bookmarks (about 1.6 MB per snapshot) and 3
devices it covers about 2,000. After a local edit the extension waits before
pushing, longer for larger snapshots, so a burst of edits becomes one commit:

| Compressed snapshot | Wait after the last edit |
| --- | --- |
| under 250 KB | 30 s |
| 250 KB to 1 MB | 2 min |
| over 1 MB | 5 min |

Snapshots are always stored gzipped. Plain JSON would cut the changes you can
afford by the same factor gzip saves.

## Storage

The last 10 snapshots are kept: about 4 MB of the 250 MB for 5,000 bookmarks.
The device registry is a few hundred bytes per device.

## When the quota runs out

On an exhausted quota, an HTTP 429 or an out-of-memory reply, the extension
backs off exponentially, up to 16 × the poll interval, and shows a badge.
Local edits keep accumulating and sync once the database accepts writes
again.
