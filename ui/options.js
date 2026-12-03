/**
 * Options page: endpoint and token (requests the endpoint origin through
 * `permissions.request`), prefix with validation and the ACL commands for it,
 * passphrase, device name, device list, root-set pick, poll interval, status,
 * conflict log, backup download, replace actions and the confirm screen.
 * Talks to the background with `UiMessage` (see `src/ext/background.js`).
 *
 * Replies this page expects from the background, beyond `StatusReply`:
 * - any message may answer `{error: string}` on failure;
 * - `list-devices` answers {@link DevicesReply};
 * - `backup` and `first-sync-backup` answer {@link BackupReply};
 * - the run messages answer a `RunResult`; a stopped one is reported as an error;
 * - `set-passphrase` adds `encrypted` to its `RunResult`;
 * - other success payloads are ignored; the page re-reads `status`.
 * @module ui/options
 */

import { validatePrefix } from '../src/core/keys.js';
import { ALLOWED_COMMANDS } from '../src/core/protocol.js';
import { loadSettings, saveSettings } from '../src/ext/store.js';

/** @import { UiMessage, StatusReply, PassphraseReply } from '../src/ext/background.js' */
/** @import { RunResult } from '../src/core/session.js' */
/** @import { StopReason } from '../src/core/protocol.js' */
/** @import { DeviceEntry } from '../src/core/codec.js' */
/** @import { Conflict } from '../src/core/merge3.js' */
/** @import { RemovalSummary } from '../src/core/guard.js' */
/** @import { Settings } from '../src/ext/store.js' */

/**
 * Reply to `list-devices`: the registry as a plain object (a `Map` does not
 * survive `runtime.sendMessage`), and this device's id.
 * @typedef {object} DevicesReply
 * @property {string | null} self
 * @property {Record<string, DeviceEntry>} devices
 */

/**
 * Reply to `backup` (the bookmarks now) and `first-sync-backup` (the copy kept from
 * before the first sync or the last replace): the full `getTree()` JSON.
 * @typedef {object} BackupReply
 * @property {string} json
 */

const DEFAULT_ACL_USER = 'bookmark-sync';
const ACCESS_DOC_URL = 'https://github.com/redisusers/bookmark-sync/blob/main/docs/access-control.md';
const POLL_MIN = 1;
const POLL_MAX = 15;

/** @type {Record<'empty' | 'too-long' | 'bad-char', string>} */
const PREFIX_ERRORS = {
  'empty': 'Enter a prefix.',
  'too-long': 'The prefix can be at most 64 characters.',
  'bad-char': 'Use only letters, digits and : _ - . / { } (no spaces or * ? [ ] |).',
};

const PREFIX_WARNING =
  'The prefix does not end with ":". It still works, but other tools expect that separator.';

/**
 * User-facing text for every stop reason.
 * @type {Record<StopReason, string>}
 */
const STOP_TEXT = {
  'prefix-in-use': 'The prefix already holds data that is not from bookmark-sync. Pick another prefix.',
  'update-needed': 'The data on the server was written by a newer version. Update the extension.',
  'flushed': 'The server lost its data (flushed or swapped). Re-seed it from this device, or check the endpoint.',
  'noperm': 'The token is not allowed to run a command the extension needs. Check the ACL user.',
  'auth': 'The endpoint rejected the token. Check the token.',
  'needs-passphrase': 'The profile is encrypted. Enter the passphrase under Encryption.',
  'wrong-passphrase': 'The passphrase is wrong. Enter it again under Encryption.',
  'epoch-confirm': 'Another device weakened or removed the encryption. Confirm the change below, or re-encrypt from here.',
  'bad-kdf': 'The server asks for key settings weaker than this extension accepts. Sync is refused.',
  'pending-rekey': 'Another device is changing the encryption. If it does not finish, enter the new passphrase.',
  'rekey-conflict': 'Two devices changed the encryption at once. Sync again to pick up the winner.',
  'foreign-slot': 'A snapshot slot holds data from another epoch. Delete it to continue.',
  'invalid-snapshot': 'A snapshot on the server failed validation. Nothing was changed.',
  'invariant': 'The server data breaks a sync rule. Nothing was changed.',
  'needs-confirm': 'Sync is holding a large deletion until you review it below.',
  'roots-changed': 'The browser bookmark folders changed. Check the bookmark set below.',
  'no-access': 'The extension is not allowed to reach the endpoint. Allow access again.',
  'backoff': 'The server is busy, rate-limited or full. Sync will retry later.',
};

