# Development

## Requirements

- Node.js 22 or later, with the npm that ships with it.
- Chrome or Firefox (140 or later) to load the extension.

The extension has no runtime dependencies. Development tools (ESLint,
Vitest, web-ext) are dev dependencies.

## Setup

```sh
git clone https://github.com/redisusers/bookmark-sync.git
cd bookmark-sync
npm ci
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run lint` | ESLint over the whole repo, with JSDoc checks. |
| `npm test` | All Vitest tests, once. |
| `npx vitest` | Vitest in watch mode. |
| `npm run build` | Builds `dist/chrome` and `dist/firefox`. |
| `npm run build:chrome` | Builds `dist/chrome` only. |
| `npm run build:firefox` | Builds `dist/firefox` only. |
| `npm run lint:firefox` | Builds Firefox, then runs `web-ext lint` on it. |

`npm run lint:firefox` reports one expected warning: Firefox for Android does
not support `data_collection_permissions`. The extension is desktop-only,
because Firefox for Android has no bookmarks API.

## Load the unpacked extension

Run `npm run build` first, and again after every change.

**Chrome**

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick `dist/chrome`.
4. After a rebuild, click the reload icon on the extension's card.

**Firefox**

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and pick `dist/firefox/manifest.json`.
3. After a rebuild, click **Reload**. A temporary add-on is removed when
   Firefox closes.

Or run it in a fresh Firefox profile that reloads on changes:

```sh
npx web-ext run --source-dir dist/firefox
```

The service worker (Chrome) or background page (Firefox) logs to its own
console: **Inspect views: service worker** on Chrome, **Inspect** on Firefox.

## Layout

| Path | Contents |
| --- | --- |
| `src/core/` | Everything a non-extension client needs: REST client, keys, codec, crypto, merge, guard, protocol and the sync session. No extension APIs; ESLint enforces it. Exported as `bookmark-sync/core`. |
| `src/ext/` | The extension: root mapping, local tree, matching, apply, storage, engine and background listeners. |
| `ui/` | Options page and popup. |
| `scripts/build.js` | Writes `dist/<browser>` with a per-browser manifest. |
| `test/` | Vitest tests, with fake Upstash and fake bookmarks APIs in `test/fakes/`. |
| `docs/` | User and format documentation. |

The stored format is a public contract: a change to it follows
[data-format.md](data-format.md#compatibility-rules). A new Redis command also
needs [access-control.md](access-control.md) and the options page updated in
the same change.

## Tests against a real Redis

The unit tests use fakes and need no network. To try the extension against
your own Redis, run Redis or Valkey with
[serverless-redis-http](https://github.com/hiett/serverless-redis-http) locally
and create the ACL user from [access-control.md](access-control.md). Never
commit a real token: `.env*` files are ignored by git.

`npm run test:live` runs `test/live/live.test.js` against such an endpoint. It
is skipped unless `BSYNC_LIVE_URL` (the REST URL) and `BSYNC_LIVE_TOKEN` (a
token for an ACL user with exactly the allowlist on `~bookmarks:*`) are set.
Each run writes under its own `bookmarks:live-<random>:` prefix and deletes
those keys at the end. It checks the wire shapes, the ACL allowlist (`NOPERM`
for a command or key outside it), the commit protocol between 2 devices and
a 1 MB snapshot. `npm test` skips it.

## CI

GitHub Actions runs `npm ci`, `npm run lint`, `npm test` and `npm run build`
on every push and pull request to `main`.
