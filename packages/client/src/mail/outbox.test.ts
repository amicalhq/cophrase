// SPDX-License-Identifier: AGPL-3.0-only

import {
  MAIL_COMMANDS,
  type CommandResponse,
  type ThreadSummary,
  type TransportRequest,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient, type ApiClient } from '../api.ts';
import { FakeServer } from '../testing/fake-server.ts';
import { SystemLabels, type TriageCommand } from './optimistic.ts';
import { createTriageOutbox, type FeedProgress, type TriageOutbox } from './outbox.ts';
import { createThreadWindows, type ThreadList, type ThreadWindows } from './thread-windows.ts';
import { createTriage, type Triage } from './undo.ts';
import type { ViewContext } from './views.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function isCommand(request: TransportRequest, type?: string) {
  return (
    request.path === '/v1/commands' &&
    (type === undefined || (request.body as { type?: string } | undefined)?.type === type)
  );
}

/** A gate the fake server waits on before handling matching requests. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

function setup(
  options: {
    threads?: number;
    mailboxes?: ConstructorParameters<typeof FakeServer>[0];
    events?: Pick<Parameters<typeof createTriageOutbox>[0], 'onRejected' | 'onSkipped'>;
  } = {},
) {
  const server = new FakeServer(options.mailboxes ?? { mail: { threads: options.threads ?? 300 } });
  const api = createApiClient(server.transport());
  const mail = server.mail!;
  const context = (): ViewContext => ({
    labels: new Map(mail.labels.map((l) => [l.id, l])),
    unifiedMailboxIds: new Set(
      mail.preferences.filter((p) => p.includeInUnified).map((p) => p.mailboxId),
    ),
    views: new Map(mail.views.map((v) => [v.id, v])),
    // Thread states as the client's collection would hold them.
    hold: {
      checkpoint: null,
      states: new Map(
        mail
          .view('inbox')
          .concat(mail.view('all'))
          .flatMap((t) => {
            const state = mail.threadState(t.id);
            return state ? [[t.id, state] as const] : [];
          }),
      ),
    },
  });
  const system = () =>
    new SystemLabels({
      labels: new Map(mail.labels.map((l) => [l.id, l])),
      mailboxes: new Map(mail.mailboxes.map((m) => [m.id, m])),
    });
  const late: { windows?: ThreadWindows } = {};
  const outbox = createTriageOutbox({
    api,
    feed: {
      cursor: () => late.windows!.feedCursor(),
      subscribe: (listener) => late.windows!.subscribeFeed(listener),
      pull: () => late.windows!.pull(),
    },
    onOverlayChange: (threads, change) => late.windows!.overlayChanged(threads, change),
    confirmTimeoutMs: 5000,
    retryBaseMs: 5,
    ...options.events,
  });
  const windows = createThreadWindows({
    api,
    windowSize: 50,
    initialCursor: () => Promise.resolve(server.seq),
    viewContext: context,
    pollIntervalMs: 0,
    reconcileDelayMs: 20,
    overlay: outbox,
  });
  late.windows = windows;
  const triage = createTriage({
    outbox,
    system,
    stateOf: (id) => outbox.applyState(id, mail.threadState(id)),
  });
  cleanups.push(
    () => windows.dispose(),
    () => outbox.dispose(),
  );
  return { server, mail, api, windows, outbox, triage, system };
}

async function inbox(windows: ThreadWindows, rows = 60): Promise<ThreadList> {
  const list = windows.list({ view: 'inbox' });
  const lease = list.lease();
  lease.setRange(0, rows);
  cleanups.push(() => lease.release());
  await vi.waitFor(() => {
    expect(list.getSnapshot().status).toBe('ready');
    expect(list.windows().every((w) => w.status === 'ready')).toBe(true);
  });
  return list;
}

const ids = (list: ThreadList, n: number) => Array.from({ length: n }, (_, i) => list.rowAt(i)?.id);

const archive = (threadIds: Id<'thr'>[], undoGroupId?: Id<'udg'>): TriageCommand => ({
  type: MAIL_COMMANDS.archive,
  payload: { threadIds, archived: true, ...(undoGroupId ? { undoGroupId } : {}) },
});

function archiveAction(triage: Triage, threads: readonly ThreadSummary[]) {
  return triage.run({ label: 'Archived', parts: [{ threads, command: archive }] })!;
}

describe('triage outbox', () => {
  it('sends commands first in, first out, one at a time', async () => {
    const { server, mail, triage } = setup();
    const [a, b, c] = mail.view('inbox');
    const hold = gate();
    let inFlight = 0;
    let most = 0;
    server.beforeRequest = async (request) => {
      if (!isCommand(request)) return;
      inFlight++;
      most = Math.max(most, inFlight);
      await hold.opened;
    };
    const original = server.handle.bind(server);
    server.handle = async (request) => {
      const response = await original(request);
      if (isCommand(request)) inFlight--;
      return response;
    };
    const runs = [a!, b!, c!].map((thread) => archiveAction(triage, [thread]));
    await vi.waitFor(() => expect(server.requests.filter((r) => isCommand(r))).toHaveLength(1));
    hold.open();
    await Promise.all(runs.map((run) => run.settled));
    const sent = server.requests
      .filter((r) => isCommand(r))
      .map((r) => r.body as { payload: { threadIds: string[] } });
    expect(sent.map((s) => s.payload.threadIds[0])).toEqual([a!.id, b!.id, c!.id]);
    expect(most).toBe(1);
  });

  it('hides threads at once and keeps the overlay until the feed reaches the response seq', async () => {
    const { server, mail, windows, triage, outbox } = setup();
    const list = await inbox(windows);
    const [first, second] = mail.view('inbox');
    const total = list.getSnapshot().total!;
    // The feed lags: no change events reach the client until the test lets them.
    let release!: () => void;
    const lag = new Promise<void>((resolve) => (release = resolve));
    server.beforeRequest = async (request) => {
      if (request.path.startsWith('/v1/changes')) await lag;
    };

    const run = archiveAction(triage, [first!]);
    // Hidden in the same tick, before the server answered.
    expect(list.indexOf(first!.id)).toBeUndefined();
    expect(list.rowAt(0)?.id).toBe(second!.id);
    expect(list.getSnapshot().total).toBe(total - 1);

    await vi.waitFor(() => expect(outbox.entries()[0]?.state).toBe('applied'));
    // Applied on the server, but the thread feed has not caught up: still overlaid.
    expect(outbox.overlays(first!.id)).toBe(true);
    release();
    const [outcome] = await run.settled;
    expect(outcome).toMatchObject({ status: 'applied', result: { affected: 1, skipped: [] } });
    expect(BigInt(windows.feedCursor()!)).toBeGreaterThanOrEqual(BigInt(server.seq));
    expect(outbox.overlays(first!.id)).toBe(false);
    expect(list.indexOf(first!.id)).toBeUndefined();
    expect(list.getSnapshot().total).toBe(total - 1);
  });

  it('reverts a rejected command in the list and reports it', async () => {
    const onRejected = vi.fn();
    const { server, mail, windows, triage } = setup({ events: { onRejected } });
    const list = await inbox(windows);
    const first = mail.view('inbox')[0]!;
    const total = list.getSnapshot().total!;
    server.rejectNextCommand('provider_error', 'Nope');
    const run = archiveAction(triage, [first]);
    expect(list.indexOf(first.id)).toBeUndefined();
    const [outcome] = await run.settled;
    expect(outcome!.status).toBe('rejected');
    await vi.waitFor(() => expect(list.rowAt(0)?.id).toBe(first.id));
    expect(list.getSnapshot().total).toBe(total);
    expect(onRejected).toHaveBeenCalledWith(
      expect.objectContaining({ type: MAIL_COMMANDS.archive }),
      expect.objectContaining({ code: 'provider_error' }),
    );
  });

  it('reverts skipped threads at once and keeps the others', async () => {
    const onSkipped = vi.fn();
    const { server, mail, windows, triage } = setup({
      events: { onSkipped },
      mailboxes: {
        mail: {
          threads: 200,
          mailboxes: [
            { provider: 'gmail', address: 'a@example.com', weight: 1 },
            { provider: 'gmail', address: 'b@example.com', weight: 1, write: false },
          ],
        },
      },
    });
    const list = await inbox(windows, 100);
    const [writable, readOnly] = mail.mailboxes;
    const inboxRows = mail.view('inbox');
    const a = inboxRows.find((t) => t.mailboxId === writable!.id)!;
    const b = inboxRows.find((t) => t.mailboxId === readOnly!.id)!;
    const run = triage.run({
      label: 'Archived',
      parts: [{ threads: [a, b], command: archive }],
    })!;
    expect(list.indexOf(a.id)).toBeUndefined();
    expect(list.indexOf(b.id)).toBeUndefined();
    const [outcome] = await run.settled;
    expect(outcome).toMatchObject({
      status: 'applied',
      result: { affected: 1, skipped: [{ id: b.id, reason: 'no_write_access' }] },
    });
    expect(onSkipped).toHaveBeenCalledWith(expect.anything(), [
      { id: b.id, reason: 'no_write_access' },
    ]);
    expect(list.indexOf(b.id)).not.toBeUndefined();
    expect(list.indexOf(a.id)).toBeUndefined();
    expect(server.mail!.thread(b.id)!.labelIds).toEqual(b.labelIds);
  });

  it('applies incoming feed changes under a pending command instead of holding them back', async () => {
    const { server, mail, windows, triage } = setup();
    const list = await inbox(windows);
    const [first, second] = mail.view('inbox');
    const hold = gate();
    server.beforeRequest = async (request) => {
      if (isCommand(request)) await hold.opened;
    };
    // Archive the second thread, and star it: both pending while the server holds commands.
    const run = archiveAction(triage, [second!]);
    expect(list.indexOf(second!.id)).toBeUndefined();
    // Meanwhile the provider delivers a new message to it, and another thread changes.
    mail.updateThread(second!.id, {
      snippet: 'A new reply',
      lastMessageAt: new Date(mail.now + 60_000).toISOString(),
    });
    mail.updateThread(first!.id, { snippet: 'Edited elsewhere' });
    await windows.pull();
    // The other thread's change shows right away; the archived one stays hidden over the new row.
    expect(list.rowAt(0)?.snippet).toBe('Edited elsewhere');
    expect(list.indexOf(second!.id)).toBeUndefined();
    hold.open();
    await run.settled;
    expect(list.indexOf(second!.id)).toBeUndefined();
    expect(mail.thread(second!.id)!.snippet).toBe('A new reply');
  });

  it('retries a transport failure with the same command id', async () => {
    const { server, mail, triage } = setup();
    const first = mail.view('inbox')[0]!;
    let failures = 2;
    server.beforeRequest = (request) => {
      if (isCommand(request) && failures-- > 0) throw new Error('offline');
    };
    const run = archiveAction(triage, [first]);
    const [outcome] = await run.settled;
    expect(outcome!.status).toBe('applied');
    const sent = server.requests
      .filter((r) => isCommand(r))
      .map((r) => (r.body as { id: string }).id);
    expect(sent).toHaveLength(3);
    expect(new Set(sent).size).toBe(1);
  });

  it('corrects counts read while a command has not reached the server', async () => {
    const { server, mail, windows, triage } = setup();
    const list = await inbox(windows);
    const first = mail.view('inbox')[0]!;
    const total = list.getSnapshot().total!;
    const hold = gate();
    server.beforeRequest = async (request) => {
      if (isCommand(request)) await hold.opened;
    };
    const run = archiveAction(triage, [first]);
    await list.refresh();
    expect(list.getSnapshot().total).toBe(total - 1);
    expect(list.indexOf(first.id)).toBeUndefined();
    hold.open();
    await run.settled;
    await list.refresh();
    expect(list.getSnapshot().total).toBe(total - 1);
  });

  it('drops an overlay on a write-back failure notice', async () => {
    const { server, mail, windows, triage, outbox } = setup();
    const list = await inbox(windows);
    const first = mail.view('inbox')[0]!;
    let release!: () => void;
    const lag = new Promise<void>((resolve) => (release = resolve));
    server.beforeRequest = async (request) => {
      if (request.path.startsWith('/v1/changes')) await lag;
    };
    const run = archiveAction(triage, [first]);
    const commandId = run.entry.commandIds[0]!;
    await vi.waitFor(() => expect(outbox.entries()[0]?.state).toBe('applied'));
    // The provider refused it: the server reverts and notifies before the feed caught up.
    expect(mail.failWriteBack(commandId)).toBe(true);
    expect(server.notifications.map((n) => n.data)).toEqual([
      expect.objectContaining({ kind: 'write_failed', commandId, count: 1 }),
    ]);
    expect(outbox.fail(commandId)).toBe(true);
    await expect(run.settled).resolves.toEqual([{ status: 'failed' }]);
    release();
    await windows.pull();
    await vi.waitFor(() => expect(list.rowAt(0)?.id).toBe(first.id));
  });

  it('splits bulk actions at 100 threads under one undo group and undoes them as one', async () => {
    const { server, mail, windows, triage } = setup({ threads: 600 });
    const list = await inbox(windows, 200);
    const all = mail.view('inbox');
    expect(all.length).toBeGreaterThan(150);
    const chosen = all.slice(0, 150);
    const total = list.getSnapshot().total!;
    const run = archiveAction(triage, chosen);
    expect(list.getSnapshot().total).toBe(total - 150);
    await run.settled;
    const sent = server.requests
      .filter((r) => isCommand(r, MAIL_COMMANDS.archive))
      .map((r) => (r.body as { payload: { threadIds: string[]; undoGroupId?: string } }).payload);
    expect(sent.map((p) => p.threadIds.length)).toEqual([100, 50]);
    expect(sent[0]!.undoGroupId).toBeDefined();
    expect(sent[1]!.undoGroupId).toBe(sent[0]!.undoGroupId);
    expect(mail.view('inbox').length).toBe(all.length - 150);

    const undone = triage.undo()!;
    // The overlay restores every thread before the server answers.
    expect(list.getSnapshot().total).toBe(total);
    const outcome = await undone.settled;
    expect(outcome).toMatchObject({ status: 'applied', result: { affected: 150, skipped: [] } });
    const undo = server.requests.filter((r) => isCommand(r, MAIL_COMMANDS.undo));
    expect(undo).toHaveLength(1);
    expect((undo[0]!.body as { payload: unknown }).payload).toEqual({
      undoGroupId: sent[0]!.undoGroupId,
    });
    expect(mail.view('inbox').map((t) => t.id)).toEqual(all.map((t) => t.id));
    await vi.waitFor(() => expect(ids(list, 3)).toEqual(all.slice(0, 3).map((t) => t.id)));
    expect(triage.canUndo()).toBe(false);
  });

  it('undoes a single command by its id and keeps at most 20 groups', async () => {
    const { server, mail, triage } = setup();
    const rows = mail.view('inbox').slice(0, 22);
    const runs = rows.map((thread) =>
      triage.run({
        label: 'Starred',
        parts: [
          {
            threads: [thread],
            command: (threadIds) => ({
              type: MAIL_COMMANDS.setStarred,
              payload: { threadIds, starred: !thread.starred },
            }),
          },
        ],
      })!,
    );
    await Promise.all(runs.map((r) => r.settled));
    expect(triage.stack()).toHaveLength(20);
    const last = rows.at(-1)!;
    const undone = triage.undo()!;
    await undone.settled;
    const undo = server.requests.filter((r) => isCommand(r, MAIL_COMMANDS.undo)).at(-1)!;
    expect((undo.body as { payload: unknown }).payload).toEqual({
      commandIds: [runs.at(-1)!.entry.commandIds[0]],
    });
    expect(mail.thread(last.id)!.starred).toBe(last.starred);
  });

  it('moves done and snoozed threads into the Done and Snoozed views at once', async () => {
    const { server, mail, windows, triage } = setup();
    const doneView = mail.views.find((v) => v.presetKey === 'done')!;
    const snoozedView = mail.views.find((v) => v.presetKey === 'snoozed')!;
    const done = windows.list({ view: `view:${doneView.id}` });
    const snoozed = windows.list({ view: `view:${snoozedView.id}` });
    for (const list of [done, snoozed]) {
      const lease = list.lease();
      lease.setRange(0, 50);
      cleanups.push(() => lease.release());
    }
    await vi.waitFor(() => expect(done.getSnapshot().total).toBe(0));
    await vi.waitFor(() => expect(snoozed.getSnapshot().total).toBe(0));
    const [first, second] = mail.view('inbox');
    const hold = gate();
    server.beforeRequest = async (request) => {
      if (isCommand(request)) await hold.opened;
    };
    triage.run({
      label: 'Marked done',
      parts: [
        {
          threads: [first!],
          command: (threadIds) => ({
            type: MAIL_COMMANDS.archive,
            payload: { threadIds, archived: true, done: true },
          }),
        },
      ],
    });
    triage.run({
      label: 'Snoozed',
      parts: [
        {
          threads: [second!],
          command: (threadIds) => ({
            type: MAIL_COMMANDS.snooze,
            payload: { threadIds, until: '2031-01-01T08:00:00.000Z' },
          }),
        },
      ],
    });
    // Before the server has either command, the threads show in their views.
    expect(done.rowAt(0)?.id).toBe(first!.id);
    expect(done.getSnapshot().total).toBe(1);
    expect(snoozed.rowAt(0)?.id).toBe(second!.id);
    hold.open();
    await vi.waitFor(() => expect(mail.threadState(second!.id)?.snoozedUntil).not.toBeNull());
  });

  it('undo reverts only what the action changed', async () => {
    const { server, mail, windows, triage, outbox } = setup();
    await inbox(windows);
    const first = mail.view('inbox').find((t) => !t.starred)!;
    const hold = gate();
    server.beforeRequest = async (request) => {
      if (isCommand(request)) await hold.opened;
    };
    const archived = archiveAction(triage, [first]);
    triage.run({
      label: 'Starred',
      parts: [
        {
          threads: [first],
          command: (threadIds) => ({
            type: MAIL_COMMANDS.setStarred,
            payload: { threadIds, starred: true },
          }),
        },
      ],
    });
    // Undo the archive (not the latest action): the star set after it stays.
    triage.undo(archived.entry);
    const shown = outbox.apply(first);
    expect(shown.starred).toBe(true);
    expect(shown.labelIds).toEqual(expect.arrayContaining(first.labelIds));
    hold.open();
    await outbox.idle();
    expect(mail.thread(first.id)!.starred).toBe(true);
    expect(mail.view('inbox').some((t) => t.id === first.id)).toBe(true);
  });

  it('drops an undo entry when nothing changed', async () => {
    const { mail, triage } = setup({
      mailboxes: {
        mail: {
          threads: 20,
          fixtures: false,
          mailboxes: [{ provider: 'gmail', address: 'ro@example.com', write: false }],
        },
      },
    });
    const run = archiveAction(triage, [mail.view('inbox')[0]!]);
    expect(triage.canUndo()).toBe(true);
    await run.settled;
    await vi.waitFor(() => expect(triage.canUndo()).toBe(false));
  });

  it('re-reads a count taken while a command was in flight', async () => {
    const { server, mail, windows, triage } = setup();
    const list = await inbox(windows);
    const total = list.getSnapshot().total!;
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    server.beforeRequest = async (request) => {
      // The command is applied, but its answer arrives late.
      if (isCommand(request)) setTimeout(release, 150);
      if (request.path.startsWith('/v1/mail/threads/count')) await Promise.resolve();
    };
    const original = server.handle.bind(server);
    server.handle = async (request) => {
      const response = await original(request);
      if (isCommand(request)) await slow;
      return response;
    };
    const run = archiveAction(triage, [mail.view('inbox')[0]!]);
    await vi.waitFor(() => expect(mail.view('inbox').length).toBe(total - 1));
    await list.refresh();
    await run.settled;
    expect(list.getSnapshot().total).toBe(total - 1);
  });

  it('keeps an unconfirmed overlay while the feed fails, and waits for the state feed', async () => {
    const api = {
      commands: {
        send: vi.fn((c: { id?: Id<'cmd'> }) =>
          Promise.resolve<CommandResponse>({
            id: c.id!,
            status: 'applied',
            seq: '10',
            result: { affected: 1, skipped: [] },
          }),
        ),
      },
    } as unknown as ApiClient;
    const feedListeners = new Set<() => void>();
    let threadCursor = '5';
    let stateCursor = '5';
    const stateListeners = new Set<() => void>();
    const feed: FeedProgress = {
      cursor: () => threadCursor,
      subscribe: (l) => (feedListeners.add(l), () => feedListeners.delete(l)),
      pull: () => Promise.resolve(),
    };
    const stateFeed: FeedProgress = {
      cursor: () => stateCursor,
      subscribe: (l) => (stateListeners.add(l), () => stateListeners.delete(l)),
      pull: () => Promise.resolve(),
    };
    const outbox = createTriageOutbox({ api, feed, stateFeed, confirmTimeoutMs: 30 });
    cleanups.push(() => outbox.dispose());
    const thread = { id: 'thr_y' } as unknown as ThreadSummary;
    const { settled } = outbox.enqueue({
      type: MAIL_COMMANDS.archive,
      payload: { threadIds: [thread.id], archived: true, done: true },
      targets: [thread],
      patch: (t) => t,
      statePatch: (_id, state) => ({ ...state, doneAt: '2026-11-03T00:00:00.000Z' }),
    });
    await vi.waitFor(() => expect(outbox.entries()[0]?.state).toBe('applied'));
    // Past the timeout with no successful feed read (offline): still overlaid.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(outbox.overlays(thread.id)).toBe(true);
    // The thread feed reaches the seq; the state feed has not: still overlaid until a read.
    threadCursor = '10';
    outbox.fail('cmd_none');
    expect(outbox.overlays(thread.id)).toBe(true);
    stateCursor = '10';
    for (const listener of stateListeners) listener();
    await expect(settled).resolves.toMatchObject({ status: 'applied' });
    expect(outbox.applyState(thread.id, undefined)).toBeUndefined();
    void feedListeners;
  });

  it('answers a command without seq once the feed has been read', async () => {
    const api = {
      commands: {
        send: vi.fn((c: { id?: Id<'cmd'> }) =>
          Promise.resolve<CommandResponse>({
            id: c.id!,
            status: 'applied',
            result: { affected: 0, skipped: [] },
          }),
        ),
      },
    } as unknown as ApiClient;
    const pull = vi.fn(() => Promise.resolve());
    const feed: FeedProgress = { cursor: () => '5', subscribe: () => () => {}, pull };
    const outbox: TriageOutbox = createTriageOutbox({ api, feed });
    const thread = { id: 'thr_x' } as unknown as ThreadSummary;
    const { settled } = outbox.enqueue({
      type: MAIL_COMMANDS.setRead,
      payload: { threadIds: [thread.id], read: true },
      targets: [thread],
      patch: (t) => ({ ...t, unreadCount: 0 }),
    });
    await expect(settled).resolves.toMatchObject({ status: 'applied' });
    expect(pull).toHaveBeenCalled();
    expect(outbox.overlays(thread.id)).toBe(false);
  });
});