const FIELD_NAMES = { n: 'Title', u: 'URL', parent: 'Folder' };

/**
 * The `ACL GENTOKEN` / `ACL SETUSER` / `ACL RESTTOKEN` commands for a prefix,
 * as the options page prints them.
 * @param {string} prefix A valid prefix; throws a `TypeError` otherwise, so no glob reaches the key pattern.
 * @param {string} [user] ACL user name, default `bookmark-sync`.
 * @returns {string[]}
 */
export function aclCommands(prefix, user = DEFAULT_ACL_USER) {
  if (!validatePrefix(prefix).ok) throw new TypeError(`invalid prefix: ${JSON.stringify(prefix)}`);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(user)) throw new TypeError(`invalid ACL user: ${JSON.stringify(user)}`);
  const allow = ALLOWED_COMMANDS.map((c) => `+${c}`).join(' ');
  return [
    `ACL GENTOKEN ${user}`,
    `ACL SETUSER ${user} on ><token> ~${prefix}* -@all ${allow}`,
    `ACL RESTTOKEN ${user} <token>`,
  ];
}

/**
 * The extension API of the current browser.
 * @returns {typeof chrome}
 */
function extApi() {
  return globalThis.browser ?? globalThis.chrome;
}

/**
 * Sends a message to the background and unwraps the reply.
 * @param {typeof chrome} api
 * @param {UiMessage} message
 * @returns {Promise<unknown>} The reply.
 */
async function send(api, message) {
  const reply = await api.runtime.sendMessage(message);
  if (reply === undefined || reply === null) throw new Error('The background did not answer. Reload the extension.');
  if (typeof reply === 'object' && typeof reply.error === 'string') throw new Error(reply.error);
  return reply;
}

/**
 * Element builder bound to a document. Props: `text` sets textContent,
 * `on<event>` adds a listener, `value`/`checked`/`disabled`/`hidden` set
 * properties, anything else is an attribute (`true` gives an empty one).
 * @param {Document} doc
 * @returns {(tag: string, props?: Record<string, unknown> | null, ...children: Array<Node | string | null | undefined | false>) => HTMLElement & HTMLInputElement}
 */
