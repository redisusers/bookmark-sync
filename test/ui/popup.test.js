import { afterEach, describe, expect, it, vi } from 'vitest';
import { byId, button, createRoot, flush } from './fake-dom.js';
import { createFakeExt, statusReply } from './fake-ext.js';
import { renderPopup } from '../../ui/popup.js';

let ext;
async function render(handlers = {}) {
  ext = createFakeExt({ handlers: { status: statusReply(), ...handlers } });
  vi.stubGlobal('chrome', ext.api);
  const root = createRoot();
  await renderPopup(root);
  return root;
}

const text = (root, id) => byId(root, id).textContent;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('renderPopup', () => {
  it('shows the status and the last synced version', async () => {
    const root = await render({ status: statusReply({ last: { status: 'pushed', v: 8, commands: 6 }, lastV: 8 }) });
    expect(text(root, 'state')).toBe('Pushed changes.');
    expect(byId(root, 'state').getAttribute('role')).toBe('status');
    expect(text(root, 'last')).toBe('Last sync: version 8');
    expect(text(root, 'error')).toBe('');
    expect(button(root, 'Sync now').disabled).toBe(false);
  });

  it('sends people to the options when not set up', async () => {
    const root = await render({ status: statusReply({ configured: false, last: null, lastV: 0 }) });
    expect(text(root, 'state')).toBe('Not set up yet.');
    expect(button(root, 'Sync now').disabled).toBe(true);
    button(root, 'Options').click();
    expect(ext.api.runtime.openOptionsPage).toHaveBeenCalledOnce();
  });

  it('says when nothing has synced yet', async () => {
    const root = await render({ status: statusReply({ last: null, lastV: 0 }) });
    expect(text(root, 'state')).toBe('Waiting for the first sync.');
    expect(text(root, 'last')).toBe('Not synced yet.');
  });

  it('before the first sync, points to the options for encryption', async () => {
    const root = await render({ status: statusReply({ last: null, lastV: 0, started: false, encrypted: null }) });
    expect(text(root, 'state')).toBe('Waiting for the first sync.');
    expect(text(root, 'last')).toMatch(/plain text.*open the options/);
  });

  it('shows why sync stopped, and the backoff', async () => {
    const root = await render({
      status: statusReply({
        last: { status: 'stopped', stop: 'auth', message: 'The endpoint rejected the token.', commands: 1 },
        backoffUntil: Date.now() + 60_000,
      }),
    });
    expect(text(root, 'state')).toBe('Sync stopped.');
    expect(byId(root, 'error').getAttribute('role')).toBe('alert');
    expect(text(root, 'error')).toContain('The endpoint rejected the token.');
    expect(text(root, 'error')).toContain('Paused after errors until');
  });

  it('falls back to the stop reason when the session gave no message', async () => {
    const root = await render({ status: statusReply({ last: { status: 'stopped', stop: 'flushed', commands: 1 } }) });
    expect(text(root, 'error')).toBe('Stopped (flushed). Open the options for details.');
  });

  it('points a held mass delete to the options', async () => {
    const root = await render({
      status: statusReply({ needsConfirm: [{ gid: 'AAAAAAAAAAAAAAAA', t: 'f', n: 'x', count: 3, side: 'local' }] }),
    });
    expect(text(root, 'review')).toContain('1 deletion(s) wait for your review.');
    button(root, 'Review in options').click();
    expect(ext.api.runtime.openOptionsPage).toHaveBeenCalledOnce();
  });

  it('syncs now and refreshes', async () => {
    let calls = 0;
    const root = await render({
      status: () => statusReply(calls++ === 0 ? {} : { last: { status: 'pulled', commands: 2 }, lastV: 9 }),
    });
    const sync = button(root, 'Sync now');
    sync.click();
    expect(sync.disabled).toBe(true);
    expect(text(root, 'state')).toBe('Syncing…');
    await flush();
    expect(ext.sentTypes()).toEqual(['status', 'sync-now', 'status']);
    expect(text(root, 'state')).toBe('Pulled changes.');
    expect(text(root, 'last')).toBe('Last sync: version 9');
    expect(sync.disabled).toBe(false);
  });

  it('shows a failed sync', async () => {
    const root = await render({ 'sync-now': { error: 'Network is down.' } });
    button(root, 'Sync now').click();
    await flush();
    expect(text(root, 'error')).toBe('Network is down.');
    expect(button(root, 'Sync now').disabled).toBe(false);
  });

  it('reports an unavailable status', async () => {
    const root = await render({ status: () => undefined });
    expect(text(root, 'state')).toBe('Status unavailable.');
    expect(text(root, 'error')).toContain('did not answer');
  });
});
