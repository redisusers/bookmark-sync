# bookmark-sync

A Chrome and Firefox extension that syncs your bookmarks between browsers and
devices through a Redis you bring: an [Upstash](https://upstash.com) database
over its REST API, or your own Redis or Valkey behind
[serverless-redis-http](https://github.com/hiett/serverless-redis-http). There
is no server or account of ours. Edits made offline or on several devices at
once are merged, and optional end-to-end encryption keeps your bookmarks
unreadable to the database.

## Quick start

1. **Install.** Build the extension and load it unpacked (Node.js 22+):

   ```sh
   git clone https://github.com/redisusers/bookmark-sync.git
   cd bookmark-sync
   npm ci
   npm run build
   ```

   Load `dist/chrome` from `chrome://extensions` (Developer mode, **Load
   unpacked**), or `dist/firefox/manifest.json` from
   `about:debugging#/runtime/this-firefox`. Details:
   [docs/development.md](docs/development.md#load-the-unpacked-extension).

2. **Create an Upstash database.** In the [Upstash console](https://console.upstash.com),
   create a Redis database. The free tier is enough for a typical user; see
   [Limits](#limits). Keep eviction off (the default). Note its REST URL, which
   looks like `https://<db>.upstash.io`.

3. **Create an ACL user.** Do not give the extension the database's default
   token. In the database's CLI, run:

   ```text
   ACL GENTOKEN bookmark-sync
   ACL SETUSER bookmark-sync on ><password> ~bookmarks:* -@all +get +set +del +exists +zscore +zadd +hset +hgetall +hdel +multi +exec +ping
   ACL RESTTOKEN bookmark-sync <password>
   ```

   `<password>` is what `ACL GENTOKEN` returned; `ACL RESTTOKEN` returns the
   REST token. For a self-hosted Redis or another prefix, see
   [docs/access-control.md](docs/access-control.md).

4. **Connect.** Open the extension's options, paste the REST URL and the REST
   token, and allow access to that URL when the browser asks.

5. **Pick a prefix.** Every key the extension writes starts with the prefix,
   `bookmarks:` by default, so the database can hold other data too. Use the
   same prefix on every device that should share bookmarks; a different prefix
   is a separate bookmark profile. The ACL user's key pattern (`~bookmarks:*`)
   must match it.

6. Start the first sync yourself; nothing syncs before it. Press **Sync
   now** to store the bookmarks in plain text, or, for end-to-end encryption,
   enter a passphrase under **Encryption** and press **Unlock**: on a new
   profile that creates it encrypted, and on an encrypted one it unlocks it.
   Before its first sync, each device saves a backup of its bookmarks, and
   merges them with what is already in the database: nothing is deleted.

## Limits

With 5,000 bookmarks, 20 changes a day and 3 devices open 12 hours a day, the
extension uses about 4% of Upstash's free monthly commands and 7% of its
bandwidth. Bandwidth is the limit that binds first. The formula and more
examples are in [docs/limits.md](docs/limits.md).

## Documentation

- [Access control](docs/access-control.md): ACL users for Upstash and
  self-hosted Redis, read-only viewers, nested prefixes.
- [Limits](docs/limits.md): command and bandwidth budget.
- [Data format](docs/data-format.md): the public storage format, for other
  clients.
- [Known issues](docs/known-issues.md)
- [Development](docs/development.md): build, test, load unpacked.

## License

[Apache License 2.0](LICENSE)
