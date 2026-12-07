// SPDX-License-Identifier: AGPL-3.0-only

// The tray side of the composer store: drafts minimize instead of closing, one shows at a time,
// the tray lists them (and follows a fork), a refused save never hides, and the tray's cap.
// The draft session, the API and the mail store are stand-ins.
import type * as Client from '@cophrase/client';
import type { Id } from '@cophrase/ids';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = () => void;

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

const toast = Object.assign(vi.fn(), { error: vi.fn() });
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
const panels = await import('../tray/panels.ts');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const modes = () => store.composers().map((c) => c.mode);
const trayIds = () => tray.getTrayItems().map((item) => item.id);

/** Opens new mail and gives it a subject (so closing saves rather than discards it). */
async function compose(subject: string) {
  await store.openNewMessage();
  const entry = store.composers().at(-1)!;
  (entry.session as unknown as FakeSession).state.fields.subject = subject;
  return entry;
}

beforeEach(() => {
  FakeSession.created = [];
  toast.mockClear();
  toast.error.mockClear();
  (globalThis.window as { innerWidth: number }).innerWidth = 1280;
});

afterEach(async () => {
  mailboxOrgs.clear();
  for (const entry of [...store.composers()]) store.removeComposer(entry.key);
  tray.setTrayItems([]);
  await flush();
});

describe('tray drafts', () => {
  it('a new draft minimizes the one on screen; both are listed in the tray', async () => {
    const first = await compose('First');
    const second = await compose('Second');
    expect(modes()).toEqual(['minimized', 'panel']);
    expect(trayIds()).toEqual([first.session.id, second.session.id]);
    expect((first.session as unknown as FakeSession).flush).toHaveBeenCalled();
    // Undo send and the Drafts list reopen a live tray draft in place.
    await store.openDraft(first.session.id);
    expect(modes()).toEqual(['panel', 'minimized']);
    expect(FakeSession.created).toHaveLength(2);
  });

  it('opens full screen in a small window', async () => {
    (globalThis.window as { innerWidth: number }).innerWidth = 720;
    await compose('Small');
    expect(modes()).toEqual(['fullscreen']);
  });

  it('closing saves and takes the draft out of the tray', async () => {
    const entry = await compose('Bye');
    store.closeComposer(entry.key);
    expect(store.composers()).toHaveLength(0);
    expect(trayIds()).toEqual([]);
    expect((entry.session as unknown as FakeSession).close).toHaveBeenCalled();
  });

  it('a fork keeps the tray item in place under the new id', async () => {
    const first = await compose('One');
    const second = await compose('Two');
    const copy = 'drf_01m6w3wf0aeshaqcn9qrgf88q0' as Id<'drf'>;
    (first.session as unknown as FakeSession).fork(copy);
    expect(trayIds()).toEqual([copy, second.session.id]);
  });
});

describe('access to a mailbox removed', () => {
  it('closes its drafts in any mode without saving, takes them out of the tray, and says so', async () => {
    const delegated = await compose('Delegated reply');
    const delegatedSession = delegated.session as unknown as FakeSession;
    delegatedSession.state.fields.mailboxId = 'mbx_delegated';
    delegatedSession.state.draft.mailboxId = 'mbx_delegated';
    const mine = await compose('Mine');
    expect(modes()).toEqual(['minimized', 'panel']);
    for (const listener of serverEvents)
      listener({
        type: 'scopes_revoked',
        scopes: [
          { type: 'thread', id: 'thr_1' },
          { type: 'mailbox', id: 'mbx_delegated' },
        ],
      });
    expect(store.composers().map((c) => c.key)).toEqual([mine.key]);
    expect(trayIds()).toEqual([mine.session.id]);
    expect(delegatedSession.dispose).toHaveBeenCalled();
    expect(delegatedSession.close).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('A draft was closed', expect.anything());
  });
});

describe('a workspace removed', () => {
  it('closes the drafts written in it without saving, and leaves the others', async () => {
    mailboxOrgs.set('mbx_home', 'org_team');
    const team = await compose('Team reply');
    mailboxOrgs.set('mbx_home', 'org_home');
    const mine = await compose('Mine');
    // Its mailboxes are gone by the time it is removed: the workspace was remembered on open.
    mailboxOrgs.clear();
    store.closeComposersOfWorkspace('org_team');
    expect(store.composers().map((c) => c.key)).toEqual([mine.key]);
    expect(trayIds()).toEqual([mine.session.id]);
    const teamSession = team.session as unknown as FakeSession;
    expect(teamSession.dispose).toHaveBeenCalled();
    expect(teamSession.close).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('A draft was closed', expect.anything());
  });
});

describe('a refused save', () => {
  it('cannot be minimized or closed out of sight', async () => {
    const entry = await compose('Broken');
    const session = entry.session as unknown as FakeSession;
    session.state.saveState = 'failed';
    store.minimizeComposer(entry.key);
    expect(modes()).toEqual(['panel']);
    expect(toast.error).toHaveBeenCalledWith('This draft isn’t saved', expect.anything());

    // Minimized anyway (another draft opened): closing it from the tray shows it instead.
    session.state.saveState = 'saved';
    const other = await compose('Other');
    session.state.saveState = 'failed';
    store.closeComposer(entry.key);
    expect(store.composers().find((c) => c.key === entry.key)?.mode).toBe('panel');
    expect(store.composers().find((c) => c.key === other.key)?.mode).toBe('minimized');
    expect(session.close).not.toHaveBeenCalled();
  });
});

describe('the tray cap', () => {
  it('past 8 open drafts the oldest minimized one saves, says so, and comes back minimized if refused', async () => {
    const first = await compose('Oldest');
    const session = first.session as unknown as FakeSession;
    session.close.mockImplementation(() => {
      session.state.saveState = 'failed';
      return Promise.reject(new Error('Invalid'));
    });
    for (let i = 1; i < 8; i++) await compose(`Draft ${i}`);
    expect(store.composers()).toHaveLength(8);
    await compose('Ninth');
    expect(session.close).toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('“Oldest” moved to Drafts', expect.anything());
    await flush();
    // The save was refused: back as a tray item, not over the draft on screen.
    const back = store.composers().find((c) => c.key === first.key);
    expect(back?.mode).toBe('minimized');
    expect(store.composers().at(-2)?.mode).toBe('panel');
  });
});

describe('one panel at a time', () => {
  it('a draft opening minimizes the dock, and the dock opening minimizes the draft', async () => {
    const minimizeDock = vi.fn();
    panels.registerPanelOwner('ai', minimizeDock);
    await compose('Draft');
    expect(minimizeDock).toHaveBeenCalled();
    panels.panelOpened('ai');
    expect(modes()).toEqual(['minimized']);
  });
});
