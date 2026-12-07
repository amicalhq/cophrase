// SPDX-License-Identifier: AGPL-3.0-only

// The send side of the composer store with extensions: the options a composer passes reach the
// send command under `options`, and a refusal an extension shows itself replaces the "Not sent"
// toast. The draft session, the API and the mail store are stand-ins.
import type * as Client from '@cophrase/client';
import type { Id } from '@cophrase/ids';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = () => void;

const sendResult: { error?: Error } = {};

class FakeSession {
  static created: FakeSession[] = [];
  state: {
    draft: { id: Id<'drf'>; kind: 'new'; providerSync: 'synced'; mailboxId: string };
    fields: {
      mailboxId: string;
      to: never[];
      cc: never[];
      bcc: never[];
      subject: string;
      doc: null;
      attachments: never[];
    };
    saveState: 'saved' | 'failed' | 'retrying';
    error: string | undefined;
  };
  listeners = new Set<Listener>();
  close = vi.fn(() => Promise.resolve());
  flush = vi.fn(() => Promise.resolve());
  discard = vi.fn(() => Promise.resolve());
  reopen = vi.fn();
  dispose = vi.fn();
  /** What `send` was called with; it resolves or rejects as `sendResult` says. */
  send = vi.fn((_options: Record<string, unknown>) =>
    sendResult.error
      ? Promise.reject(sendResult.error)
      : Promise.resolve({
          draftId: this.state.draft.id,
          state: 'queued' as const,
          sendAt: new Date(0).toISOString(),
          scheduled: false,
        }),
  );
  applyFeed = vi.fn();
  applyDeleted = vi.fn();
  unsaved = false;
  constructor(id: Id<'drf'>) {
    this.state = {
      draft: { id, kind: 'new', providerSync: 'synced', mailboxId: 'mbx_home' },
      fields: {
        mailboxId: 'mbx_home',
        to: [],
        cc: [],
        bcc: [],
        subject: '',
        doc: null,
        attachments: [],
      },
      saveState: 'saved',
      error: undefined,
    };
    FakeSession.created.push(this);
  }
  get id() {
    return this.state.draft.id;
  }
  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** The session moved to a copy (an edit elsewhere). */
  fork(id: Id<'drf'>) {
    this.state = { ...this.state, draft: { ...this.state.draft, id } };
    for (const listener of this.listeners) listener();
  }
  static create(payload: { id: Id<'drf'> }) {
    return Promise.resolve(new FakeSession(payload.id));
  }
  static open(id: Id<'drf'>) {
    return Promise.resolve(new FakeSession(id));
  }
}

const toast = Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() });
/** Server events the store subscribed to (`scopes_revoked`). */
const serverEvents = new Set<(event: unknown) => void>();

vi.mock('@cophrase/client', async (importOriginal) => ({
  ...(await importOriginal<typeof Client>()),
  DraftSession: FakeSession,
  createDraftCollection: () => ({
    preload: () => Promise.resolve(),
    subscribeChanges: () => ({ unsubscribe() {} }),
    state: new Map(),
  }),
  createIdentityCollections: () => {
    const empty = { preload: () => Promise.resolve(), state: new Map() };
    return { aliases: empty, signatures: empty, templates: empty };
  },
}));
vi.mock('@cophrase/ui', () => ({
  toast,
  serializeComposerDoc: () => ({ html: '', text: '' }),
  setLocalImagePrefixes: () => {},
}));
vi.mock('../api.ts', () => ({
  serverConnection: () => ({
    api: {},
    transport: {
      blobUrl: (path: string) => path,
      subscribe: (listener: (event: unknown) => void) => {
        serverEvents.add(listener);
        return () => serverEvents.delete(listener);
      },
    },
  }),
}));
vi.mock('../data.ts', () => ({ queryClient: {} }));
vi.mock('../keyboard/engine.ts', () => ({
  engine: { suspend: () => () => {}, register: () => () => {} },
}));
/** Mailbox → workspace, when a test runs with several workspaces. */
const mailboxOrgs = new Map<string, string>();
vi.mock('../mail/store.ts', () => ({
  existingMailStore: () =>
    mailboxOrgs.size > 0
      ? {
          mailboxes: { state: new Map() },
          workspaces: { ofMailbox: (id: string) => mailboxOrgs.get(id), ofThread: () => undefined },
        }
      : undefined,
  mailStore: () => ({
    notifications: {
      state: new Map(),
      subscribeChanges: () => {},
      utils: { status: { get: () => ({ ready: false }), subscribe: () => {} } },
    },
  }),
}));
vi.mock('./composer.tsx', () => ({}));

