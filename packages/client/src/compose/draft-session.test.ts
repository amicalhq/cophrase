// SPDX-License-Identifier: AGPL-3.0-only

import {
  COMPOSE_COMMANDS,
  type CommandResponse,
  type Transport,
  type TransportRequest,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../api.ts';
import { TransportError } from '../errors.ts';
import { FakeServer } from '../testing/fake-server.ts';
import { DraftSession, type DraftSessionOptions } from './draft-session.ts';

const doc = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});
const textOf = (value: Record<string, unknown> | null) =>
  JSON.stringify(value).match(/"text":"([^"]*)"/)?.[1] ?? '';

function setup(transport?: (server: FakeServer) => Transport) {
  const server = new FakeServer({ mail: { threads: 4, fixtures: false } });
  const api = createApiClient(transport ? transport(server) : server.transport());
  const forks: { from: Id<'drf'>; to: Id<'drf'> }[] = [];
  const options: DraftSessionOptions = {
    api,
    serialize: (value) => ({ html: `<p>${textOf(value)}</p>`, text: textOf(value) }),
    onFork: (info) => forks.push(info),
  };
  const saves = () =>
    server.requests
      .filter((r) => r.path === '/v1/commands')
      .map(
        (r) =>
          r.body as { type: string; payload: Record<string, unknown>; expectedRevision?: number },
      )
      .filter((body) => body.type === COMPOSE_COMMANDS.saveDraft);
  const create = () => DraftSession.create({ id: newId('drf'), kind: 'new' }, options);
  return { server, api, options, forks, saves, create };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('DraftSession', () => {
  it('turns read-only while someone else edits the draft, and unlocks once the caller holds the lease again', async () => {
    let refuse = true;
    const editorId = newId('usr');
    const { create, saves } = setup((server) => {
      const base = server.transport();
      return {
        ...base,
        request: async (request) => {
          const body = request.body as { id?: string; type?: string } | undefined;
          if (
            refuse &&
            request.path === '/v1/commands' &&
            body?.type === COMPOSE_COMMANDS.saveDraft
          ) {
            server.requests.push(request);
            return {
              status: 200,
              headers: {},
              body: {
                id: body.id,
                status: 'rejected',
                error: {
                  code: 'conflict',
                  message: 'Someone else is editing this draft',
                  details: { reason: 'draft_editor_elsewhere', editorId },
                },
              },
            };
          }
          return base.request(request);
        },
      };
    });
    const session = await create();
    session.edit({ subject: 'Mine' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.editorElsewhere).toEqual({ editorId }));
    expect(session.state.saveState).toBe('saved');
    expect(session.dirty).toBe(false);
    // Read-only: edits are ignored and nothing saves (no fork either).
    session.edit({ subject: 'Ignored' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(saves()).toHaveLength(1);
    expect(session.state.fields.subject).toBe('Mine');

    refuse = false;
    await session.unlock();
    expect(session.state.editorElsewhere).toBeNull();
    session.edit({ subject: 'Mine again' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(saves()).toHaveLength(2));
    await vi.waitFor(() => expect(session.state.saveState).toBe('saved'));
  });

  it('locks when an event names another editor, dropping unsaved edits', async () => {
    const { create, saves } = setup();
    const session = await create();
    session.edit({ subject: 'Typing' });
    session.lock('usr_00000000000000000000000000');
    expect(session.state.editorElsewhere).toEqual({ editorId: 'usr_00000000000000000000000000' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(saves()).toHaveLength(0);
    await expect(session.flush()).resolves.toBeUndefined();
  });

  it('saves about a second after the last edit, merging the edits', async () => {
    const { create, saves, server } = setup();
    const session = await create();
    session.edit({ subject: 'Hel' });
    await vi.advanceTimersByTimeAsync(600);
    session.edit({ subject: 'Hello', to: [{ email: 'ada@example.com' }] });
    session.edit({ doc: doc('Body') });
    expect(session.state.saveState).toBe('pending');
    await vi.advanceTimersByTimeAsync(900);
    expect(saves()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    await vi.waitFor(() => expect(session.state.saveState).toBe('saved'));
    expect(saves()).toHaveLength(1);
    expect(saves()[0]!.expectedRevision).toBe(1);
    expect(saves()[0]!.payload.patch).toEqual({
      subject: 'Hello',
      to: [{ email: 'ada@example.com' }],
      body: { doc: doc('Body'), html: '<p>Body</p>', text: 'Body' },
    });
    const stored = server.compose!.draft(session.id)!;
    expect(stored.draft.subject).toBe('Hello');
    expect(stored.body.text).toBe('Body');
    // The next save goes from the revision this one produced.
    session.edit({ subject: 'Hello again' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1]!.expectedRevision).toBe(2);
  });

  it('moves the draft to another account’s mailbox with its From, keeping the id', async () => {
    const { create, saves, server } = setup();
    const session = await create();
    const [first, second] = server.mail!.mailboxes;
    expect(session.state.fields.mailboxId).toBe(first!.id);
    const target = server.identity!.aliases.find((alias) => alias.mailboxId === second!.id)!;
    session.edit({ subject: 'Moving', mailboxId: second!.id, aliasId: target.id });
    expect(session.state.fields.mailboxId).toBe(second!.id);
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('saved'));
    expect(saves()[0]!.payload.patch).toEqual({
      subject: 'Moving',
      mailboxId: second!.id,
      aliasId: target.id,
    });
    expect(session.id).toBe(server.compose!.draft(session.id)!.draft.id);
    expect(session.state.draft).toMatchObject({
      mailboxId: second!.id,
      aliasId: target.id,
      from: { email: second!.address },
    });
  });

  it('saves what is left and pushes at once on close', async () => {
    const { create, saves, server } = setup();
    const session = await create();
    session.edit({ subject: 'Closing' });
    await session.close();
    expect(saves()).toHaveLength(1);
    expect(saves()[0]!.payload).toMatchObject({ push: 'now', patch: { subject: 'Closing' } });
    expect(server.compose!.draft(session.id)!.draft.providerSync).toBe('synced');
    // Closed: further edits are ignored and nothing else is sent.
    session.edit({ subject: 'Ignored' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(saves()).toHaveLength(1);
  });

  it('pushes a saved but unpushed draft on close without changing it', async () => {
    const { create, saves } = setup();
    const session = await create();
    session.edit({ subject: 'Saved' });
    await session.flush();
    await session.close();
    expect(saves().at(-1)!.payload).toEqual({ id: session.id, patch: {}, push: 'now' });
  });

  it('keeps the local version as a copy when the draft was edited elsewhere', async () => {
    const { create, server, forks } = setup();
    const session = await create();
    const original = session.id;
    session.edit({ subject: 'Mine', to: [{ email: 'ada@example.com' }], doc: doc('My text') });
    await session.flush();
    server.compose!.editElsewhere(original, { text: 'Their text', subject: 'Theirs' });
    session.edit({ doc: doc('My newer text') });
    await session.flush();

    expect(forks).toEqual([{ from: original, to: session.id }]);
    expect(session.id).not.toBe(original);
    expect(session.state.forkedFrom).toBe(original);
    const theirs = server.compose!.draft(original)!;
    expect(theirs.draft.subject).toBe('Theirs');
    expect(theirs.body.text).toBe('Their text');
    const mine = server.compose!.draft(session.id)!;
    expect(mine.draft.subject).toBe('Mine');
    expect(mine.draft.to).toEqual([{ email: 'ada@example.com' }]);
    expect(mine.body.text).toBe('My newer text');
    // Later saves go to the copy.
    session.edit({ subject: 'Mine, edited' });
    await session.flush();
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Mine, edited');
    expect(server.compose!.draft(original)!.draft.subject).toBe('Theirs');
  });

  it('does not fork for a bookkeeping revision bump (provider push, send state)', async () => {
    const { create, server, forks } = setup();
    const session = await create();
    session.edit({ subject: 'One' });
    await session.flush();
    server.compose!.touch(session.id);
    session.edit({ subject: 'Two' });
    await session.flush();
    expect(forks).toHaveLength(0);
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Two');
  });

  it('retries on the new revision when a refusal shows only a bookkeeping change', async () => {
    let refused = false;
    const { create, forks, server } = setup((fake) => {
      const inner = fake.transport();
      return {
        ...inner,
        async request(request: TransportRequest) {
          const body = request.body as { type?: string; payload?: { id: Id<'drf'> } } | undefined;
          if (!refused && body?.type === COMPOSE_COMMANDS.saveDraft) {
            refused = true;
            // A server that refuses any stale revision, after a push bumped it.
            const current = fake.compose!.touch(body.payload!.id);
            const rejection: CommandResponse = {
              id: newId('cmd'),
              status: 'rejected',
              error: { code: 'revision_mismatch', message: 'Draft changed', details: { current } },
            };
            return { status: 200, headers: {}, body: rejection };
          }
          return inner.request(request);
        },
      };
    });
    const session = await create();
    session.edit({ subject: 'Kept' });
    await session.flush();
    expect(forks).toHaveLength(0);
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Kept');
  });

  it('forks on a refusal from a server that reports no editedRevision', async () => {
    let refused = false;
    const { create, forks } = setup((fake) => {
      const inner = fake.transport();
      return {
        ...inner,
        async request(request: TransportRequest) {
          const body = request.body as { type?: string; payload?: { id: Id<'drf'> } } | undefined;
          if (!refused && body?.type === COMPOSE_COMMANDS.saveDraft) {
            refused = true;
            const { editedRevision: _edited, ...current } = fake.compose!.editElsewhere(
              body.payload!.id,
              { text: 'Elsewhere' },
            );
            const rejection: CommandResponse = {
              id: newId('cmd'),
              status: 'rejected',
              error: { code: 'revision_mismatch', message: 'Draft changed', details: { current } },
            };
            return { status: 200, headers: {}, body: rejection };
          }
          return inner.request(request);
        },
      };
    });
    const session = await create();
    session.edit({ subject: 'Local' });
    await session.flush();
    expect(forks).toHaveLength(1);
  });

  it('keeps content and retries while the server is unreachable', async () => {
    const { create, server, saves } = setup();
    const session = await create();
    server.setOffline(true);
    session.edit({ subject: 'Offline text' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('retrying'));
    expect(session.state.fields.subject).toBe('Offline text');
    expect(session.dirty).toBe(true);
    server.setOffline(false);
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('saved'));
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Offline text');
    expect(saves().at(-1)!.payload.patch).toEqual({ subject: 'Offline text' });
  });

  it('treats provider_error as retryable', async () => {
    const { create, server } = setup();
    const session = await create();
    server.rejectNextCommand('provider_error', 'Provider unavailable');
    session.edit({ subject: 'Again' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('retrying'));
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('saved'));
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Again');
  });

  it('keeps the content on a refusal that does not pass (invalid content)', async () => {
    const { create, server, forks } = setup();
    const session = await create();
    server.rejectNextCommand('bad_request', 'An attachment is listed twice');
    session.edit({ subject: 'Kept' });
    await expect(session.flush()).rejects.toThrow('An attachment is listed twice');
    expect(session.state.saveState).toBe('failed');
    expect(session.unsaved).toBe(true);
    expect(session.state.fields.subject).toBe('Kept');
    expect(forks).toHaveLength(0);
    // The next edit saves everything again.
    session.edit({ subject: 'Kept, fixed' });
    await session.flush();
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Kept, fixed');
  });

  it('keeps a mistyped address local instead of failing the save', async () => {
    const { create, server, saves } = setup();
    const session = await create();
    session.edit({
      to: [{ email: 'ada@example.com' }, { email: 'not an address' }],
      subject: 'Hi',
    });
    await session.flush();
    expect(session.state.saveState).toBe('saved');
    expect(saves().at(-1)!.payload.patch).toMatchObject({ to: [{ email: 'ada@example.com' }] });
    expect(session.state.fields.to).toHaveLength(2);
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Hi');
  });

  it('resends a save whose response was lost as the same command (no fork)', async () => {
    let dropped = false;
    const { create, server, forks, saves } = setup((fake) => {
      const inner = fake.transport();
      return {
        ...inner,
        async request(request: TransportRequest) {
          const response = await inner.request(request);
          const body = request.body as { type?: string } | undefined;
          if (!dropped && body?.type === COMPOSE_COMMANDS.saveDraft) {
            // The server applied it; the answer never arrives.
            dropped = true;
            throw new TransportError('connection reset');
          }
          return response;
        },
      };
    });
    const session = await create();
    session.edit({ subject: 'First' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('retrying'));
    session.edit({ subject: 'First and second' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(saves().length).toBeGreaterThanOrEqual(3));
    await session.flush();
    expect(forks).toHaveLength(0);
    const sent = server.requests
      .filter((r) => r.path === '/v1/commands')
      .map((r) => r.body as { id: string; type: string; payload: { patch: unknown } })
      .filter((b) => b.type === COMPOSE_COMMANDS.saveDraft);
    // The resend is the identical command; the newer edit is a save of its own.
    expect(sent[1]!.id).toBe(sent[0]!.id);
    expect(sent[1]!.payload).toEqual(sent[0]!.payload);
    expect(sent[2]!.payload.patch).toEqual({ subject: 'First and second' });
    expect(server.compose!.drafts).toHaveLength(1);
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('First and second');
  });

  it('keeps a copy when the draft was discarded or sent elsewhere', async () => {
    const { create, server, forks } = setup();
    const discarded = await create();
    discarded.edit({ subject: 'Still mine' });
    await discarded.flush();
    await server.externalCommand(COMPOSE_COMMANDS.discardDraft, { id: discarded.id });
    discarded.applyDeleted(discarded.id);
    expect(discarded.state.deletedElsewhere).toBe(true);
    discarded.edit({ subject: 'Still mine, more' });
    await discarded.flush();
    expect(forks).toHaveLength(1);
    expect(server.compose!.draft(discarded.id)!.draft.subject).toBe('Still mine, more');

    const sent = await create();
    sent.edit({ subject: 'Going out', to: [{ email: 'ada@example.com' }] });
    await sent.flush();
    await server.externalCommand(COMPOSE_COMMANDS.sendDraft, { id: sent.id });
    server.compose!.deliverDue();
    server.clock = () => Date.now() + 60_000;
    server.compose!.deliverDue();
    sent.edit({ subject: 'Going out, edited' });
    await sent.flush();
    expect(forks).toHaveLength(2);
    expect(server.compose!.draft(sent.id)!.draft.subject).toBe('Going out, edited');
  });

  it('retries a refusal that says it is retryable', async () => {
    let refused = false;
    const { create, server } = setup((fake) => {
      const inner = fake.transport();
      return {
        ...inner,
        async request(request: TransportRequest) {
          const body = request.body as { type?: string } | undefined;
          if (!refused && body?.type === COMPOSE_COMMANDS.saveDraft) {
            refused = true;
            const rejection: CommandResponse = {
              id: newId('cmd'),
              status: 'rejected',
              error: {
                code: 'conflict',
                message: 'The draft is still loading from the provider',
                details: { retryable: true },
              },
            };
            return { status: 200, headers: {}, body: rejection };
          }
          return inner.request(request);
        },
      };
    });
    const session = await create();
    session.edit({ subject: 'Patience' });
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('retrying'));
    await vi.advanceTimersByTimeAsync(1100);
    await vi.waitFor(() => expect(session.state.saveState).toBe('saved'));
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Patience');
  });

  it('reloads an edit made elsewhere when nothing local is unsaved', async () => {
    const { create, server } = setup();
    const session = await create();
    session.edit({ subject: 'Mine' });
    await session.flush();
    const row = server.compose!.editElsewhere(session.id, { subject: 'Theirs', text: 'New' });
    session.applyFeed(row);
    await vi.waitFor(() => expect(session.state.contentVersion).toBe(1));
    expect(session.state.fields.subject).toBe('Theirs');
    expect(textOf(session.state.fields.doc)).toBe('New');
  });

  it('saves before sending and returns a failed draft to editing on the next save', async () => {
    const { create, server, options } = setup();
    const session = await create();
    session.edit({ to: [{ email: 'ada@example.com' }], subject: 'Hi', doc: doc('Hello') });
    const result = await session.send();
    expect(result).toMatchObject({ state: 'queued', scheduled: false });
    expect(server.compose!.draft(session.id)!.draft.subject).toBe('Hi');
    const failed = server.compose!.failSend(session.id, 'invalid_recipient');

    const again = await DraftSession.open(session.id, options);
    expect(again.state.draft.state).toBe('failed');
    again.applyFeed(failed);
    again.edit({ to: [{ email: 'grace@example.com' }] });
    await again.flush();
    expect(server.compose!.draft(session.id)!.draft.state).toBe('editing');
  });

  describe('send binding', () => {
    const sends = (server: FakeServer) =>
      server.requests
        .filter((r) => r.path === '/v1/commands')
        .map((r) => r.body as { id: string; type: string; expectedRevision?: number })
        .filter((body) => body.type === COMPOSE_COMMANDS.sendDraft);

    it('sends the revision it last acknowledged, past bookkeeping', async () => {
      const { create, server } = setup();
      const session = await create();
      session.edit({ to: [{ email: 'ada@example.com' }], subject: 'Hi' });
      await session.flush();
      const saved = session.state.draft.editedRevision;
      session.applyFeed(server.compose!.touch(session.id));
      await session.send();
      expect(sends(server).map((s) => s.expectedRevision)).toEqual([saved]);
      expect(server.compose!.draft(session.id)!.draft.state).toBe('queued');
    });

    it('refuses when the draft moved on, loads the newer version and says so', async () => {
      const { create, server, forks } = setup();
      const session = await create();
      session.edit({ to: [{ email: 'ada@example.com' }], subject: 'Mine' });
      await session.flush();
      const theirs = [{ email: 'grace@example.com' }];
      server.compose!.editElsewhere(session.id, { to: theirs, text: 'Theirs' });

      await expect(session.send()).rejects.toMatchObject({ code: 'revision_mismatch' });

      expect(server.compose!.draft(session.id)!.draft.state).toBe('editing');
      expect(session.state).toMatchObject({ editedElsewhere: true, contentVersion: 1 });
      expect(session.state.fields.to).toEqual(theirs);
      expect(textOf(session.state.fields.doc)).toBe('Theirs');
      expect(forks).toHaveLength(0);
      session.edit({ subject: 'Reviewed' });
      expect(session.state.editedElsewhere).toBe(false);
      await expect(session.send()).resolves.toMatchObject({ state: 'queued' });
    });

    it('stays bound to the old revision while the newer version cannot be loaded', async () => {
      let offline = false;
      const { create, server } = setup((fake) => {
        const inner = fake.transport();
        return {
          ...inner,
          request(request: TransportRequest) {
            if (offline && request.method === 'GET') throw new TransportError('offline');
            return inner.request(request);
          },
        };
      });
      const session = await create();
      session.edit({ to: [{ email: 'ada@example.com' }] });
      await session.flush();
      server.compose!.editElsewhere(session.id, { subject: 'Theirs' });
      offline = true;

      await expect(session.send()).rejects.toMatchObject({ code: 'revision_mismatch' });
      await expect(session.send()).rejects.toMatchObject({ code: 'revision_mismatch' });
      expect(session.state.contentVersion).toBe(0);

      offline = false;
      await expect(session.send()).rejects.toMatchObject({ code: 'revision_mismatch' });
      expect(session.state.fields.subject).toBe('Theirs');
      await expect(session.send()).resolves.toMatchObject({ state: 'queued' });
    });

    it('refuses a send pressed while the newer version is still loading', async () => {
      const { create, server } = setup();
      const session = await create();
      session.edit({ to: [{ email: 'ada@example.com' }] });
      await session.flush();
      server.compose!.editElsewhere(session.id, { subject: 'Theirs' });
      const reloading = session.reload();
      const sending = session.send();
      await reloading;

      await expect(sending).rejects.toMatchObject({ code: 'revision_mismatch' });
      expect(server.compose!.draft(session.id)!.draft.state).toBe('editing');
      expect(session.state.fields.subject).toBe('Theirs');
      expect(session.state.editedElsewhere).toBe(true);
    });

    it('ignores a reload that a fork or a newer save overtook', async () => {
      let holdGet: (() => void) | undefined;
      const { create, server } = setup((fake) => {
        const inner = fake.transport();
        return {
          ...inner,
          async request(request: TransportRequest) {
            const response = await inner.request(request);
            if (request.method === 'GET' && holdGet === undefined) {
              await new Promise<void>((resolve) => (holdGet = resolve));
            }
            return response;
          },
        };
      });
      const session = await create();
      session.edit({ to: [{ email: 'ada@example.com' }], subject: 'Mine' });
      await session.flush();
      const original = session.id;
      server.compose!.editElsewhere(original, { subject: 'Theirs' });
      const reloading = session.reload();
      await vi.waitFor(() => expect(holdGet).toBeDefined());
      session.edit({ subject: 'Mine, more' });
      await session.flush();
      expect(session.id).not.toBe(original);
      const fork = session.id;

      holdGet!();
      await reloading;

      expect(session.id).toBe(fork);
      expect(session.state.fields.subject).toBe('Mine, more');
    });
  });

  it('refuses to send without a valid recipient', async () => {
    const { create } = setup();
    const session = await create();
    session.edit({ subject: 'Nobody' });
    await expect(session.send()).rejects.toMatchObject({ code: 'bad_request' });
  });
});