function builder(doc) {
  return (tag, props, ...children) => {
    const el = doc.createElement(tag);
    for (const [key, value] of Object.entries(props ?? {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'text') el.textContent = String(value);
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (['value', 'checked', 'disabled', 'hidden'].includes(key)) el[key] = value;
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  };
}

/**
 * Checks the endpoint: an https URL without credentials.
 * @param {string} endpoint
 * @returns {string | null} Error text, or null when valid.
 */
function endpointError(endpoint) {
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return 'Enter the full REST URL, such as https://<name>.upstash.io.';
  }
  if (url.protocol !== 'https:') return 'The endpoint must use https.';
  if (url.username || url.password) return 'Put the token in the token field, not in the URL.';
  return null;
}

/**
 * Time of day for an epoch-ms timestamp.
 * @param {number} ms
 * @returns {string}
 */
function timeText(ms) {
  return new Date(ms).toLocaleString();
}

/**
 * Renders the page into `root`.
 * @param {HTMLElement} root
 * @returns {Promise<void>}
 */
export async function renderOptions(root) {
  const api = extApi();
  const storage = api.storage.local;
  const h = builder(root.ownerDocument);
  let uid = 0;
  const id = (/** @type {string} */ name) => `${name}-${++uid}`;

  /** @type {Settings} */
  let settings = await loadSettings(storage);
  /** @type {StatusReply | null} */
  let status = null;

  // Page-level feedback for actions.
  const notice = h('p', { 'role': 'status', 'aria-live': 'polite', 'class': 'notice' });
  const alertBox = h('p', { role: 'alert', class: 'error', hidden: true });

  /**
   * Shows the outcome of an action.
   * @param {string} text
   * @param {boolean} [isError]
   */
  function tell(text, isError = false) {
    alertBox.hidden = !isError;
    alertBox.textContent = isError ? text : '';
    notice.textContent = isError ? '' : text;
  }

  /**
   * Runs an action, reporting its errors, then refreshes the status. A run that
   * stopped is an error too, not a success.
   * @param {string | ((reply: unknown) => string)} done Text shown on success.
   * @param {() => Promise<unknown>} fn
   * @returns {Promise<void>}
   */
  async function act(done, fn) {
    try {
      const reply = await fn();
      const run = /** @type {Partial<RunResult> | null} */ (reply && typeof reply === 'object' ? reply : null);
      if (run?.status === 'stopped') {
        tell(`Sync stopped: ${run.stop ? STOP_TEXT[run.stop] ?? run.stop : run.message ?? 'unknown error'}`, true);
      } else {
        tell(typeof done === 'function' ? done(reply) : done);
      }
    } catch (error) {
      tell(error instanceof Error ? error.message : String(error), true);
    }
    await refreshStatus();
  }

  /**
   * A button that asks for a second, explicit click before running.
   * @param {string} label
   * @param {string} warning
   * @param {string} confirmLabel
   * @param {() => void} onConfirm
   * @returns {HTMLElement}
   */
  function confirmButton(label, warning, confirmLabel, onConfirm) {
    const warningId = id('confirm');
    const trigger = h('button', { type: 'button', text: label });
    const yes = h('button', { 'type': 'button', 'class': 'danger', 'text': confirmLabel, 'aria-describedby': warningId });
    const no = h('button', { type: 'button', text: 'Cancel' });
    const panel = h('div', { class: 'confirm', hidden: true },
      h('p', { id: warningId, text: warning }), yes, ' ', no);
    const close = () => {
      panel.hidden = true;
      trigger.hidden = false;
      trigger.focus();
    };
    trigger.addEventListener('click', () => {
      trigger.hidden = true;
      panel.hidden = false;
      no.focus();
    });
    no.addEventListener('click', close);
    yes.addEventListener('click', () => {
      close();
      onConfirm();
    });
    return h('span', { class: 'confirm-wrap' }, trigger, panel);
  }

  // --- Status ---------------------------------------------------------------
  const statusText = h('p', { 'class': 'status-text', 'aria-live': 'polite' });
  const statusDetail = h('ul', { class: 'status-detail' });
  const statusActions = h('div', { class: 'actions' });
  const syncNow = h('button', {
    type: 'button',
    text: 'Sync now',
    onclick: () => {
      syncNow.disabled = true;
      void act('Sync finished.', () => send(api, { type: 'sync-now' })).finally(() => {
        syncNow.disabled = false;
      });
    },
  });
  const refreshButton = h('button', { type: 'button', text: 'Refresh', onclick: () => void refreshStatus() });
  const statusSection = h('section', { 'aria-labelledby': 'status-h' },
    h('h2', { id: 'status-h', text: 'Status' }),
    statusText, statusDetail, statusActions,
    h('div', { class: 'actions' }, syncNow, ' ', refreshButton));

  // --- Mass-delete review --------------------------------------------------
  const reviewList = h('ul', { class: 'removals' });
  const reviewSection = h('section', { 'aria-labelledby': 'review-h', 'class': 'review', 'hidden': true },
    h('h2', { id: 'review-h', text: 'Review deletions' }),
    h('p', { text: 'Sync stopped because this change would delete many bookmarks. Nothing has been written. Check the list, then approve it or replace one side.' }),
    reviewList,
    h('div', { class: 'actions' },
      confirmButton('Approve these deletions', 'The listed bookmarks will be deleted on every synced device.', 'Yes, delete them',
        () => void act('Deletions approved. Syncing.', () => send(api, { type: 'approve' }))),
      ' ', replaceLocalButton(), ' ', replaceRemoteButton()));

  /** @returns {HTMLElement} */
  function replaceLocalButton() {
    return confirmButton('Replace local with remote',
      'Bookmarks on this device will be made identical to the server copy. Local changes not on the server are lost. Download a backup first.',
      'Yes, replace local',
      () => void act('Local bookmarks replaced with the server copy.', () => send(api, { type: 'replace-local' })));
  }

  /** @returns {HTMLElement} */
  function replaceRemoteButton() {
    return confirmButton('Replace remote with local',
      'The server copy will be made identical to this device. Every other device will then apply it, including its deletions.',
      'Yes, replace remote',
      () => void act('Server copy replaced with this device\'s bookmarks.', () => send(api, { type: 'replace-remote' })));
  }

  // --- Connection ------------------------------------------------------------
  /**
   * A labelled field with a hint/error line.
   * @param {string} label
   * @param {Record<string, unknown>} props Input props.
   * @param {string} [hint]
   * @returns {{wrap: HTMLElement, input: HTMLInputElement, msg: HTMLElement, hint: string}}
   */
  function field(label, props, hint) {
    const inputId = id('field');
    const msgId = id('msg');
    const input = h('input', { 'id': inputId, 'aria-describedby': msgId, ...props });
    const msg = h('p', { id: msgId, class: 'hint', text: hint ?? '' });
    const wrap = h('div', { class: 'field' }, h('label', { for: inputId, text: label }), input, msg);
    return { wrap, input, msg, hint: hint ?? '' };
  }

  /**
   * Shows an error (or the hint) under a field.
   * @param {{input: HTMLInputElement, msg: HTMLElement, hint: string}} f
   * @param {string | null} error
   * @param {string} [warning]
   */
  function mark(f, error, warning) {
    if (error) f.input.setAttribute('aria-invalid', 'true');
    else f.input.removeAttribute('aria-invalid');
    f.msg.setAttribute('class', error ? 'hint error' : warning ? 'hint warning' : 'hint');
    f.msg.textContent = error ?? warning ?? f.hint;
  }

  const endpoint = field('REST endpoint', { type: 'url', name: 'endpoint', required: true, autocomplete: 'off', spellcheck: 'false', value: settings.endpoint },
    'Upstash REST URL, or your serverless-redis-http URL. The browser asks to allow this site only.');
  const token = field('REST token', { type: 'password', name: 'token', required: true, autocomplete: 'off', spellcheck: 'false', value: settings.token },
    'Use a token for a dedicated ACL user (see Access control), not the database\'s Standard token.');
  const prefix = field('Key prefix', { type: 'text', name: 'prefix', required: true, maxlength: '64', autocomplete: 'off', spellcheck: 'false', value: settings.prefix },
    'Every key this extension writes starts with this. Use sibling prefixes (bookmarks-home:, bookmarks-work:) for separate tokens.');
  const deviceName = field('Device name', { type: 'text', name: 'deviceName', maxlength: '64', autocomplete: 'off', value: settings.deviceName },
    'Shown in the device list. It is stored unencrypted, so prefer a neutral name such as "laptop".');
  const poll = field('Check for changes every (minutes)', { type: 'number', name: 'pollMinutes', min: String(POLL_MIN), max: String(POLL_MAX), step: '1', required: true, value: String(settings.pollMinutes) },
    `${POLL_MIN} to ${POLL_MAX} minutes. Shorter intervals use more of the database's command quota.`);

  const aclCode = h('code');
  const aclNote = h('p', { class: 'hint' });

  /** Validates the prefix field and refreshes the ACL commands for it. */
  function onPrefixInput() {
    const check = validatePrefix(prefix.input.value);
    if (check.ok) {
      mark(prefix, null, check.warning === 'no-trailing-colon' ? PREFIX_WARNING : undefined);
      aclCode.textContent = aclCommands(prefix.input.value).join('\n');
      aclNote.textContent = '';
    } else {
      mark(prefix, PREFIX_ERRORS[check.reason]);
      aclCode.textContent = '';
      aclNote.textContent = 'Enter a valid prefix to see the commands.';
    }
  }
  prefix.input.addEventListener('input', onPrefixInput);

  const saveButton = h('button', { type: 'submit', text: 'Save' });
  const form = h('form', { 'aria-labelledby': 'conn-h', 'novalidate': true },
    endpoint.wrap, token.wrap, prefix.wrap, deviceName.wrap, poll.wrap,
    h('div', { class: 'actions' }, saveButton));
  form.addEventListener('submit', onSave);

  /**
   * Validates the form, requests the endpoint's host permission inside the
   * user gesture (before any await), then saves.
   * @param {Event} event
   */
  function onSave(event) {
    event.preventDefault();
    const input = {
      endpoint: endpoint.input.value.trim(),
      token: token.input.value.trim(),
      prefix: prefix.input.value,
      deviceName: deviceName.input.value.trim(),
      pollMinutes: Number(poll.input.value),
    };
    const endpointErr = endpointError(input.endpoint);
    const tokenErr = input.token === '' ? 'Enter the REST token.' : /\s/.test(input.token) ? 'The token cannot contain spaces.' : null;
    const prefixCheck = validatePrefix(input.prefix);
    const pollErr = Number.isInteger(input.pollMinutes) && input.pollMinutes >= POLL_MIN && input.pollMinutes <= POLL_MAX
      ? null : `Enter a whole number from ${POLL_MIN} to ${POLL_MAX}.`;
    mark(endpoint, endpointErr);
    mark(token, tokenErr);
    onPrefixInput();
    mark(poll, pollErr);
    const firstBad = [[endpointErr, endpoint], [tokenErr, token], [prefixCheck.ok ? null : 'x', prefix], [pollErr, poll]]
      .find(([err]) => err);
    if (firstBad) {
      firstBad[1].input.focus();
      tell('Fix the marked fields.', true);
      return;
    }
    const origin = `${new URL(input.endpoint).origin}/*`;
    const granted = api.permissions.request({ origins: [origin] });
    saveButton.disabled = true;
    void finishSave(granted, input, origin).finally(() => {
      saveButton.disabled = false;
    });
  }

  /**
   * @param {Promise<boolean>} granted
   * @param {Pick<Settings, 'endpoint' | 'token' | 'prefix' | 'deviceName' | 'pollMinutes'>} input
   * @param {string} origin
   */
  async function finishSave(granted, input, origin) {
    try {
      if (!(await granted)) {
        tell(`Access to ${origin.slice(0, -2)} was not allowed, so nothing was saved.`, true);
        return;
      }
      // Re-read: the background may have changed other fields (rootSet) since render.
      const old = await loadSettings(storage);
      const next = { ...old, ...input };
      await saveSettings(storage, next);
      settings = next;
      if (old.endpoint && endpointError(old.endpoint) === null) {
        const oldOrigin = `${new URL(old.endpoint).origin}/*`;
        if (oldOrigin !== origin) await api.permissions.remove({ origins: [oldOrigin] }).catch(() => false);
      }
      await send(api, { type: 'settings-changed' });
      tell('Saved.');
    } catch (error) {
      tell(error instanceof Error ? error.message : String(error), true);
    }
    await Promise.all([refreshStatus(), refreshDevices()]);
  }

  const connectionSection = h('section', { 'aria-labelledby': 'conn-h' },
    h('h2', { id: 'conn-h', text: 'Connection' }), form);

  // --- Access control --------------------------------------------------------
  const accessSection = h('section', { 'aria-labelledby': 'acl-h' },
    h('h2', { id: 'acl-h', text: 'Access control' }),
    h('p', { text: 'Give the extension its own Redis ACL user, limited to the prefix and the commands it sends. Run these once in the Upstash console CLI (or with the Standard token), replacing <token> with the output of ACL GENTOKEN. A self-hosted Redis or Valkey uses the same ACL SETUSER line. The last command prints the REST token to paste above.' }),
    h('pre', { 'class': 'acl', 'tabindex': '0', 'aria-label': 'ACL commands' }, aclCode),
    aclNote,
    h('p', null, h('a', { href: ACCESS_DOC_URL, target: '_blank', rel: 'noopener noreferrer', text: 'Access control guide' })));

  // --- Encryption ------------------------------------------------------------
  const passphrase = field('Passphrase', { type: 'password', name: 'passphrase', autocomplete: 'new-password', spellcheck: 'false' },
    'Never stored or sent to the server. Losing it means the server copy cannot be read.');

  /**
   * Reads and clears the passphrase field.
   * @returns {string | null}
   */
  function takePassphrase() {
    const value = passphrase.input.value;
    if (value === '') {
      mark(passphrase, 'Enter the passphrase.');
      passphrase.input.focus();
      return null;
    }
    mark(passphrase, null);
    passphrase.input.value = '';
    return value;
  }

  /**
   * Success text after an epoch change, noting the old copies left on the server.
   * @param {string} text
   * @returns {string}
   */
  const encryptionChanged = (text) => `${text} The older copies stay on the server until you delete them under Status.`;

  const encryptionSection = h('section', { 'aria-labelledby': 'enc-h' },
    h('h2', { id: 'enc-h', text: 'Encryption' }),
    h('p', { text: 'Optional end-to-end encryption. Without it, the REST token is the only barrier: use a dedicated database or token, and download backups now and then.' }),
    passphrase.wrap,
    h('div', { class: 'actions' },
      h('button', {
        type: 'button',
        text: 'Unlock',
        onclick: () => {
          const value = takePassphrase();
          if (value !== null) {
            void act((reply) => (/** @type {PassphraseReply} */ (reply).encrypted
              ? 'Passphrase set.'
              : 'This profile is not encrypted, so the passphrase was not used. Use "Encrypt with this passphrase" to turn encryption on.'),
            () => send(api, { type: 'set-passphrase', passphrase: value }));
          }
        },
      }),
      ' ',
      confirmButton('Encrypt with this passphrase',
        'This turns encryption on, or changes the passphrase. Every other device will stop until it gets the new passphrase.',
        'Yes, encrypt',
        () => {
          const value = takePassphrase();
          if (value !== null) void act(encryptionChanged('Encryption updated.'), () => send(api, { type: 'epoch-change', enc: 'aes-gcm', passphrase: value }));
        }),
      ' ',
      confirmButton('Turn encryption off',
        'Bookmarks will be stored on the server in plain text from now on.',
        'Yes, turn it off',
        () => void act(encryptionChanged('Encryption turned off.'), () => send(api, { type: 'epoch-change', enc: 'none', allowWeaken: true })))));

  // --- Bookmark set (Chrome 134+) ----------------------------------------------
  const rootSetName = id('rootset');
  /**
   * @param {'local' | 'account'} value
   * @param {string} label
   * @returns {HTMLElement}
   */
  const rootRadio = (value, label) => {
    const radioId = id('radio');
    return h('div', { class: 'radio' },
      h('input', {
        type: 'radio', id: radioId, name: rootSetName, value, checked: (settings.rootSet ?? 'local') === value,
        onchange: () => void act('Bookmark set changed.', () => send(api, { type: 'pick-roots', rootSet: value })),
      }),
      h('label', { for: radioId, text: label }));
  };
  const rootSection = h('section', { 'aria-labelledby': 'roots-h' },
    h('h2', { id: 'roots-h', text: 'Bookmark set' }),
    h('fieldset', null,
      h('legend', { text: 'Which bookmarks to sync when Chrome shows both sets (Chrome 134 and later)' }),
      rootRadio('local', 'Bookmarks on this device (default; does not fight Chrome Sync)'),
      rootRadio('account', 'Bookmarks in your Google account')),
    h('p', { class: 'hint', text: 'Do not let Chrome Sync or Firefox Sync sync the same folders this extension syncs.' }));

  // --- Devices ---------------------------------------------------------------
  const deviceList = h('ul', { class: 'devices' });
  const devicesSection = h('section', { 'aria-labelledby': 'dev-h' },
    h('h2', { id: 'dev-h', text: 'Devices' }),
    deviceList,
    h('button', { type: 'button', text: 'Refresh devices', onclick: () => void refreshDevices() }));

  /** Re-reads the device registry. */
  async function refreshDevices() {
    if (!settings.endpoint) {
      deviceList.replaceChildren(h('li', { text: 'Not connected yet.' }));
      return;
    }
    try {
      const reply = /** @type {DevicesReply} */ (await send(api, { type: 'list-devices' }));
      const entries = Object.entries(reply.devices ?? {});
      if (entries.length === 0) {
        deviceList.replaceChildren(h('li', { text: 'No devices registered yet.' }));
        return;
      }
      deviceList.replaceChildren(...entries.map(([deviceId, entry]) => {
        const self = deviceId === reply.self;
        const last = entry.lastCommit ? `last commit v${entry.lastCommit.v} at ${timeText(entry.lastCommit.ts)}` : 'no commits yet';
        return h('li', null,
          h('span', { class: 'device-name', text: entry.name || '(unnamed)' }),
          ` (${entry.kind}${self ? ', this device' : ''}): ${last} `,
          self ? null : confirmButton('Forget', `"${entry.name || deviceId}" will be removed from the list. It is added again when it next syncs.`, 'Yes, forget it',
            () => void act('Device forgotten.', async () => {
              await send(api, { type: 'forget-device', deviceId });
              await refreshDevices();
            })));
      }));
    } catch (error) {
      deviceList.replaceChildren(h('li', { class: 'error', text: `Could not load devices: ${error instanceof Error ? error.message : String(error)}` }));
    }
  }

  // --- Conflict log ------------------------------------------------------------
  const conflictBody = h('tbody');
  const conflictEmpty = h('p', { text: 'No conflicts.' });
  const conflictTable = h('table', { hidden: true },
    h('caption', { text: 'Edits made on two devices at once. The server value was kept.' }),
    h('thead', null, h('tr', null, ...['Field', 'Before', 'Kept', 'Lost (this device)'].map((t) => h('th', { scope: 'col', text: t })))),
    conflictBody);
  const conflictSection = h('section', { 'aria-labelledby': 'conf-h' },
    h('h2', { id: 'conf-h', text: 'Conflict log' }), conflictEmpty, conflictTable);

  // --- Backup and replace --------------------------------------------------------
  const backupSection = h('section', { 'aria-labelledby': 'backup-h' },
    h('h2', { id: 'backup-h', text: 'Backup and replace' }),
    h('div', { class: 'actions' },
      h('button', { type: 'button', text: 'Download backup', onclick: () => void act('Backup downloaded.', () => downloadBackup('backup')) }),
      ' ',
      h('button', {
        type: 'button',
        text: 'Download the earlier backup',
        title: 'The copy saved before the first sync or the last replace',
        onclick: () => void act('Earlier backup downloaded.', () => downloadBackup('first-sync-backup')),
      }),
      ' ', replaceLocalButton(), ' ', replaceRemoteButton()),
    h('p', { class: 'hint', text: 'Download backup saves your bookmarks as they are now. The earlier backup is the copy saved before the first sync or the last replace.' }));

  /**
   * Asks the background for a backup and saves it as a JSON file.
   * @param {'backup' | 'first-sync-backup'} type
   * @returns {Promise<void>}
   */
  async function downloadBackup(type) {
    const reply = /** @type {BackupReply} */ (await send(api, { type }));
    if (typeof reply.json !== 'string') throw new Error('The backup reply was empty.');
    const url = URL.createObjectURL(new Blob([reply.json], { type: 'application/json' }));
    const day = new Date().toISOString().slice(0, 10);
    const name = type === 'backup' ? 'backup' : 'earlier-backup';
    const link = h('a', { href: url, download: `bookmark-sync-${name}-${day}.json`, hidden: true });
    root.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  // --- Status refresh ------------------------------------------------------------
  /** Re-reads the status and redraws the parts that depend on it. */
  async function refreshStatus() {
    try {
      status = /** @type {StatusReply} */ (await send(api, { type: 'status' }));
    } catch (error) {
      status = null;
      statusText.textContent = `Could not read the status: ${error instanceof Error ? error.message : String(error)}`;
      statusDetail.replaceChildren();
      statusActions.replaceChildren();
      return;
    }
    drawStatus(status);
    drawReview(status.needsConfirm);
    drawConflicts(status.conflicts ?? []);
  }

  /** @param {StatusReply} s */
  function drawStatus(s) {
    const actions = [];
    const details = [];
    if (!s.configured) {
      statusText.textContent = 'Not set up yet. Fill in Connection below.';
    } else if (!s.started && !(s.last?.status === 'stopped' && s.last.stop)) {
      statusText.textContent = 'Waiting for the first sync. Press Sync now to store your bookmarks in plain text, or enter a passphrase under Encryption and press Unlock to store them encrypted. Nothing syncs until you choose.';
    } else if (s.last?.status === 'stopped' && s.last.stop) {
      statusText.textContent = `Sync stopped: ${STOP_TEXT[s.last.stop] ?? s.last.stop}`;
      if (s.last.message) details.push(s.last.message);
      actions.push(...stopActions(s.last.stop));
    } else if (s.last?.status === 'stopped') {
      // A stop without a reason (an aborted apply, a browser error) is retried on the next trigger.
      statusText.textContent = 'Sync stopped. It is retried on the next sync.';
      if (s.last.message) details.push(s.last.message);
    } else if (s.last) {
      const what = { idle: 'Up to date', pulled: 'Pulled changes', pushed: 'Pushed changes' }[s.last.status] ?? s.last.status;
      statusText.textContent = `${what}.`;
    } else {
      statusText.textContent = 'Waiting for the first sync.';
    }
    if (s.lastV > 0) details.push(`Synced version: ${s.lastV}`);
    if (s.backoffUntil && s.backoffUntil > Date.now()) details.push(`Paused after errors until ${timeText(s.backoffUntil)}`);
    if (s.needsConfirm?.length) details.push(`${s.needsConfirm.length} deletion(s) wait for review.`);
    if (s.staleVersions?.length) {
      const n = s.staleVersions.length;
      details.push(`${n} older cop${n === 1 ? 'y' : 'ies'} from before the encryption change remain on the server.`);
      actions.push(confirmButton(`Delete ${n} old snapshot${n === 1 ? '' : 's'} from the server`,
        'The copies stored under the previous encryption setting will be deleted from the server. The current copy is kept.',
        'Yes, delete them',
        () => void act('Old snapshots deleted.', () => send(api, { type: 'delete-stale' }))));
    }
    statusDetail.replaceChildren(...details.map((text) => h('li', { text })));
    statusActions.replaceChildren(...actions);
  }

  /**
   * Extra controls for a stop reason.
   * @param {StopReason} stop
   * @returns {HTMLElement[]}
   */
  function stopActions(stop) {
    switch (stop) {
      case 'noperm':
        return [h('a', { href: ACCESS_DOC_URL, target: '_blank', rel: 'noopener noreferrer', text: 'How to set up the ACL user' })];
      case 'flushed': {
        const encrypted = status?.encrypted === true;
        const reseed = confirmButton('Re-seed the server from this device',
          encrypted
            ? 'This device\'s bookmarks become the server copy, starting a new history, encrypted with the passphrase entered under Encryption.'
            : 'This device\'s bookmarks become the server copy, starting a new history. If a passphrase is entered under Encryption, the copy is encrypted with it; otherwise it is stored in plain text.',
          'Yes, re-seed',
          () => {
            // An encrypted profile is re-seeded encrypted: plain text needs its own button.
            const value = encrypted ? takePassphrase() : passphrase.input.value;
            if (value === null) return;
            passphrase.input.value = '';
            void act('Server re-seeded.', () => send(api, value
              ? { type: 'epoch-change', enc: 'aes-gcm', passphrase: value, reseed: true }
              : { type: 'epoch-change', enc: 'none', reseed: true }));
          });
        if (!encrypted) return [reseed];
        return [reseed, confirmButton('Re-seed without encryption',
          'This profile is encrypted. Re-seeding without encryption stores this device\'s bookmarks on the server in plain text, readable by anyone with the token.',
          'Yes, store them in plain text',
          () => void act('Server re-seeded without encryption.',
            () => send(api, { type: 'epoch-change', enc: 'none', reseed: true, allowWeaken: true })))];
      }
      case 'no-access':
        return [h('button', {
          type: 'button',
          text: 'Allow access again',
          onclick: () => {
            // Requested inside the click, before any await, as the browser requires.
            const origin = `${new URL(settings.endpoint).origin}/*`;
            const granted = api.permissions.request({ origins: [origin] });
            void act('Access allowed. Syncing.', async () => {
              if (!(await granted)) throw new Error(`Access to ${origin.slice(0, -2)} was not allowed.`);
              return send(api, { type: 'sync-now' });
            });
          },
        })];
      case 'epoch-confirm':
        return [confirmButton('Accept the weaker encryption',
          'Another device changed the encryption so that the server copy is protected less, or not at all. Accept it only if you made that change.',
          'Yes, accept it',
          () => void act('Encryption change accepted.', () => send(api, { type: 'confirm-weaken' })))];
      case 'foreign-slot':
        return [confirmButton('Delete the foreign snapshot',
          'The snapshot slot that blocks the next version will be deleted from the server.',
          'Yes, delete it',
          () => void act('Foreign snapshot deleted.', () => send(api, { type: 'delete-foreign-slot' })))];
      case 'needs-passphrase':
      case 'wrong-passphrase':
      case 'pending-rekey':
        return [h('button', { type: 'button', text: 'Enter passphrase', onclick: () => passphrase.input.focus() })];
      default:
        return [];
    }
  }

  /** @param {RemovalSummary[] | null} summary */
  function drawReview(summary) {
    reviewSection.hidden = !summary || summary.length === 0;
    reviewList.replaceChildren(...(summary ?? []).map((r) => {
      const kind = r.t === 'f' ? 'Folder' : r.t === 's' ? 'Separator' : 'Bookmark';
      const where = r.side === 'local' ? 'would be deleted on this device' : 'would be deleted from the server';
      const size = r.t === 'f' ? `, ${r.count} item(s)` : '';
      return h('li', null,
        h('strong', { text: `${kind}: ` }), h('span', { class: 'title', text: r.n || '(untitled)' }),
        r.u ? h('span', { class: 'url', text: ` ${r.u}` }) : null,
        ` (${where}${size})`);
    }));
  }

  /** @param {Conflict[]} conflicts */
  function drawConflicts(conflicts) {
    conflictEmpty.hidden = conflicts.length > 0;
    conflictTable.hidden = conflicts.length === 0;
    conflictBody.replaceChildren(...conflicts.map((c) => h('tr', null,
      h('td', { text: FIELD_NAMES[c.field] ?? c.field }),
      h('td', { text: c.base ?? '(none)' }),
      h('td', { text: c.remote }),
      h('td', { text: c.local }))));
  }

  root.replaceChildren(
    h('h1', { text: 'bookmark-sync' }),
    alertBox, notice,
    statusSection, reviewSection, connectionSection, accessSection,
    encryptionSection, rootSection, devicesSection, conflictSection, backupSection);
  onPrefixInput();
  await Promise.all([refreshStatus(), refreshDevices()]);
}

// Render only on the real options page; importing the module (tests, the
// contract check) has no side effects.
const page = globalThis.document?.querySelector?.('main[data-page="options"]');
if (page && extApi()?.runtime?.id) {
  renderOptions(page).catch((error) => {
    page.textContent = `The options page failed to load: ${error instanceof Error ? error.message : String(error)}`;
  });
}
