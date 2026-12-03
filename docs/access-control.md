# Access control

Give bookmark-sync its own Redis ACL user instead of the database's default
(Standard) token. The user can reach only the profile's keys and only the
commands the extension sends, so a leaked extension token cannot read or
damage anything else on a shared database.

The options page prints the commands below with your prefix filled in. The
examples use the default prefix `bookmarks:` and the user name
`bookmark-sync`.

## Allowed commands

The extension sends exactly these 12 commands, and nothing else:

`GET`, `SET`, `DEL`, `EXISTS`, `ZSCORE`, `ZADD`, `HSET`, `HGETALL`, `HDEL`,
`MULTI`, `EXEC`, `PING`.

It never sends `KEYS`, `SCAN`, `FLUSHDB`, `FLUSHALL`, `EVAL` or any other
pattern or scripting command. The test suite asserts that the fake Redis never
receives a command outside this list, so a new command in the code fails the
tests until this page and the options page list it too.

A `NOPERM` reply stops sync with "the token is not allowed to run `<command>` on
`<key>`". It is never retried as a transient error: fix the ACL user, then press
"Sync now".
Behind serverless-redis-http, a command denied inside the commit transaction
shows as a backoff instead; see
[known-issues.md](known-issues.md), under serverless-redis-http.

## Upstash

Run these once in the database's CLI in the Upstash console (or over REST with
the Standard token). Upstash accepts only passwords made by `ACL GENTOKEN` and
rejects `nopass`.

1. Generate a password for the user:

   ```text
   ACL GENTOKEN bookmark-sync
   ```

   It returns a password. Below it is written as `<password>`.

2. Create the user, limited to the prefix and the allowed commands:

   <!-- acl: setuser -->
   ```text
   ACL SETUSER bookmark-sync on ><password> ~bookmarks:* -@all +get +set +del +exists +zscore +zadd +hset +hgetall +hdel +multi +exec +ping
   ```

3. Create a REST token for that user:

   ```text
   ACL RESTTOKEN bookmark-sync <password>
   ```

   It returns the REST token. Paste it into the extension's options page,
   together with the database's REST URL (`https://<db>.upstash.io`).

Narrowing a user's rules later applies to every token already issued for it.

## Self-hosted Redis or Valkey

The extension speaks the Upstash REST protocol. For your own Redis 6.2+ or
Valkey, put [serverless-redis-http](https://github.com/hiett/serverless-redis-http)
(SRH) in front of it and serve SRH over HTTPS, for example behind your reverse
proxy at `https://<srh>.example.com`.

1. Create the ACL user in `redis-cli` or `valkey-cli`, with a long random
   password (for example from `openssl rand -hex 32`):

   <!-- acl: setuser-self-hosted -->
   ```text
   ACL SETUSER bookmark-sync on ><password> ~bookmarks:* -@all +get +set +del +exists +zscore +zadd +hset +hgetall +hdel +multi +exec +ping
   ```

   Persist it with `ACL SAVE` (when you use an ACL file) or `CONFIG REWRITE`.

2. Map an SRH token to a connection string that logs in as that user. In
   SRH's file mode, `tokens.json` holds one entry per token; the token is the
   one you paste into the extension, and it should be a long random string:

   ```json
   {
     "<srh-token>": {
       "srh_id": "bookmark-sync",
       "connection_string": "redis://bookmark-sync:<password>@redis:6379",
       "max_connections": 3
     }
   }
   ```

   SRH reads this file from `/app/srh-config/tokens.json` when
   `SRH_MODE=file`. Replace `redis:6379` with your Redis host and port.
   Percent-encode the
   password if it holds characters other than letters and digits.

3. Paste `https://<srh>.example.com` and `<srh-token>` into the options page.

Keep `tokens.json` out of version control, and give each token its own entry
so you can revoke one without the others.

## Read-only viewer

A view-only client, such as a web page that only shows your bookmarks, can use
a second user that can read but never write. It never registers as a device.

<!-- acl: viewer -->
```text
ACL SETUSER bookmark-sync-viewer on ><password> ~bookmarks:* -@all +get +exists +zscore +hgetall +ping
```

On Upstash, generate its password with `ACL GENTOKEN bookmark-sync-viewer` and
its REST token with `ACL RESTTOKEN bookmark-sync-viewer <password>`, as above.

## Nested prefixes

The key pattern `~bookmarks:*` also matches every profile whose prefix starts
with `bookmarks:`, such as `bookmarks:work:`. Profiles never share a key, but a
token for `bookmarks:` can read and write `bookmarks:work:` too.

When profiles need separate tokens, give them sibling prefixes that do not
start with each other, such as `bookmarks-home:` and `bookmarks-work:`, each
with its own user and pattern (`~bookmarks-home:*`, `~bookmarks-work:*`).

## Redis Cluster

On a self-hosted Redis Cluster, `MULTI` needs every key in one hash slot, so
the prefix must carry a hash tag, such as `{bookmarks}:`. Use the same prefix
in the user's key pattern: `~{bookmarks}:*`.

## Eviction

The database must run with eviction off (`maxmemory-policy noeviction`, the
Upstash default). An evicted head or snapshot looks like a flushed database,
and sync stops to ask.