const storage = new Map<string, string>();
Object.assign(globalThis, {
  window: { innerWidth: 1280, addEventListener() {} },
  document: { activeElement: null, body: {}, addEventListener() {} },
  HTMLElement: class {},
  requestAnimationFrame: () => 0,
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});

const store = await import('./store.ts');
const tray = await import('../tray/store.ts');

const { installExtensions, uninstallExtensions } = await import('../extension/install.ts');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function compose() {
  await store.openNewMessage();
  const entry = store.composers().at(-1)!;
  return { entry, session: entry.session as unknown as FakeSession };
}

beforeEach(() => {
  FakeSession.created = [];
  sendResult.error = undefined;
  toast.mockClear();
  toast.error.mockClear();
  toast.dismiss.mockClear();
});

afterEach(async () => {
  uninstallExtensions();
  for (const entry of [...store.composers()]) store.removeComposer(entry.key);
  tray.setTrayItems([]);
  await flush();
});

describe('send options', () => {
  it('sends no `options` when the composer passes none', async () => {
    const { entry, session } = await compose();
    await store.sendComposer(entry.key, {});
    expect(session.send).toHaveBeenCalledWith({});
  });

  it('passes the options to the send command, beside the other fields', async () => {
    const { entry, session } = await compose();
    const remindAt = new Date('2026-12-08T09:00:00Z');
    await store.sendComposer(entry.key, { remindAt, options: { review: { confirmed: true } } });
    expect(session.send).toHaveBeenCalledWith({
      remind: { at: remindAt.toISOString() },
      options: { review: { confirmed: true } },
    });
  });
});

describe('a refused send', () => {
  const refusal = Object.assign(new Error('Held for review'), {
    code: 'conflict',
    details: { reason: 'held_for_review' },
  });

  it('shows the "Not sent" toast with no extension', async () => {
    sendResult.error = refusal;
    const { entry } = await compose();
    await store.sendComposer(entry.key);
    expect(toast.error).toHaveBeenCalledWith('Not sent', expect.anything());
    expect(store.composers().some((c) => c.key === entry.key)).toBe(true);
  });

  it('shows no toast when an extension shows the refusal itself', async () => {
    const sendRefused = vi.fn(() => true);
    installExtensions([
      { id: 'sample', mail: { composer: { useDraft: () => ({}), sendRefused } } },
    ]);
    sendResult.error = refusal;
    const { entry, session } = await compose();
    await store.sendComposer(entry.key);
    expect(sendRefused).toHaveBeenCalledWith(session.id, refusal);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.dismiss).toHaveBeenCalledWith(`send-${session.id}`);
    // Back in the composer with everything kept.
    expect(store.composers().some((c) => c.key === entry.key)).toBe(true);
  });

  it('shows the toast and keeps the composer when an extension’s sendRefused throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    installExtensions([
      {
        id: 'sample',
        mail: {
          composer: {
            useDraft: () => ({}),
            sendRefused: () => {
              throw new Error('broken');
            },
          },
        },
      },
    ]);
    sendResult.error = refusal;
    const { entry } = await compose();
    await store.sendComposer(entry.key);
    expect(toast.error).toHaveBeenCalledWith('Not sent', expect.anything());
    expect(store.composers().some((c) => c.key === entry.key)).toBe(true);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it('still shows the toast when the extension leaves the refusal to the composer', async () => {
    installExtensions([
      { id: 'sample', mail: { composer: { useDraft: () => ({}), sendRefused: () => false } } },
    ]);
    sendResult.error = refusal;
    const { entry } = await compose();
    await store.sendComposer(entry.key);
    expect(toast.error).toHaveBeenCalledWith('Not sent', expect.anything());
  });
});
