import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { byId, button, createRoot, findAll, flush, hasButton, isShown, makeEvent, type } from './fake-dom.js';
import { createFakeExt, statusReply } from './fake-ext.js';

// store.js belongs to another module; the page only needs load/save.
const store = vi.hoisted(() => ({ settings: null, saved: [] }));
vi.mock('../../src/ext/store.js', () => ({
  loadSettings: vi.fn(async () => ({ ...store.settings })),
  saveSettings: vi.fn(async (_storage, settings) => {
    store.saved.push(settings);
  }),
}));

const { aclCommands, renderOptions } = await import('../../ui/options.js');
const { ALLOWED_COMMANDS } = await import('../../src/core/protocol.js');

const ACCESS_DOC = 'https://github.com/redisusers/bookmark-sync/blob/main/docs/access-control.md';
const TOKEN = 'example-token-not-real';

const STOP_REASONS = [
  'prefix-in-use', 'update-needed', 'flushed', 'noperm', 'auth', 'needs-passphrase', 'wrong-passphrase',
  'epoch-confirm', 'bad-kdf', 'pending-rekey', 'rekey-conflict', 'foreign-slot', 'invalid-snapshot', 'invariant',
  'needs-confirm', 'roots-changed', 'no-access', 'backoff',
];

function configured(overrides = {}) {
  return {
    endpoint: 'https://example-db.upstash.io',
    token: TOKEN,
    prefix: 'bookmarks:',
    pollMinutes: 5,
    deviceName: 'laptop',
    rootSet: null,
    commitMode: 'multi-exec',
    ...overrides,
  };
}

const input = (root, name) => {
  const found = findAll(root, (el) => el.tagName === 'INPUT' && el.getAttribute('name') === name);
  expect(found).toHaveLength(1);
  return found[0];
};
const messageOf = (root, el) => byId(root, el.getAttribute('aria-describedby'));
const statusText = (root) => findAll(root, (el) => el.getAttribute('class') === 'status-text')[0].textContent;
const alertText = (root) => findAll(root, (el) => el.getAttribute('role') === 'alert')[0].textContent;
const noticeText = (root) => findAll(root, (el) => el.getAttribute('class') === 'notice')[0].textContent;
const section = (root, headingId) => findAll(root, (el) => el.tagName === 'SECTION' && el.getAttribute('aria-labelledby') === headingId)[0];

let ext;
async function render(handlers = {}, opts = {}) {
  ext = createFakeExt({
    handlers: { status: statusReply(), 'list-devices': { self: 'dev-a', devices: {} }, ...handlers },
    ...opts,
  });
  vi.stubGlobal('chrome', ext.api);
  const root = createRoot();
  await renderOptions(root);
  return root;
}

async function confirm(root, label, yesLabel) {
  button(root, label).click();
  button(root, yesLabel).click();
  await flush();
}

