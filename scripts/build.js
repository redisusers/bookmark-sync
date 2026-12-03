/**
 * Builds the unpacked extension into dist/chrome and dist/firefox: copies
 * src/ and ui/ and writes a per-browser manifest.json.
 * Usage: node scripts/build.js [chrome|firefox]...  (no argument builds both)
 */
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

/**
 * Firefox floor: MV3 (109), `background.type: "module"` (112),
 * `optional_host_permissions` (128), CompressionStream (113), and
 * `gecko.data_collection_permissions` (140, required for new AMO
 * submissions), per MDN browser-compat-data. There is no `gecko_android`
 * key: its presence would offer the extension on Android, which has no
 * bookmarks API. web-ext lint therefore warns that Android 140 lacks
 * `data_collection_permissions`; that warning is expected.
 */
const FIREFOX_MIN_VERSION = '140.0';

const BACKGROUND = 'src/ext/background.js';

/**
 * Manifest keys shared by both browsers.
 * @returns {Record<string, unknown>}
 */
function baseManifest() {
  return {
    manifest_version: 3,
    name: 'bookmark-sync',
    version: pkg.version,
    description: pkg.description,
    permissions: ['bookmarks', 'alarms', 'storage', 'unlimitedStorage', 'notifications', 'idle'],
    optional_host_permissions: ['https://*/*'],
    action: { default_title: 'bookmark-sync', default_popup: 'ui/popup.html' },
    options_ui: { page: 'ui/options.html', open_in_tab: true },
  };
}

/** @type {Record<string, () => Record<string, unknown>>} */
const MANIFESTS = {
  chrome: () => ({
    ...baseManifest(),
    background: { service_worker: BACKGROUND, type: 'module' },
  }),
  firefox: () => ({
    ...baseManifest(),
    background: { scripts: [BACKGROUND], type: 'module' },
    browser_specific_settings: {
      gecko: {
        id: 'bookmark-sync@redisusers',
        strict_min_version: FIREFOX_MIN_VERSION,
        data_collection_permissions: { required: ['none'] },
      },
    },
  }),
};

/**
 * Builds one browser target.
 * @param {string} target
 * @returns {Promise<void>}
 */
async function build(target) {
  const out = path.join(root, 'dist', target);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const dir of ['src', 'ui']) {
    await cp(path.join(root, dir), path.join(out, dir), { recursive: true });
  }
  const manifest = MANIFESTS[target]();
  await writeFile(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`built dist/${target}`);
}

const targets = process.argv.slice(2);
for (const target of targets.length ? targets : Object.keys(MANIFESTS)) {
  if (!MANIFESTS[target]) {
    console.error(`unknown target: ${target} (expected ${Object.keys(MANIFESTS).join(' or ')})`);
    process.exit(1);
  }
  await build(target);
}
