# Known issues and open questions

Entries under Upstash, Browsers, Data size and Web app are not yet checked
against real services or browsers; each says what depends on it. The
serverless-redis-http entries were checked against SRH in front of Valkey 9 by
the live test (`npm run test:live`, see [development.md](development.md#tests-against-a-real-redis)).

## Upstash

- **Billing of `MULTI` and `EXEC`.** It is not documented whether Upstash
  bills `MULTI` and `EXEC` as commands inside `/multi-exec`, or whether a
  pipeline is billed per command. [limits.md](limits.md) shows both cases, the
  second in brackets.
- **ACL rules inside pipelines and transactions.** Upstash's docs say only that
  an ACL user's REST token has that user's permissions. Whether the rules are
  enforced on every command inside `/pipeline` and `/multi-exec`, and whether
  ACL users are available on the free plan, is to be checked against a real
  database before release. See [access-control.md](access-control.md).
- **Response-size limit.** Upstash documents a 10 MB request limit but no
  response limit. This decides when splitting snapshots per root becomes
  necessary rather than optional.

## serverless-redis-http (self-hosted)

- **Endpoint compatibility: confirmed.** SRH serves `/pipeline` and
  `/multi-exec` with Upstash's paths and reply shapes: one `{result}` or
  `{error}` per command, integers as numbers, nil as `null`, `ZSCORE` as a
  string and `HGETALL` as a flat array. A bad token is HTTP 401. Valkey 9
  accepts `ZADD GT CH`, and `SET NX` behaves as on Upstash. The commit
  transaction, a lost `SET NX` race between 2 devices, pruning past
  version 10, a mixed `/multi-exec` and pipeline-mode pair, and a 1 MB
  snapshot all work, so the pipeline fallback is not needed with SRH.
- **ACL user in the connection string: confirmed.** In file mode
  (`SRH_MODE=file`), the `redis://<user>:<password>@<host>:<port>` form in
  [access-control.md](access-control.md#self-hosted-redis-or-valkey) logs in
  as that user, and its rules apply to every command inside `/pipeline` and
  `/multi-exec`.
- **NOPERM inside `/multi-exec` is not named.** In `/pipeline`, a denied
  command or key is a per-command `NOPERM` reply, and sync stops with the
  command's name. A denied `MULTI` or `EXEC` is named too. But when the
  denied command is inside the transaction, SRH returns only
  `EXECABORT Transaction discarded because of previous errors.` (HTTP 400,
  nothing ran), the same reply Valkey gives for a write refused by
  `maxmemory`. The extension cannot tell the two apart, so it backs off as for
  a full database instead of stopping with "not allowed". This happens only
  when the ACL user lacks `SET`, `ZADD` or `DEL`, the writes the commit
  sends, or when its key pattern covers the head but not the snapshots. If
  sync backs off at every
  commit on a database with free memory, check the user against
  [access-control.md](access-control.md#allowed-commands).
- **Errors inside `EXEC` return HTTP 500.** When a command fails while the
  transaction runs (for example `WRONGTYPE`), SRH cannot encode the reply and
  answers HTTP 500 with an empty body, although the commands ran. The
  extension backs off and keeps its pending commit, so the next run settles it
  and deletes a stray snapshot as for a lost reply.
- **CORS.** SRH sends no CORS headers and answers a preflight `OPTIONS` with
  HTTP 404, so a static web app on another origin cannot call it directly. The
  extension is not affected.

## Browsers

- **Minimum alarm period on Firefox.** The minimum `alarms` period for
  Firefox MV3 extensions is not confirmed. It affects only the 1-minute poll
  option.
- **Locked-screen detection on Firefox.** Whether Firefox's
  `idle.queryState` reports `locked` on every desktop OS is not confirmed.
  Where it does not, polls are not skipped while the screen is locked.
- **Default root set on Chrome 134+.** Chrome 134+ can show both account
  bookmarks (synced by Chrome) and local bookmarks. When both exist, the
  extension syncs the local set by default, so it does not fight Chrome Sync;
  you can change this per device in the options. When only one set exists,
  that set is used. Whether users with only account bookmarks expect a
  different default is open.
- **Menu placeholder after a root-set switch on Chrome.** The "Bookmarks
  Menu" folder that holds Firefox's Menu items on Chrome stays where it was
  created, under Other bookmarks of the set that was synced then. After
  switching between the local and the account set, the extension keeps using
  that folder, so the Menu items stay in the other set's Other bookmarks.

## Data size

- **Typical snapshot size.** How large snapshots are in the field is unknown,
  and the extension collects no telemetry. Content-addressed per-root chunks
  (a future schema 2) ship once user reports show compressed snapshots above
  1 MB. Until then each change uploads the whole snapshot; see
  [limits.md](limits.md).

## Web app

- **CORS.** A static web app on another origin needs the REST endpoint to send
  CORS headers. Whether Upstash's REST API sends them is not confirmed; SRH
  does not (see above). The extension is not affected: it uses host
  permissions.
