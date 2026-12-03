// Pins the module contract: every module imports cleanly (no extension
// globals needed) and exports exactly these names. Change this list only
// together with the design's module layout.
import { describe, expect, it } from 'vitest';

const CONTRACT = {
  '../src/core/keys.js': ['DEFAULT_PREFIX', 'HEAD_MEMBER', 'PREFIX_MAX_LENGTH', 'PREFIX_RE', 'VERSION_RE',
    'assertPrefix', 'devicesKey', 'formatVersion', 'headKey', 'metaKey', 'parseVersion', 'snapKey', 'validatePrefix'],
  '../src/core/codec.js': ['APP', 'COMPRESSIONS', 'ENCRYPTIONS', 'FormatError', 'GID_RE', 'ROOT_KEYS', 'SCHEMA',
    'buildMeta', 'canonicalBytes', 'canonicalJson', 'countNodes', 'decodeEnvelope', 'emptyTree', 'encodeEnvelope',
    'fromBase64', 'gunzip', 'gzip', 'hashTree', 'indexTree', 'newEpochId', 'newGid', 'parseDeviceEntry',
    'parseEnvelope', 'parseMeta', 'randomBytes', 'serializeDeviceEntry', 'serializeEnvelope', 'serializeMeta',
    'sha256Hex', 'toBase64', 'validateTree'],
  '../src/core/crypto.js': ['CHECK_PLAINTEXT', 'DEFAULT_ITER', 'IV_BYTES', 'KDF_ALG', 'KEY_DB_NAME', 'MIN_ITER',
    'SALT_BYTES', 'checkAad', 'decrypt', 'deleteKey', 'deriveKey', 'encrypt', 'isAcceptableKdf', 'loadKey',
    'makeCheck', 'newKdfParams', 'saveKey', 'snapshotAad', 'snapshotCipher', 'verifyCheck'],
  '../src/core/redis-rest.js': ['RedisRestError', 'ReplyFailure', 'classifyReplyError', 'createRedisClient', 'unwrap'],
  '../src/core/merge3.js': ['dropNodes', 'merge3', 'reinsertNodes', 'restrictTree'],
  '../src/core/guard.js': ['MIN_REMOVED', 'MIN_ROOTS', 'REMOVED_SHARE', 'ROOTS_SHARE', 'checkGuard', 'confirmedFor',
    'limits', 'removals'],
  '../src/core/protocol.js': ['ALLOWED_COMMANDS', 'K', 'PENDING_REKEY_POLLS', 'ProtocolStop', 'READ_RETRIES',
    'claimPrefix', 'commit', 'createMeta', 'deleteSnapshots', 'forgetDevice', 'join', 'listDevices', 'readHead',
    'readLatest', 'readMeta', 'readSnapshot', 'registerDevice', 'resolveEpoch', 'settle', 'writeMeta'],
  '../src/core/session.js': ['COMMIT_RETRIES', 'approveRemovals', 'resetProfileState', 'runSession'],
  '../src/ext/roots.js': ['CHROME_FOLDER_TYPES', 'CHROME_LEGACY_IDS', 'FIREFOX_ROOT_IDS', 'MENU_PLACEHOLDER_TITLE',
    'checkPinned', 'detectBrowser', 'ensureMenuPlaceholder', 'getExtensionApi', 'isUnrepresentable', 'pickRoots',
    'project', 'rootLocalId', 'unrepresentableIn'],
  '../src/ext/local-tree.js': ['assignGids', 'collectUnmapped', 'emptyIdMap', 'readLocalTree', 'toCanonical'],
  '../src/ext/match.js': ['buildPools', 'matchFirstSync', 'matchUnmapped'],
  '../src/ext/apply.js': ['CREATE_BATCH', 'isPermanentCreateError', 'planApply', 'runApply'],
  '../src/ext/store.js': ['DEFAULT_SETTINGS', 'createExtStore', 'loadSettings', 'saveSettings', 'scopeId'],
  '../src/ext/engine.js': ['LOCK_NAME', 'backupTree', 'createEngine'],
  '../src/ext/background.js': ['ALARM_DEBOUNCE', 'ALARM_POLL', 'backoffMinutes', 'debounceMinutes', 'registerListeners'],
  '../ui/options.js': ['aclCommands', 'renderOptions'],
  '../ui/popup.js': ['renderPopup'],
};

describe('module contract', () => {
  for (const [path, names] of Object.entries(CONTRACT)) {
    it(`${path} exports its contract`, async () => {
      const mod = await import(path);
      expect(Object.keys(mod).sort()).toEqual([...names].sort());
    });
  }

  it('core/index.js re-exports every core module without name clashes', async () => {
    const index = await import('../src/core/index.js');
    const coreNames = Object.entries(CONTRACT).filter(([p]) => p.includes('/core/')).flatMap(([, n]) => n);
    expect(new Set(coreNames).size).toBe(coreNames.length);
    expect(Object.keys(index).sort()).toEqual([...coreNames].sort());
  });

  it('the protocol allowlist matches the design ACL', async () => {
    const { ALLOWED_COMMANDS } = await import('../src/core/protocol.js');
    expect([...ALLOWED_COMMANDS].sort()).toEqual(
      ['del', 'exec', 'exists', 'get', 'hdel', 'hgetall', 'hset', 'multi', 'ping', 'set', 'zadd', 'zscore'],
    );
  });
});
