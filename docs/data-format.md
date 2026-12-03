# Data format (schema 1)

This is the public contract for the data bookmark-sync keeps in Redis. The
extension and any other client, such as a web app that reads or reorganizes the
same bookmarks, must follow it exactly. The shared code in `src/core/`
(exported as `bookmark-sync/core`) implements it; a client that uses that
module gets every rule below for free.

Wherever canonical JSON is required, the field order shown here is the
canonical order.

- [Keys](#keys)
- [Meta](#meta)
- [Envelope](#envelope)
- [Tree](#tree)
- [Canonical bytes](#canonical-bytes)
- [Byte encodings](#byte-encodings)
- [Encoding and decoding](#encoding-and-decoding)
- [Reader validation](#reader-validation)
- [Epochs](#epochs)
- [Device entry](#device-entry)
- [Protocol](#protocol)
- [Compatibility rules](#compatibility-rules)
- [Writer rules](#writer-rules)
- [Third-party clients](#third-party-clients)
- [Examples](#examples)

## Keys

`<P>` is the profile prefix and `<v>` a version: an integer of 1 or more,
written in base-10 ASCII with no sign and no leading zeros, the same way in
keys and in the AAD.

| Key | Type | Content | Written by |
| --- | --- | --- | --- |
| `<P>meta` | STRING | Meta JSON | `SET NX` on profile creation; plain `SET` only to record a won epoch change |
| `<P>head` | ZSET | One member, the literal string `h`; its score is the newest version | `ZADD <P>head GT CH <v> h` in a commit |
| `<P>snap:<v>` | STRING | Envelope JSON of version `v` | `SET NX` in a commit; `DEL` by computed version |
| `<P>devices` | HASH | field deviceId → device JSON | `HSET` on join and after a won commit; `HDEL` to forget a device |

With the default prefix `bookmarks:` the keys are `bookmarks:meta`,
`bookmarks:head`, `bookmarks:snap:42` and `bookmarks:devices`.

Upstash returns a `ZSCORE` score as a string (`"42"`), which clients parse as
an integer. A nil score means the profile has no commits yet.

**Prefix.** A different prefix is a different, independent profile, so one
database can hold several profiles next to other services' data.

- `P` is 1 to 64 characters from `A–Z a–z 0–9 : _ - . / { }`. Whitespace, `|`
  (the AAD separator) and the glob characters `* ? [ ]` are rejected. A prefix
  should end with `:`; clients warn, without rejecting, when it does not.
- The suffixes are fixed (`meta`, `head`, `devices`, `snap:` followed by
  digits), so profiles at `bookmarks:` and `bookmarks:work:` never share a key.
- A client reads and writes only these four key shapes. It never uses `KEYS`,
  `SCAN`, `FLUSHDB`, `FLUSHALL` or any pattern command, and every key it
  deletes is computed from a version of 1 or more.
- On a self-hosted Redis Cluster, `MULTI` needs every key in one hash slot, so
  the prefix must carry a hash tag, such as `{bookmarks}:`. Upstash and
  single-node Redis need nothing.
- The database must run with eviction off (`noeviction`, the Upstash default):
  an evicted head or snapshot looks like a flushed database.

**Claiming a prefix.** When `<P>meta` is absent, a new profile first sends
`EXISTS <P>head <P>devices <P>snap:1` and refuses with "prefix in use" if the
count is above 0. A meta that is not JSON, lacks `app: "bookmark-sync"`, or
lacks an integer `schema` and a string `epoch` also means "prefix in use", not
"update needed". A `WRONGTYPE` reply to any command means the same.

## Meta

Plain JSON at `<P>meta`:

| Field | Value |
| --- | --- |
| `app` | Always `"bookmark-sync"`: the marker that the prefix belongs to this format. |
| `schema` | Integer, currently `1`. It versions the whole format: keys, envelope, tree and protocol. |
| `epoch` | A random UUID in lowercase RFC 4122 form, new whenever the profile is re-seeded, re-keyed or changes schema. |
| `enc` | `"none"` or `"aes-gcm"`. |
| `kdf` | Only when `enc` is `"aes-gcm"`: `{"alg":"PBKDF2-SHA256","iter":…,"salt":…}`. `iter` is an integer of at least 100,000 (600,000 by default); `salt` is 16 random bytes. |
| `check` | Only when `enc` is `"aes-gcm"`: `{"iv":…,"ct":…}`, the AES-GCM encryption of the UTF-8 string `bookmark-sync` (see below the table for its AAD). |

The AAD of `check` is the UTF-8 of `bookmark-sync|<P>|<epoch>|check`.

## Envelope

Plain JSON at `<P>snap:<v>`, one per version:

| Field | Value |
| --- | --- |
| `schema` | As in meta. |
| `v` | This version. |
| `parent` | Always `v-1`. |
| `parentHash` | The `hash` of version `v-1`, or `""` for the first version of an epoch. |
| `epoch` | The epoch this version belongs to. |
| `dev` | The deviceId of the committing device. |
| `ts` | Milliseconds since the Unix epoch, for display and commit identity only. Never used for ordering. |
| `comp` | `"gzip"` or `"none"`. Writers always write `"gzip"`; readers accept both. |
| `enc` | As in meta. |
| `iv` | 12 random bytes when `enc` is `"aes-gcm"`, otherwise absent. |
| `hash` | Lowercase hex SHA-256 of the canonical plaintext bytes of the tree. |
| `newEpoch` | Only on the first version of an epoch: `{enc, kdf, check}` as in meta (`kdf` and `check` only when encrypted), so the epoch's parameters travel with the chain. |
| `confirmed` | Only when the user approved a mass delete in this commit: the gids of the approved removal roots. |
| `data` | The encoded tree. |

Version 1 of a new profile is the first version of its epoch, so it carries
`parentHash: ""` and `newEpoch`.

## Tree

The decoded snapshot is canonical JSON:

```text
{"schema":1,"roots":{"toolbar":[…],"menu":[…],"other":[…],"mobile":[…]}}
```

All four roots are always present, in that order, and each holds its children.
A node is one of:

| Type | Shape |
| --- | --- |
| bookmark | `{"g":…,"t":"b","n":title,"u":url}` |
| folder | `{"g":…,"t":"f","n":title,"c":[children]}`, with `c` present even when empty |
| separator | `{"g":…,"t":"s","n":""}` |

- Child order is array order.
- `g` is the node's gid: 16 base64url characters (96 random bits, from a
  cryptographic random source), matching `^[A-Za-z0-9_-]{16}$` and unique in
  the tree. A gid is never reused.
- `toolbar`, `menu`, `other` and `mobile` are reserved root gids, used only as
  root keys. Roots are containers: they are never created, removed, renamed or
  moved.
- Titles and URLs are stored exactly as the browser reports them, with no
  Unicode normalization or trimming.
- A URL is stored as an absolute URL in the WHATWG URL serializer's output
  (`new URL(u).href`). Schemes other than `http` and `https` are carried, but
  some browsers cannot hold them; such a browser keeps them remotely and does
  not treat their absence locally as a delete.
- Dates, tags, keywords and favicons are not part of schema 1.

## Canonical bytes

- Keys appear in the order shown above. Absent keys are omitted, never `null`.
- There is no whitespace.
- Strings are escaped exactly as ES2019 well-formed `JSON.stringify` does: a
  lone surrogate becomes a lowercase `\udxxx` escape, and non-BMP characters
  stay literal.
- The bytes are the UTF-8 encoding of that text.

Two writers that hold the same tree must produce identical bytes, because
commits and chain checks compare hashes. In JavaScript, `JSON.stringify` of a
tree whose objects were built with keys in canonical order produces the
canonical text.

## Byte encodings

- Every binary field (`salt`, `iv`, `check.iv`, `check.ct` and `data`) is
  RFC 4648 standard base64 with padding.
- AES-GCM output is the ciphertext followed by the 128-bit tag, for `check`
  too.
- `data` is base64 whatever `comp` is: with `comp: "none"` it is the base64 of
  the canonical bytes, never raw JSON.

## Encoding and decoding

Writer:

1. Serialize the tree to canonical bytes, and set `hash` to the hex SHA-256 of
   those bytes.
2. When `comp` is `"gzip"`, compress with gzip (`CompressionStream("gzip")`).
3. When `enc` is `"aes-gcm"`, encrypt with AES-GCM-256, a fresh 12-byte IV and
   AAD = UTF-8 of `bookmark-sync|<P>|<epoch>|<v>`.
4. Base64-encode the result into `data`.

Reader: reverse the steps (base64-decode, decrypt, gunzip), then check the hash
against the decoded plaintext before parsing.

- The hash is over the plaintext, never over the gzip output, because gzip
  bytes differ between implementations. Readers accept any valid gzip stream.
- The key is PBKDF2-SHA256 over the UTF-8 passphrase with the epoch's `salt`
  and `iter`, giving a 256-bit AES-GCM key.
- The AAD binds a snapshot to its prefix, epoch and version, so a snapshot
  replayed under another version, profile or epoch fails to decrypt. Moving an
  encrypted profile to another prefix therefore means re-seeding it there.

## Reader validation

Mandatory before any merge. A failure means reject and never write, as for a
hash mismatch:

- `envelope.v` equals the `<v>` in the key, and `parent` is `v-1`.
- `schema`, `enc` and `epoch` match the accepted epoch (see [Epochs](#epochs));
  `comp` and `enc` are known values.
- The tree has exactly the four roots, in order, and every node has exactly the
  listed fields for its `t`, which is `b`, `f` or `s`. A separator's `n` is
  `""`.
- Every gid matches `^[A-Za-z0-9_-]{16}$` and is unique in the tree.
- When `v-1` equals the last version this client merged, in the same epoch,
  `parentHash` must equal that version's hash.

## Epochs

- A client accepts a snapshot whose epoch equals its cached meta's.
- On any other epoch it re-GETs meta. It accepts the new epoch when meta names
  it, or when the snapshot carries `newEpoch` with that epoch, verifying
  `check` with the passphrase.
- A change of `enc` or `kdf` on a profile this client has seen encrypted,
  including a switch to `"none"`, needs explicit user confirmation.
- A `kdf.alg` other than `PBKDF2-SHA256`, or an `iter` below 100,000, is
  refused.
- An epoch that neither meta nor the snapshot introduces is a pending re-key:
  the client waits and retries at the next poll, and after 3 polls stops and
  asks.
- A client that accepted an epoch from `newEpoch` while meta still names an
  older one SETs meta to match, which completes a re-key whose writer crashed.

**Epoch change** (re-key, encryption on or off, schema change, re-seed) is a
commit, not a meta write:

1. The writer keeps its old key and commits the current tree at `Rv+1` under
   the new epoch, with `newEpoch` and `parentHash = ""`. The commit is forced
   even when the tree hash is unchanged.
2. On a loss it decrypts the winner with the old key, re-merges, and retries
   under the new epoch. If the winner already carries a different new epoch,
   another re-key won: the writer stops and asks.
3. Only after the win does it `SET <P>meta` with the new epoch. Then, after
   user confirmation, it DELs `snap:<v-1>` down to `snap:<v-K+1>` by version.

Because epoch changes go through `SET NX` like any commit, two concurrent
re-keys serialize, and no old-epoch commit can follow a new-epoch one.

**Re-seed after a flush.** A nil head, or a head below the last version a
client merged, means the database was flushed or swapped; the client stops and
asks. Re-seeding runs an epoch change that starts numbering at `lastV+1`,
after DELing `snap:<lastV-K+1>` to `snap:<lastV>` by version. A slot that
still holds a foreign-epoch snapshot is foreign data under the commit rules.

## Device entry

A field of `<P>devices`, keyed by deviceId:

```text
{"name":…,"kind":"chrome"|"firefox"|"web","lastCommit":{"v":…,"ts":…}|null}
```

A deviceId is 16 base64url characters, created once per (endpoint, prefix) and
persisted. Readers show unknown kinds as they are. `lastCommit` is the device's
last won commit, not the last time it was seen: polls never write the entry.

## Protocol

Every request is an HTTPS POST to the REST endpoint's `/pipeline` or
`/multi-exec` path with a Bearer token. The protocol uses no Lua and no
`EVAL`. The complete command set is `GET`, `SET`, `DEL`, `EXISTS`, `ZSCORE`,
`ZADD`, `HSET`, `HGETALL`, `HDEL`, `MULTI`, `EXEC` and `PING`; see
[access-control.md](access-control.md).

**Constant `K = 10`.** A writer deletes `snap:<v-K>` when it commits `v`, only
when `v > K`, so the last 10 versions stay readable. All writers must use the
same `K`, because stale-slot detection relies on pruning only below the head.

### Reads

1. `ZSCORE <P>head h` gives the head `H`.
2. `GET <P>snap:<H>`. If it returns nil, newer commits pruned that version
   during the race: re-read the head and retry, up to 3 times.
3. Decode and run [reader validation](#reader-validation).

### Commit

Let `Rv` be the version of the remote snapshot the client merged onto, and
`v = Rv+1`. A client commits only at exactly `Rv+1`, never at a fresher head:
targeting a newer head would skip a commit it never merged and lose that
commit's changes.

Before sending, the client persists `pendingCommit = {v, hash, ts}`. The commit
is one `/multi-exec` transaction:

```text
MULTI
ZSCORE <P>head h                # headBefore, read atomically
SET    <P>snap:<v> <envelope> NX
ZADD   <P>head GT CH <v> h
DEL    <P>snap:<v-K>            # sent only when v > K
EXEC
```

Outcomes:

- **SET = OK and ZADD = 1.** Won.
- **SET = OK and ZADD = 0.** `headBefore ≥ v` while the slot was empty, so the
  slot had been pruned and the client was stale. It DELs its stray
  `snap:<v>` and re-pulls.
- **SET = nil.**
  - If `v ≤ headBefore − K`, the slot holds a stray (another stale writer's
    key, or this client's own after a lost reply), so the client pulls the
    head instead.
  - Otherwise `snap:<v>` is version `v`. The client GETs it as the new `R`. It
    must pass reader validation with `parent = Rv`, and either `parentHash`
    equal to the old `R`'s hash or a `newEpoch` that the epoch rules accept.
  - A failed check means the slot holds foreign data: stop and ask, and offer
    to DEL that one key.
  - A nil GET means the version was pruned meanwhile, so the client re-reads
    the head.
  - After a loss the client re-merges onto the new `R`, with the same base and
    local tree, and commits again at the new `Rv+1`.
- **Any error reply** (`WRONGTYPE`, OOM, quota). Not won. If SET returned OK,
  the client DELs its key, then backs off or stops.
- **Reply lost.** Never re-send blindly; settle `pendingCommit` instead.

After a won commit, and only then, the client sends
`HSET <P>devices <deviceId> <json>` as its own request.

### Settling a pending commit

On the next run, before anything else, the client sends `ZSCORE <P>head h` and
`GET <P>snap:<v>` and compares the snapshot with its own (`hash`, `dev` and
`ts` all equal):

- Its own snapshot, with `H ≥ v` and `v > H − K`: won.
- Its own snapshot, with `v ≤ H − K`: a stray, because pruning would have
  deleted it. DEL it.
- Its own snapshot, with `H < v` (pipeline mode only): send step 2 of the
  pipeline fallback and judge its reply.
- Absent or not its own: not won.

When in doubt, the client treats the commit as not won and re-merges with the
same base and local tree. `pendingCommit` is cleared only after every DEL it
calls for has succeeded.

### Pipeline fallback

`/multi-exec` is the required path. If an endpoint rejects it, the commit is
split into two `/pipeline` requests:

1. `ZSCORE <P>head h` and `SET <P>snap:<v> <envelope> NX`.
2. Only if SET returned OK: `ZADD <P>head GT CH <v> h`, `ZSCORE <P>head h`
   and, when `v > K`, `DEL <P>snap:<v-K>`.

- A loser (SET nil) applies the SET-nil rule above. If it adopts `snap:<v>`
  while `headBefore < v`, a writer stopped between its two steps: after the
  chain check passes, the loser sends `ZADD <P>head GT CH <v> h` so the head
  does not lag.
- On ZADD = 1 the writer won. On ZADD = 0 it reads the second `ZSCORE`: a head
  equal to `v` means a loser raised it to this snapshot, so won; otherwise
  `GET <P>snap:<v+1>` with `parent = v` and `parentHash` equal to its hash
  means won.
- Only when the head is at least `v+K` does the writer DEL its key as a stray.
  Any other combination breaks an invariant: stop and report, deleting
  nothing.

## Compatibility rules

- A reader that meets a `schema` it does not know stops, shows "update
  needed", and never writes. It must not repair, re-seed or overwrite meta.
- The same holds for an unknown `comp` or `enc`.
- A writer writes only the `schema` it implements.
- Within a schema, readers ignore unknown fields in meta, envelopes and device
  entries. Nodes have no optional fields: a new node field needs a new schema.
- A schema change ships only after every client has been updated.

## Writer rules

These apply to every client: the extension and any third-party writer alike.

- **Join:** `GET <P>meta`. When absent, claim the prefix and create meta with
  `SET NX`; if that SET loses, GET meta again. Verify `check` when encrypted.
  Register in `<P>devices`.
- Commit only at `Rv+1` onto the snapshot actually merged, with the
  transaction and settling rules above.
- Never write meta except to create it or to record a won epoch change.
- Never delete any snapshot except `snap:<v-K>` when committing `v`, its own
  stray key, a foreign slot after user confirmation, and the snapshots older
  than a won epoch change after user confirmation.
- Never remove, rename or move a root, and never reuse a gid.
- An edit or a move keeps the node's gid. Delete plus create is only for a real
  delete and a real add.
- After every merge, the working copy becomes the merge result, with any edits
  made during the commit replayed on top of it, before the stored base and
  last version advance. The base is always the remote version this exact
  working copy was derived from.
- A commit that carries a user-approved mass delete lists the approved removal
  roots in `confirmed`.

## Third-party clients

A web app (or any other non-extension client) is a device with kind `"web"`
and a deviceId kept in its own storage.

- It keeps its base, last version, working copy and `pendingCommit` together
  in IndexedDB, keyed by (endpoint, prefix), and settles a pending commit on
  the next load.
- It edits gid-native nodes, so it needs no local id map, and it can represent
  every node type.
- Only one tab writes at a time: every run holds
  `navigator.locks.request("bookmark-sync:" + P)`, and after a commit the tab
  posts on a `BroadcastChannel` so other tabs reload their working copy. A tab
  that does not hold the lock is read-only.
- It should batch edits into one commit, on an explicit save or after a short
  idle, because each commit uploads the whole snapshot and every other device
  downloads it once.
- A view-only client may use a read-only ACL user; it never registers and
  never writes. See [access-control.md](access-control.md#read-only-viewer).
- Browser access to the REST endpoint from another origin depends on CORS; see
  [known-issues.md](known-issues.md).

## Examples

These examples are the repository's format fixtures (`test/fixtures/format/`),
generated for the tests, not taken from a real profile. The shared codec in
`src/core/` decodes every one of them, and the tests check that this page
matches the fixture files. Envelopes and meta are shown pretty-printed; the
stored values are the same JSON without whitespace (only the tree needs
canonical bytes). All examples use the prefix `bookmarks:`.

### Tree

Its canonical text, a single line. It exercises the escaping rules: non-BMP
characters stay literal, a lone surrogate becomes a lowercase escape, quote,
backslash and control characters are escaped as `JSON.stringify` does, and
the last title ends with a literal U+2028 LINE SEPARATOR, which
`JSON.stringify` does not escape. The last bookmark is a `place:` URL,
carried as data.

<!-- fixture: tree -->
```json
{"schema":1,"roots":{"toolbar":[{"g":"bkMark0000000001","t":"b","n":"Example","u":"https://example.com/"},{"g":"folder0000000001","t":"f","n":"Café 日本 😀","c":[{"g":"bkMark0000000002","t":"b","n":"lone \udc00 surrogate, pair 😀","u":"https://example.org/a?b=c#d"},{"g":"sep0000000000001","t":"s","n":""}]}],"menu":[],"other":[{"g":"folderEmpty00001","t":"f","n":"Empty","c":[]},{"g":"bkMark0000000004","t":"b","n":"Quote \" back \\ tab \t nl \n ctl \u0001 ls  ","u":"https://example.net/"}],"mobile":[{"g":"bkMark-_00000003","t":"b","n":"","u":"place:sort=8"}]}}
```

The SHA-256 of its UTF-8 bytes:

<!-- fixture: tree-hash -->
```text
19941021ef8463852f1255f30739cb38e502b35ecc640f99fe9d46215d9356ce
```

### Unencrypted profile

Meta:

<!-- fixture: meta-plain -->
```json
{
  "app": "bookmark-sync",
  "schema": 1,
  "epoch": "b6a0f0d2-3c4e-4f1a-9b7d-5e8c2a1f0d34",
  "enc": "none"
}
```

Version 1, the first version of its epoch, with `comp: "none"` as tests and
hand-made fixtures use it. `data` is the base64 of the canonical bytes above:

<!-- fixture: envelope-none -->
```json
{
  "schema": 1,
  "v": 1,
  "parent": 0,
  "parentHash": "",
  "epoch": "b6a0f0d2-3c4e-4f1a-9b7d-5e8c2a1f0d34",
  "dev": "devFixture000002",
  "ts": 1764720000001,
  "comp": "none",
  "enc": "none",
  "hash": "19941021ef8463852f1255f30739cb38e502b35ecc640f99fe9d46215d9356ce",
  "newEpoch": {
    "enc": "none"
  },
  "data": "eyJzY2hlbWEiOjEsInJvb3RzIjp7InRvb2xiYXIiOlt7ImciOiJia01hcmswMDAwMDAwMDAxIiwidCI6ImIiLCJuIjoiRXhhbXBsZSIsInUiOiJodHRwczovL2V4YW1wbGUuY29tLyJ9LHsiZyI6ImZvbGRlcjAwMDAwMDAwMDEiLCJ0IjoiZiIsIm4iOiJDYWbDqSDml6XmnKwg8J+YgCIsImMiOlt7ImciOiJia01hcmswMDAwMDAwMDAyIiwidCI6ImIiLCJuIjoibG9uZSBcdWRjMDAgc3Vycm9nYXRlLCBwYWlyIPCfmIAiLCJ1IjoiaHR0cHM6Ly9leGFtcGxlLm9yZy9hP2I9YyNkIn0seyJnIjoic2VwMDAwMDAwMDAwMDAwMSIsInQiOiJzIiwibiI6IiJ9XX1dLCJtZW51IjpbXSwib3RoZXIiOlt7ImciOiJmb2xkZXJFbXB0eTAwMDAxIiwidCI6ImYiLCJuIjoiRW1wdHkiLCJjIjpbXX0seyJnIjoiYmtNYXJrMDAwMDAwMDAwNCIsInQiOiJiIiwibiI6IlF1b3RlIFwiIGJhY2sgXFwgdGFiIFx0IG5sIFxuIGN0bCBcdTAwMDEgbHMg4oCoIiwidSI6Imh0dHBzOi8vZXhhbXBsZS5uZXQvIn1dLCJtb2JpbGUiOlt7ImciOiJia01hcmstXzAwMDAwMDAzIiwidCI6ImIiLCJuIjoiIiwidSI6InBsYWNlOnNvcnQ9OCJ9XX19"
}
```

Version 3 of the same profile as a writer writes it, with `comp: "gzip"`. It
carries `parentHash` instead of `newEpoch`, and `confirmed`, because the user
approved a mass delete in this commit. Another gzip implementation produces
different `data` bytes for the same tree; the `hash` stays the same:

<!-- fixture: envelope-gzip -->
```json
{
  "schema": 1,
  "v": 3,
  "parent": 2,
  "parentHash": "272bffeb0883f286e58c7ee65f8e08071b4e0cc0e777b0e346eb367d5c009086",
  "epoch": "b6a0f0d2-3c4e-4f1a-9b7d-5e8c2a1f0d34",
  "dev": "devFixture000001",
  "ts": 1764720000000,
  "comp": "gzip",
  "enc": "none",
  "hash": "19941021ef8463852f1255f30739cb38e502b35ecc640f99fe9d46215d9356ce",
  "confirmed": [
    "folderEmpty00001"
  ],
  "data": "H4sIAAAAAAACA3WQwUrDQBCGX2X4va4mVQ+yUDxIjx48N0E2221TusmG3QkoJdC30IPgSVDwLXwTDz37CNI2UYntHGfg/79vlgg6N4WCHAh45zhALsHO2Ux5yPESM0hki2vlF3E3AwjwZg2BEhKjO1VU1kCghkTOXAUZRWa3PdGuiNCIXdLU2Ynx/5KmbdKVmn680frhZf30Tl/PjysI6EMYpz0M60pDST3RcUyh9t7NFBtBlZr7Lmsfn/OzSF1mQ300+cEMpor/TIcZ2iY0aZMKFKasIcepgOPc/L5rJzkqKr7fJ7k9tGJp19hzO++53dSODSWgTOkFJQmxyihhKi0lJWm2lNSbKrKBPlevB1RLwxG25C6bW9N77PFtW37WK2/TKqu0kcF5Hl5sPtB8A0c35B09AgAA"
}
```

### Encrypted profile

The example passphrase is `test fixture passphrase - not a secret`. The example uses
`iter: 100000`, the minimum, to keep the tests fast; real profiles use
600,000.

Meta. `check.ct` is the AES-GCM encryption of `bookmark-sync` with AAD
`bookmark-sync|bookmarks:|3f1c9a52-7d4e-4b8a-9c61-2e5f0a7b8d94|check`:

<!-- fixture: meta-encrypted -->
```json
{
  "app": "bookmark-sync",
  "schema": 1,
  "epoch": "3f1c9a52-7d4e-4b8a-9c61-2e5f0a7b8d94",
  "enc": "aes-gcm",
  "kdf": {
    "alg": "PBKDF2-SHA256",
    "iter": 100000,
    "salt": "AAECAwQFBgcICQoLDA0ODw=="
  },
  "check": {
    "iv": "AQEBAQEBAQEBAQEB",
    "ct": "1Y2rx8bMX32EQCHDTIPq/cOgQHKvO8ZQLn9nVzg="
  }
}
```

Version 1, the same tree gzipped and then encrypted with AAD
`bookmark-sync|bookmarks:|3f1c9a52-7d4e-4b8a-9c61-2e5f0a7b8d94|1`:

<!-- fixture: envelope-encrypted -->
```json
{
  "schema": 1,
  "v": 1,
  "parent": 0,
  "parentHash": "",
  "epoch": "3f1c9a52-7d4e-4b8a-9c61-2e5f0a7b8d94",
  "dev": "devFixture000003",
  "ts": 1764720000002,
  "comp": "gzip",
  "enc": "aes-gcm",
  "iv": "AgICAgICAgICAgIC",
  "hash": "19941021ef8463852f1255f30739cb38e502b35ecc640f99fe9d46215d9356ce",
  "newEpoch": {
    "enc": "aes-gcm",
    "kdf": {
      "alg": "PBKDF2-SHA256",
      "iter": 100000,
      "salt": "AAECAwQFBgcICQoLDA0ODw=="
    },
    "check": {
      "iv": "AQEBAQEBAQEBAQEB",
      "ct": "1Y2rx8bMX32EQCHDTIPq/cOgQHKvO8ZQLn9nVzg="
    }
  },
  "data": "RzNXQSMncYOC+lhtao/8xc5tWzAUUpPM9/rTb2RfIrztQUwXmBAGOwYICOrE8OJx2gjfWFAcJHDXZZ7CBUCbODF4YdPa0QEzh9qBtVXEVmupXghXsy5L9ugUYlQ2g8JnOY0AxrYlOryjRq8YfBqsqcU2XhtKrZBPjKoa3Ptmdxp46SONhsknbPTpB7yhHA+zmPR7iFbrDcy+yvtU2t4/v23dpVmoWT6RXkFzNPmPN9lASY9I2TaltACG1gBVfhqzNu4XdkYj2Kstg28KSsZXlNBiFSLTEaYjheootUppiei317BY4lVvcZScBwdJ7HcmqlZ6bXG2vBcAr7awQLGUo/Lxefwf4Il8XPEkeGjX33v70ugNJeyeOgNF44xF5j358uEazWkbx3XmwiSgMLu/8r1rDUsOMTOyfnaIO5UVYng36WEypPRk6A=="
}
```

### Device entry

A field value of `bookmarks:devices`:

<!-- fixture: device -->
```json
{
  "name": "Laptop",
  "kind": "firefox",
  "lastCommit": {
    "v": 3,
    "ts": 1764720000000
  }
}
```
