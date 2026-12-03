// A fake extension API for the UI tests: runtime messaging with per-type
// handlers, permissions, openOptionsPage and an in-memory storage.local.
import { vi } from 'vitest';

export function createFakeExt({ handlers = {}, grant = true } = {}) {
  const sent = [];
  const data = {};
  const api = {
    runtime: {
      id: 'test-extension',
      sendMessage: vi.fn(async (message) => {
        sent.push(message);
        const handler = handlers[message.type];
        if (!handler) return { ok: true };
        return typeof handler === 'function' ? handler(message) : handler;
      }),
      openOptionsPage: vi.fn(async () => {}),
    },
    permissions: {
      request: vi.fn(async () => grant),
      remove: vi.fn(async () => true),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({ ...data })),
        set: vi.fn(async (items) => Object.assign(data, items)),
        remove: vi.fn(async () => {}),
      },
    },
  };
  return { api, sent, handlers, sentTypes: () => sent.map((m) => m.type) };
}

export function statusReply(overrides = {}) {
  return {
    configured: true,
    last: { status: 'idle', commands: 1 },
    lastV: 7,
    needsConfirm: null,
    conflicts: [],
    backoffUntil: null,
    started: true,
    encrypted: false,
    staleVersions: null,
    ...overrides,
  };
}