beforeEach(() => {
  store.settings = configured();
  store.saved = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('aclCommands', () => {
  it('prints the design commands for the default prefix', () => {
    expect(aclCommands('bookmarks:')).toEqual([
      'ACL GENTOKEN bookmark-sync',
      'ACL SETUSER bookmark-sync on ><token> ~bookmarks:* -@all +get +set +del +exists +zscore +zadd +hset +hgetall +hdel +multi +exec +ping',
      'ACL RESTTOKEN bookmark-sync <token>',
    ]);
  });

  it('builds the allowlist from ALLOWED_COMMANDS and fills the prefix and user', () => {
    const [, setuser] = aclCommands('bookmarks-work:', 'bm-work');
    expect(setuser).toContain('~bookmarks-work:* ');
    expect(setuser.startsWith('ACL SETUSER bm-work on ')).toBe(true);
    expect(setuser.match(/\+\w+/g)).toEqual(ALLOWED_COMMANDS.map((c) => `+${c}`));
  });

  it('refuses a prefix or user that could widen the key pattern', () => {
    expect(() => aclCommands('book*')).toThrow(TypeError);
    expect(() => aclCommands('')).toThrow(TypeError);
    expect(() => aclCommands('a b:')).toThrow(TypeError);
    expect(() => aclCommands('bookmarks:', 'x on ~*')).toThrow(TypeError);
  });
});

describe('renderOptions', () => {
  it('renders every section with the saved settings and the ACL for the prefix', async () => {
    const root = await render();
    for (const id of ['status-h', 'review-h', 'conn-h', 'acl-h', 'enc-h', 'roots-h', 'dev-h', 'conf-h', 'backup-h']) {
      expect(byId(root, id).tagName).toBe('H2');
    }
    expect(input(root, 'endpoint').value).toBe('https://example-db.upstash.io');
    expect(input(root, 'token').getAttribute('type')).toBe('password');
    expect(input(root, 'passphrase').getAttribute('type')).toBe('password');
    expect(input(root, 'prefix').value).toBe('bookmarks:');
    expect(input(root, 'pollMinutes').value).toBe('5');
    const acl = findAll(root, (el) => el.tagName === 'CODE')[0];
    expect(acl.textContent).toBe(aclCommands('bookmarks:').join('\n'));
    expect(section(root, 'review-h').hidden).toBe(true);
    expect(statusText(root)).toBe('Up to date.');
    expect(section(root, 'status-h').textContent).toContain('Synced version: 7');
  });

  it('labels every input', async () => {
    const root = await render();
    for (const el of findAll(root, (e) => e.tagName === 'INPUT')) {
      const labels = findAll(root, (l) => l.tagName === 'LABEL' && l.getAttribute('for') === el.getAttribute('id'));
      expect(labels, el.getAttribute('name')).toHaveLength(1);
    }
  });

  it('says when the extension is not set up', async () => {
    store.settings = configured({ endpoint: '', token: '' });
    const root = await render({ status: statusReply({ configured: false, last: null, lastV: 0 }) });
    expect(statusText(root)).toContain('Not set up yet');
    expect(section(root, 'dev-h').textContent).toContain('Not connected yet.');
    expect(ext.sentTypes()).not.toContain('list-devices');
  });

  describe('prefix field', () => {
    it.each([
      ['', 'Enter a prefix.'],
      ['x'.repeat(65), 'at most 64'],
      ['book marks:', 'Use only letters'],
      ['bookmarks*', 'Use only letters'],
      ['a|b:', 'Use only letters'],
    ])('rejects %j', async (value, text) => {
      const root = await render();
      const prefix = input(root, 'prefix');
      type(prefix, value);
      expect(prefix.getAttribute('aria-invalid')).toBe('true');
      expect(messageOf(root, prefix).textContent).toContain(text);
      expect(messageOf(root, prefix).getAttribute('class')).toContain('error');
      expect(findAll(root, (el) => el.tagName === 'CODE')[0].textContent).toBe('');
      expect(section(root, 'acl-h').textContent).toContain('Enter a valid prefix');
    });

    it('warns without rejecting when the prefix lacks a trailing colon, and updates the ACL', async () => {
      const root = await render();
      const prefix = input(root, 'prefix');
      type(prefix, 'bookmarks-home');
      expect(prefix.hasAttribute('aria-invalid')).toBe(false);
      expect(messageOf(root, prefix).textContent).toContain('does not end with ":"');
      expect(messageOf(root, prefix).getAttribute('class')).toContain('warning');
      expect(findAll(root, (el) => el.tagName === 'CODE')[0].textContent).toContain('~bookmarks-home* ');
    });
  });

  describe('saving the connection', () => {
    const submit = (root) => {
      const form = findAll(root, (el) => el.tagName === 'FORM')[0];
      const event = makeEvent('submit');
      form.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };

    it('requests the endpoint origin inside the gesture, then saves and notifies the background', async () => {
      store.settings = configured({ endpoint: '', token: '' });
      const root = await render();
      type(input(root, 'endpoint'), ' https://new-db.upstash.io/some/path ');
      type(input(root, 'token'), TOKEN);
      type(input(root, 'prefix'), 'bookmarks-home:');
      type(input(root, 'deviceName'), ' desktop ');
      type(input(root, 'pollMinutes'), '15');
      submit(root);
      // Synchronous: no await may come before the request, or Firefox drops the gesture.
      expect(ext.api.permissions.request).toHaveBeenCalledWith({ origins: ['https://new-db.upstash.io/*'] });
      await flush();
      expect(store.saved).toEqual([configured({
        endpoint: 'https://new-db.upstash.io/some/path', prefix: 'bookmarks-home:', deviceName: 'desktop', pollMinutes: 15,
      })]);
      expect(ext.sentTypes()).toContain('settings-changed');
      expect(ext.api.permissions.remove).not.toHaveBeenCalled();
      expect(noticeText(root)).toBe('Saved.');
    });

    it('drops the old origin permission when the endpoint moves to another origin', async () => {
      const root = await render();
      type(input(root, 'endpoint'), 'https://other-db.upstash.io');
      submit(root);
      await flush();
      expect(ext.api.permissions.remove).toHaveBeenCalledWith({ origins: ['https://example-db.upstash.io/*'] });
    });

    it('keeps the permission when only the prefix changes', async () => {
      const root = await render();
      type(input(root, 'prefix'), 'bookmarks-work:');
      submit(root);
      await flush();
      expect(store.saved).toHaveLength(1);
      expect(ext.api.permissions.remove).not.toHaveBeenCalled();
    });

    it('merges the form into the settings as stored at save time', async () => {
      const root = await render();
      store.settings = configured({ rootSet: 'account', commitMode: 'pipeline' });
      type(input(root, 'deviceName'), 'desktop');
      submit(root);
      await flush();
      expect(store.saved).toEqual([configured({ rootSet: 'account', commitMode: 'pipeline', deviceName: 'desktop' })]);
    });

    it('saves a prefix that only has the colon warning', async () => {
      const root = await render();
      type(input(root, 'prefix'), 'bookmarks');
      submit(root);
      await flush();
      expect(store.saved[0].prefix).toBe('bookmarks');
    });

    it('saves nothing when the permission is refused', async () => {
      const root = await render({}, { grant: false });
      submit(root);
      await flush();
      expect(store.saved).toEqual([]);
      expect(ext.sentTypes()).not.toContain('settings-changed');
      expect(alertText(root)).toContain('was not allowed');
    });

    it.each([
      ['endpoint', 'not a url', 'Enter the full REST URL'],
      ['endpoint', 'http://example-db.upstash.io', 'must use https'],
      ['endpoint', 'https://user:pw@example-db.upstash.io', 'not in the URL'],
      ['token', '', 'Enter the REST token'],
      ['token', 'two words', 'cannot contain spaces'],
      ['pollMinutes', '0', 'from 1 to 15'],
      ['pollMinutes', '16', 'from 1 to 15'],
      ['pollMinutes', '2.5', 'from 1 to 15'],
      ['prefix', 'bad prefix', 'Use only letters'],
    ])('rejects %s = %j before asking for any permission', async (name, value, text) => {
      const root = await render();
      const el = input(root, name);
      type(el, value);
      submit(root);
      await flush();
      expect(ext.api.permissions.request).not.toHaveBeenCalled();
      expect(store.saved).toEqual([]);
      expect(el.getAttribute('aria-invalid')).toBe('true');
      expect(el.focused).toBe(true);
      expect(messageOf(root, el).textContent).toContain(text);
      expect(alertText(root)).toContain('Fix the marked fields');
    });
  });

  describe('status', () => {
    it.each(STOP_REASONS)('explains the stop reason %s', async (stop) => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop, message: 'detail from the session', commands: 2 } }) });
      const text = statusText(root);
      expect(text.startsWith('Sync stopped: ')).toBe(true);
      expect(text.length).toBeGreaterThan('Sync stopped: '.length + stop.length + 10);
      expect(section(root, 'status-h').textContent).toContain('detail from the session');
    });

    it('links the access-control guide on NOPERM', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'noperm', commands: 1 } }) });
      const links = findAll(section(root, 'status-h'), (el) => el.tagName === 'A');
      expect(links.map((a) => a.getAttribute('href'))).toEqual([ACCESS_DOC]);
      expect(links[0].getAttribute('rel')).toContain('noopener');
    });

    it('points to the passphrase field when one is needed', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'wrong-passphrase', commands: 1 } }) });
      button(root, 'Enter passphrase').click();
      expect(input(root, 'passphrase').focused).toBe(true);
    });

    it('re-seeds after a flush only after confirmation, encrypted when a passphrase is entered', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
      button(root, 'Re-seed the server from this device').click();
      button(root, 'Cancel').click();
      expect(ext.sentTypes()).not.toContain('epoch-change');
      input(root, 'passphrase').value = 'correct horse';
      await confirm(root, 'Re-seed the server from this device', 'Yes, re-seed');
      expect(ext.sent.at(-2)).toEqual({ type: 'epoch-change', enc: 'aes-gcm', passphrase: 'correct horse', reseed: true });
      expect(input(root, 'passphrase').value).toBe('');
    });

    it('re-seeds unencrypted when no passphrase is entered', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
      await confirm(root, 'Re-seed the server from this device', 'Yes, re-seed');
      expect(ext.sent).toContainEqual({ type: 'epoch-change', enc: 'none', reseed: true });
    });

    it('re-seeds an encrypted profile only with a passphrase, or through its own plain-text confirmation', async () => {
      const root = await render({ status: statusReply({ encrypted: true, last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
      await confirm(root, 'Re-seed the server from this device', 'Yes, re-seed');
      expect(ext.sentTypes()).not.toContain('epoch-change');
      expect(input(root, 'passphrase').getAttribute('aria-invalid')).toBe('true');
      await confirm(root, 'Re-seed without encryption', 'Yes, store them in plain text');
      expect(ext.sent).toContainEqual({ type: 'epoch-change', enc: 'none', reseed: true, allowWeaken: true });
    });

    it('waits for an explicit first sync and says how to choose encryption', async () => {
      const root = await render({ status: statusReply({ started: false, encrypted: null, last: null, lastV: 0 }) });
      expect(statusText(root)).toMatch(/Waiting for the first sync.*Unlock/);
    });

    it('offers to delete the old snapshots left by an encryption change', async () => {
      const root = await render({ status: statusReply({ staleVersions: [4, 5, 6] }) });
      expect(section(root, 'status-h').textContent).toContain('3 older copies');
      button(root, 'Delete 3 old snapshots from the server').click();
      button(root, 'Cancel').click();
      expect(ext.sentTypes()).not.toContain('delete-stale');
      await confirm(root, 'Delete 3 old snapshots from the server', 'Yes, delete them');
      expect(ext.sentTypes()).toContain('delete-stale');
    });

    it('asks for the endpoint permission again on no-access, inside the click', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'no-access', commands: 1 } }) });
      button(root, 'Allow access again').click();
      expect(ext.api.permissions.request).toHaveBeenCalledWith({ origins: ['https://example-db.upstash.io/*'] });
      await flush();
      expect(ext.sentTypes()).toContain('sync-now');
    });

    it('deletes a foreign slot after confirmation', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'foreign-slot', commands: 1 } }) });
      await confirm(root, 'Delete the foreign snapshot', 'Yes, delete it');
      expect(ext.sentTypes()).toContain('delete-foreign-slot');
    });

    it('accepts another device\'s weaker encryption only after confirmation', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'epoch-confirm', commands: 1 } }) });
      button(root, 'Accept the weaker encryption').click();
      button(root, 'Cancel').click();
      expect(ext.sentTypes()).not.toContain('confirm-weaken');
      await confirm(root, 'Accept the weaker encryption', 'Yes, accept it');
      expect(ext.sentTypes()).toContain('confirm-weaken');
    });

    it('shows the message of a stop without a reason', async () => {
      const root = await render({ status: statusReply({ last: { status: 'stopped', message: 'injected failure', commands: 0 } }) });
      expect(statusText(root)).toContain('Sync stopped');
      expect(section(root, 'status-h').textContent).toContain('injected failure');
    });

    it('shows the backoff and syncs on demand', async () => {
      const root = await render({ status: statusReply({ backoffUntil: Date.now() + 60_000 }) });
      expect(section(root, 'status-h').textContent).toContain('Paused after errors until');
      button(root, 'Sync now').click();
      await flush();
      expect(ext.sentTypes().filter((t) => t === 'sync-now')).toHaveLength(1);
      expect(ext.sentTypes().at(-1)).toBe('status');
      expect(noticeText(root)).toBe('Sync finished.');
      expect(button(root, 'Sync now').disabled).toBe(false);
    });

    it('shows an error reply from the background', async () => {
      const root = await render({ 'sync-now': { error: 'Network is down.' } });
      button(root, 'Sync now').click();
      await flush();
      expect(alertText(root)).toBe('Network is down.');
      expect(isShown(findAll(root, (el) => el.getAttribute('role') === 'alert')[0])).toBe(true);
    });

    it('reports a background that does not answer', async () => {
      const root = await render({ status: () => undefined });
      expect(statusText(root)).toContain('did not answer');
    });
  });

  describe('mass-delete review', () => {
    const needsConfirm = [
      { gid: 'AAAAAAAAAAAAAAAA', t: 'f', n: '<img src=x onerror=alert(1)>', count: 120, side: 'local' },
      { gid: 'BBBBBBBBBBBBBBBB', t: 'b', n: 'Docs', u: 'javascript:alert(1)', count: 1, side: 'remote' },
    ];

    it('lists the held removals as plain text', async () => {
      const root = await render({ status: statusReply({ needsConfirm, last: { status: 'stopped', stop: 'needs-confirm', commands: 1 } }) });
      const review = section(root, 'review-h');
      expect(review.hidden).toBe(false);
      const items = findAll(review, (el) => el.tagName === 'LI');
      expect(items).toHaveLength(2);
      expect(items[0].textContent).toContain('Folder: <img src=x onerror=alert(1)>');
      expect(items[0].textContent).toContain('120 item(s)');
      expect(items[0].textContent).toContain('deleted on this device');
      expect(items[1].textContent).toContain('javascript:alert(1)');
      expect(items[1].textContent).toContain('deleted from the server');
      expect(findAll(review, (el) => el.tagName === 'A')).toEqual([]);
      expect(section(root, 'status-h').textContent).toContain('2 deletion(s) wait for review');
    });

    it('approves only after the second click', async () => {
      const root = await render({ status: statusReply({ needsConfirm }) });
      const review = section(root, 'review-h');
      button(review, 'Approve these deletions').click();
      expect(ext.sentTypes()).not.toContain('approve');
      expect(button(review, 'Cancel').focused).toBe(true);
      button(review, 'Yes, delete them').click();
      await flush();
      expect(ext.sentTypes()).toContain('approve');
      expect(noticeText(root)).toContain('approved');
    });

    it('offers both replace actions in the review', async () => {
      const root = await render({ status: statusReply({ needsConfirm }) });
      const review = section(root, 'review-h');
      await confirm(review, 'Replace local with remote', 'Yes, replace local');
      await confirm(review, 'Replace remote with local', 'Yes, replace remote');
      expect(ext.sentTypes()).toEqual(expect.arrayContaining(['replace-local', 'replace-remote']));
    });
  });

  describe('encryption', () => {
    it('unlocks with the passphrase and clears the field', async () => {
      const root = await render();
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(ext.sent).toContainEqual({ type: 'set-passphrase', passphrase: 'correct horse' });
      expect(input(root, 'passphrase').value).toBe('');
    });

    it('asks for a passphrase instead of sending an empty one', async () => {
      const root = await render();
      button(root, 'Unlock').click();
      await confirm(root, 'Encrypt with this passphrase', 'Yes, encrypt');
      expect(ext.sentTypes()).not.toContain('set-passphrase');
      expect(ext.sentTypes()).not.toContain('epoch-change');
      const field = input(root, 'passphrase');
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(messageOf(root, field).textContent).toBe('Enter the passphrase.');
    });

    it('turns encryption on and off through confirmed epoch changes', async () => {
      const root = await render();
      input(root, 'passphrase').value = 'correct horse';
      await confirm(root, 'Encrypt with this passphrase', 'Yes, encrypt');
      await confirm(root, 'Turn encryption off', 'Yes, turn it off');
      const epochs = ext.sent.filter((m) => m.type === 'epoch-change');
      expect(epochs).toEqual([
        { type: 'epoch-change', enc: 'aes-gcm', passphrase: 'correct horse' },
        { type: 'epoch-change', enc: 'none', allowWeaken: true },
      ]);
      expect(noticeText(root)).toMatch(/older copies stay on the server/);
    });

    it('reports a stopped run as an error, not as success', async () => {
      const root = await render({ 'set-passphrase': { status: 'stopped', stop: 'wrong-passphrase', message: 'no', commands: 2, encrypted: true } });
      input(root, 'passphrase').value = 'wrong';
      button(root, 'Unlock').click();
      await flush();
      expect(noticeText(root)).toBe('');
      expect(alertText(root)).toMatch(/^Sync stopped: The passphrase is wrong/);
    });

    it('says when Unlock met a profile that is not encrypted', async () => {
      const root = await render({ 'set-passphrase': { status: 'pulled', v: 3, commands: 3, encrypted: false } });
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(noticeText(root)).toMatch(/not encrypted, so the passphrase was not used/);
      ext.handlers['set-passphrase'] = { status: 'pushed', v: 1, commands: 8, encrypted: true };
      input(root, 'passphrase').value = 'correct horse';
      button(root, 'Unlock').click();
      await flush();
      expect(noticeText(root)).toBe('Passphrase set.');
    });
  });

  it('picks the root set', async () => {
    store.settings = configured({ rootSet: 'account' });
    const root = await render();
    const radios = findAll(section(root, 'roots-h'), (el) => el.getAttribute('type') === 'radio');
    expect(radios.map((r) => [r.value, r.checked])).toEqual([['local', false], ['account', true]]);
    radios[0].dispatchEvent(makeEvent('change'));
    await flush();
    expect(ext.sent).toContainEqual({ type: 'pick-roots', rootSet: 'local' });
  });

  describe('devices', () => {
    const devices = {
      'dev-a': { name: 'laptop', kind: 'chrome', lastCommit: { v: 7, ts: 1_700_000_000_000 } },
      'dev-b': { name: '<b>desktop</b>', kind: 'firefox', lastCommit: null },
    };

    it('lists devices and forgets another one after confirmation', async () => {
      const root = await render({ 'list-devices': { self: 'dev-a', devices } });
      const list = section(root, 'dev-h');
      const items = findAll(list, (el) => el.tagName === 'LI');
      expect(items[0].textContent).toContain('laptop (chrome, this device): last commit v7');
      expect(items[1].textContent).toContain('<b>desktop</b> (firefox): no commits yet');
      expect(hasButton(items[0], 'Forget')).toBe(false);
      await confirm(items[1], 'Forget', 'Yes, forget it');
      expect(ext.sent).toContainEqual({ type: 'forget-device', deviceId: 'dev-b' });
      expect(ext.sentTypes().filter((t) => t === 'list-devices')).toHaveLength(2);
    });

    it('shows an empty registry and load errors', async () => {
      let root = await render({ 'list-devices': { self: null, devices: {} } });
      expect(section(root, 'dev-h').textContent).toContain('No devices registered yet.');
      root = await render({ 'list-devices': { error: 'Not allowed.' } });
      expect(section(root, 'dev-h').textContent).toContain('Could not load devices: Not allowed.');
    });
  });

  it('shows the conflict log', async () => {
    const conflicts = [
      { gid: 'AAAAAAAAAAAAAAAA', field: 'n', base: 'Old', local: 'Mine', remote: 'Theirs' },
      { gid: 'BBBBBBBBBBBBBBBB', field: 'parent', base: null, local: 'toolbar', remote: 'other' },
    ];
    let root = await render();
    expect(section(root, 'conf-h').textContent).toContain('No conflicts.');
    root = await render({ status: statusReply({ conflicts }) });
    const rows = findAll(section(root, 'conf-h'), (el) => el.tagName === 'TR').slice(1);
    expect(rows.map((r) => r.children.map((c) => c.textContent))).toEqual([
      ['Title', 'Old', 'Theirs', 'Mine'],
      ['Folder', '(none)', 'other', 'toolbar'],
    ]);
  });

  describe('backup', () => {
    it('downloads the backup JSON as a file', async () => {
      const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const root = await render({ backup: { json: '{"id":"0"}' } });
      const clicks = [];
      const origAppend = root.append.bind(root);
      root.append = (...nodes) => {
        for (const n of nodes) n.addEventListener?.('click', () => clicks.push(n));
        origAppend(...nodes);
      };
      button(root, 'Download backup').click();
      await flush();
      const blob = createObjectURL.mock.calls[0][0];
      expect(await blob.text()).toBe('{"id":"0"}');
      expect(clicks).toHaveLength(1);
      expect(clicks[0].getAttribute('href')).toBe('blob:backup');
      expect(clicks[0].getAttribute('download')).toMatch(/^bookmark-sync-backup-\d{4}-\d{2}-\d{2}\.json$/);
      expect(clicks[0].parentNode).toBe(null);
      expect(noticeText(root)).toBe('Backup downloaded.');
    });

    it('downloads the earlier backup through its own message', async () => {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:backup');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const root = await render({ 'first-sync-backup': { json: '{"id":"0"}', ts: 1 } });
      button(root, 'Download the earlier backup').click();
      await flush();
      expect(ext.sentTypes()).toContain('first-sync-backup');
      expect(ext.sentTypes()).not.toContain('backup');
      expect(noticeText(root)).toBe('Earlier backup downloaded.');
    });

    it('reports a failed backup', async () => {
      const root = await render({ backup: { error: 'Could not read bookmarks.' } });
      button(root, 'Download backup').click();
      await flush();
      expect(alertText(root)).toBe('Could not read bookmarks.');
    });
  });

  it('replaces local or remote from the backup section after confirmation', async () => {
    const root = await render();
    const backup = section(root, 'backup-h');
    button(backup, 'Replace local with remote').click();
    expect(ext.sentTypes()).not.toContain('replace-local');
    button(backup, 'Cancel').click();
    expect(button(backup, 'Replace local with remote').focused).toBe(true);
    await confirm(backup, 'Replace remote with local', 'Yes, replace remote');
    expect(ext.sentTypes()).toContain('replace-remote');
    expect(ext.sentTypes()).not.toContain('replace-local');
  });

  it('has no side effects on import outside the options page', async () => {
    expect(globalThis.document).toBeUndefined();
    await import('../../ui/options.js');
  });
});
