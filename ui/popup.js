/**
 * Popup: status, last sync, "Sync now", errors, and a pointer to the
 * options page for a held mass delete. Talks to the background with
 * `UiMessage` (see `src/ext/background.js`); a reply of `{error: string}` is
 * shown as an error.
 * @module ui/popup
 */

/** @import { UiMessage, StatusReply } from '../src/ext/background.js' */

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
 * Error text of any thrown value.
 * @param {unknown} error
 * @returns {string}
 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Renders the popup into `root`.
 * @param {HTMLElement} root
 * @returns {Promise<void>}
 */
export async function renderPopup(root) {
  const api = extApi();
  const doc = root.ownerDocument;
  /**
   * @param {string} tag
   * @param {Record<string, string>} [attrs]
   * @param {string} [text]
   * @returns {HTMLElement & HTMLButtonElement}
   */
  const el = (tag, attrs = {}, text) => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const state = el('p', { 'id': 'state', 'role': 'status', 'aria-live': 'polite' });
  const last = el('p', { id: 'last' });
  const error = el('p', { id: 'error', role: 'alert', class: 'error' });
  const review = el('p', { id: 'review', class: 'warning' });
  const syncNow = el('button', { type: 'button' }, 'Sync now');
  const options = el('button', { type: 'button' }, 'Options');
  const reviewButton = el('button', { type: 'button' }, 'Review in options');

  const openOptions = () => void api.runtime.openOptionsPage();
  options.addEventListener('click', openOptions);
  reviewButton.addEventListener('click', openOptions);

  let configured = false;

  /** @param {StatusReply} s */
  function draw(s) {
    configured = s.configured;
    error.textContent = '';
    review.replaceChildren();
    syncNow.disabled = !s.configured;
    if (!s.configured) {
      state.textContent = 'Not set up yet.';
      last.textContent = 'Open the options to connect a database.';
      return;
    }
    const r = s.last;
    if (!r) state.textContent = 'Waiting for the first sync.';
    else if (r.status === 'stopped') state.textContent = 'Sync stopped.';
    else state.textContent = { idle: 'Up to date.', pulled: 'Pulled changes.', pushed: 'Pushed changes.' }[r.status] ?? r.status;
    if (!r && s.started === false) last.textContent = 'Sync now stores your bookmarks in plain text; to encrypt them, open the options first.';
    else last.textContent = s.lastV > 0 ? `Last sync: version ${s.lastV}` : 'Not synced yet.';
    if (r?.status === 'stopped') error.textContent = r.message || `Stopped (${r.stop}). Open the options for details.`;
    if (s.backoffUntil && s.backoffUntil > Date.now()) {
      const until = `Paused after errors until ${new Date(s.backoffUntil).toLocaleTimeString()}.`;
      error.textContent = error.textContent ? `${error.textContent} ${until}` : until;
    }
    if (s.needsConfirm?.length) {
      review.append(`${s.needsConfirm.length} deletion(s) wait for your review. `, reviewButton);
    }
  }

  /** Re-reads the status. */
  async function refresh() {
    try {
      draw(/** @type {StatusReply} */ (await send(api, { type: 'status' })));
    } catch (e) {
      state.textContent = 'Status unavailable.';
      error.textContent = errorText(e);
    }
  }

  syncNow.addEventListener('click', () => {
    syncNow.disabled = true;
    state.textContent = 'Syncing…';
    error.textContent = '';
    void send(api, { type: 'sync-now' })
      .then(refresh, async (e) => {
        await refresh();
        error.textContent = errorText(e);
      })
      .finally(() => {
        syncNow.disabled = !configured;
      });
  });

  const actions = el('div', { class: 'actions' });
  actions.append(syncNow, ' ', options);
  root.replaceChildren(el('h1', {}, 'bookmark-sync'), state, last, error, review, actions);
  await refresh();
}

// Render only in the real popup; importing the module has no side effects.
const page = globalThis.document?.querySelector?.('main[data-page="popup"]');
if (page && extApi()?.runtime?.id) {
  renderPopup(page).catch((error) => {
    page.textContent = `The popup failed to load: ${errorText(error)}`;
  });
}
