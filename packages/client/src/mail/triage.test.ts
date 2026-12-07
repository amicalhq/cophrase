// SPDX-License-Identifier: AGPL-3.0-only

import { MAIL_COMMANDS, type CommandResponse, type ThreadSummary } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { FakeServer } from '../testing/fake-server.ts';
import { partitionTargets, triageBlock } from './availability.ts';
import { applyOptimistic, SystemLabels, type TriageCommand } from './optimistic.ts';
import { customSnooze, snoozePresets, wallClock } from './pickers/snooze.ts';
import {
  labelOptions,
  labelPickerMoves,
  moveOptions,
  parseTargetOption,
} from './pickers/targets.ts';
import { chunk } from './undo.ts';

function fixture() {
  const server = new FakeServer({ mail: { threads: 200 } });
  const mail = server.mail!;
  const system = new SystemLabels({
    labels: new Map(mail.labels.map((l) => [l.id, l])),
    mailboxes: new Map(mail.mailboxes.map((m) => [m.id, m])),
  });
  const [gmail, outlook, imap] = mail.mailboxes;
  const inboxOf = (mailboxId: string) => mail.view('inbox').find((t) => t.mailboxId === mailboxId)!;
  return { server, mail, system, gmail: gmail!, outlook: outlook!, imap: imap!, inboxOf };
}

const archive = (thread: ThreadSummary, archived = true): TriageCommand => ({
  type: MAIL_COMMANDS.archive,
  payload: { threadIds: [thread.id], archived },
});

describe('optimistic changes', () => {
  it('archives by label on Gmail and by folder on Outlook and IMAP', () => {
    const { system, gmail, outlook, inboxOf } = fixture();
    const g = inboxOf(gmail.id);
    const gInbox = system.get(gmail.id, 'inbox')!;
    const archived = applyOptimistic(archive(g), g, system);
    expect(archived.labelIds).not.toContain(gInbox);
    expect(applyOptimistic(archive(archived, false), archived, system).labelIds).toContain(gInbox);

    const o = inboxOf(outlook.id);
    const moved = applyOptimistic(archive(o), o, system);
    expect(moved.labelIds).toEqual([system.get(outlook.id, 'archive')]);
    expect(applyOptimistic(archive(moved, false), moved, system).labelIds).toEqual([
      system.get(outlook.id, 'inbox'),
    ]);
  });

  it('trashes, moves, snoozes, labels, reads and stars', () => {
    const { system, gmail, outlook, inboxOf, mail } = fixture();
    const g = inboxOf(gmail.id);
    const trash = system.get(gmail.id, 'trash')!;
    const trashed = applyOptimistic(
      { type: MAIL_COMMANDS.trash, payload: { threadIds: [g.id], trashed: true } },
      g,
      system,
    );
    expect(trashed.labelIds).toContain(trash);
    expect(trashed.labelIds).not.toContain(system.get(gmail.id, 'inbox'));

    const label = mail.labels.find((l) => l.mailboxId === gmail.id && l.type === 'user')!;
    const labeled = applyOptimistic(
      {
        type: MAIL_COMMANDS.setLabels,
        payload: { threadIds: [g.id], add: [label.id], remove: [] },
      },
      g,
      system,
    );
    expect(labeled.labelIds).toContain(label.id);
    // A move to another mailbox's label does not touch the thread.
    const folder = mail.labels.find((l) => l.mailboxId === outlook.id && l.type === 'user')!;
    expect(
      applyOptimistic(
        { type: MAIL_COMMANDS.move, payload: { threadIds: [g.id], labelId: folder.id } },
        g,
        system,
      ),
    ).toBe(g);
    // Labels never apply to folder mailboxes.
    const o = inboxOf(outlook.id);
    expect(
      applyOptimistic(
        {
          type: MAIL_COMMANDS.setLabels,
          payload: { threadIds: [o.id], add: [folder.id], remove: [] },
        },
        o,
        system,
      ),
    ).toBe(o);

    const snoozed = applyOptimistic(
      { type: MAIL_COMMANDS.snooze, payload: { threadIds: [g.id], until: '2030-01-01T08:00:00Z' } },
      g,
      system,
    );
    expect(snoozed.labelIds).not.toContain(system.get(gmail.id, 'inbox'));

    const read = applyOptimistic(
      { type: MAIL_COMMANDS.setRead, payload: { threadIds: [g.id], read: true } },
      { ...g, unreadCount: 2 },
      system,
    );
    expect(read.unreadCount).toBe(0);
    const unread = applyOptimistic(
      { type: MAIL_COMMANDS.setRead, payload: { threadIds: [g.id], read: false } },
      read,
      system,
    );
    expect(unread.unreadCount).toBe(1);
    const starred = applyOptimistic(
      { type: MAIL_COMMANDS.setStarred, payload: { threadIds: [g.id], starred: true } },
      { ...g, starred: false },
      system,
    );
    expect(starred.starred).toBe(true);
    expect(starred.labelIds).toContain(system.get(gmail.id, 'starred'));
  });
});

describe('availability', () => {
  it('blocks read-only grants, expired sign-ins and moves on IMAP without MOVE', () => {
    const base = { id: 'mbx_1', provider: 'imap', status: 'ready' } as const;
    const caps = { multiLabel: false, categories: false, folders: true, serverSearch: true };
    expect(triageBlock({ ...base, capabilities: { ...caps, write: true } }, true)).toBeUndefined();
    expect(triageBlock({ ...base, capabilities: { ...caps, write: false } }, false)).toBe(
      'no_write_access',
    );
    expect(
      triageBlock({ ...base, capabilities: { ...caps, write: true, move: false } }, true),
    ).toBe('move_unsupported');
    expect(
      triageBlock({ ...base, capabilities: { ...caps, write: true, move: false } }, false),
    ).toBeUndefined();
    expect(
      triageBlock(
        { ...base, status: 'reconnect_required', capabilities: { ...caps, write: true } },
        false,
      ),
    ).toBe('reconnect_required');
    const mailboxes = new Map([
      ['mbx_1', { ...base, capabilities: { ...caps, write: true, move: false } }],
    ]);
    const { allowed, blocked } = partitionTargets(
      [{ mailboxId: 'mbx_1' }, { mailboxId: 'mbx_2' }],
      mailboxes,
      true,
    );
    expect(allowed).toHaveLength(1);
    expect(blocked).toEqual([expect.objectContaining({ reason: 'move_unsupported' })]);
  });
});

describe('snooze times', () => {
  it('offers presets in the user’s time zone', () => {
    // Tuesday 10:20 in Berlin.
    const now = new Date('2026-11-03T09:20:00Z');
    const presets = snoozePresets(now, 'Europe/Berlin');
    expect(presets.map((p) => p.key)).toEqual([
      'later_today',
      'tomorrow',
      'this_weekend',
      'next_week',
    ]);
    const at = (key: string) =>
      wallClock(presets.find((p) => p.key === key)!.until, 'Europe/Berlin');
    expect(at('later_today')).toMatchObject({ day: 3, hour: 14, minute: 0 });
    expect(at('tomorrow')).toMatchObject({ day: 4, hour: 8 });
    expect(at('this_weekend')).toMatchObject({ day: 7, hour: 8, weekday: 6 });
    expect(at('next_week')).toMatchObject({ day: 9, hour: 8, weekday: 1 });
    // Late in the evening there is no "later today"; on Saturday no "this weekend".
    const saturdayNight = snoozePresets(new Date('2026-11-07T21:30:00Z'), 'Europe/Berlin');
    expect(saturdayNight.map((p) => p.key)).toEqual(['tomorrow', 'next_week']);
  });

  it('turns a custom wall-clock time into an instant across DST', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    expect(customSnooze('2026-07-01', '09:30', 'Europe/Berlin', now)?.toISOString()).toBe(
      '2026-07-01T07:30:00.000Z',
    );
    expect(customSnooze('2026-12-01', '09:30', 'Europe/Berlin', now)?.toISOString()).toBe(
      '2026-12-01T08:30:00.000Z',
    );
    // 02:30 does not exist on the spring-forward night; it moves forward.
    expect(customSnooze('2026-03-29', '02:30', 'Europe/Berlin', now)?.toISOString()).toBe(
      '2026-03-29T01:30:00.000Z',
    );
    expect(customSnooze('2026-02-31', '09:00', 'UTC', now)).toBeUndefined();
    expect(customSnooze('2025-12-31', '09:00', 'UTC', now)).toBeUndefined();
    expect(customSnooze('soon', '09:00', 'UTC', now)).toBeUndefined();
  });
});

describe('picker options', () => {
  it('lists folders for one mailbox and system targets across mailboxes', () => {
    const { mail, gmail, outlook, inboxOf } = fixture();
    const g = inboxOf(gmail.id);
    const o = inboxOf(outlook.id);
    const mailboxes = new Map(mail.mailboxes.map((m) => [m.id, m]));
    const one = moveOptions([o], mail.labels, mailboxes);
    expect(one.slice(0, 4).map((x) => x.id)).toEqual([
      'system:inbox',
      'system:archive',
      'system:spam',
      'system:trash',
    ]);
    expect(one.some((x) => x.id.startsWith('label:'))).toBe(true);
    expect(moveOptions([g, o], mail.labels, mailboxes).map((x) => x.id)).toHaveLength(4);
    expect(parseTargetOption('system:spam')).toEqual({ kind: 'system', system: 'spam' });
    expect(parseTargetOption('system:sent')).toBeUndefined();

    expect(labelPickerMoves([o], mailboxes)).toBe(true);
    expect(labelPickerMoves([g, o], mailboxes)).toBe(false);
    const label = mail.labels.find((l) => l.mailboxId === gmail.id && l.type === 'user')!;
    const options = labelOptions(
      [{ ...g, labelIds: [...g.labelIds, label.id] }],
      mail.labels,
      mailboxes,
    );
    expect(options.find((x) => x.id === `label:${label.id}`)?.checked).toBe(true);
    expect(
      options.every(
        (x) => mail.labels.find((l) => `label:${l.id}` === x.id)?.mailboxId === gmail.id,
      ),
    ).toBe(true);
  });

  it('chunks selections at the server limit', () => {
    expect(chunk(Array.from({ length: 250 }, (_, i) => i)).map((c) => c.length)).toEqual([
      100, 100, 50,
    ]);
  });
});

describe('fake server triage', () => {
  async function send(server: FakeServer, type: string, payload: unknown) {
    const response = await server.handle({
      method: 'POST',
      path: '/v1/commands',
      body: { id: newId('cmd'), type, payload },
    });
    return response.body as CommandResponse;
  }

  it('skips mailboxes without write access or MOVE, and refuses over 100 threads', async () => {
    const server = new FakeServer({
      mail: {
        threads: 60,
        fixtures: false,
        mailboxes: [
          { provider: 'gmail', address: 'ro@example.com', write: false },
          { provider: 'imap', address: 'old@example.com', move: false },
        ],
      },
    });
    const mail = server.mail!;
    const [readOnly, noMove] = mail.mailboxes;
    const a = mail.view('inbox').find((t) => t.mailboxId === readOnly!.id)!;
    const b = mail.view('inbox').find((t) => t.mailboxId === noMove!.id)!;
    await expect(
      send(server, MAIL_COMMANDS.archive, { threadIds: [a.id, b.id], archived: true }),
    ).resolves.toMatchObject({
      status: 'applied',
      result: {
        affected: 0,
        skipped: [
          { id: a.id, reason: 'no_write_access' },
          { id: b.id, reason: 'move_unsupported' },
        ],
      },
    });
    await expect(
      send(server, MAIL_COMMANDS.setStarred, { threadIds: [b.id], starred: true }),
    ).resolves.toMatchObject({
      status: 'applied',
      result: { affected: 1, skipped: [] },
    });
    const many = Array.from({ length: 101 }, () => newId('thr'));
    await expect(
      send(server, MAIL_COMMANDS.archive, { threadIds: many, archived: true }),
    ).resolves.toMatchObject({
      status: 'rejected',
      error: { code: 'bad_request' },
    });
  });

  it('undo restores what a command changed unless something changed it since', async () => {
    const server = new FakeServer({ mail: { threads: 60 } });
    const mail = server.mail!;
    const [first, second] = mail.view('inbox');
    const command = newId('cmd');
    await server.handle({
      method: 'POST',
      path: '/v1/commands',
      body: {
        id: command,
        type: MAIL_COMMANDS.archive,
        payload: { threadIds: [first!.id, second!.id], archived: true },
      },
    });
    // Someone stars the second thread and re-inboxes the first elsewhere: per attribute, the
    // second's Inbox comes back with its star kept; the first's Inbox changed since.
    mail.updateThread(second!.id, { starred: !second!.starred });
    const inbox = mail.labels.find(
      (l) => l.mailboxId === first!.mailboxId && l.systemId === 'inbox',
    )!;
    mail.updateThread(first!.id, { labelIds: [...mail.thread(first!.id)!.labelIds, inbox.id] });
    const undo = await send(server, MAIL_COMMANDS.undo, { commandIds: [command] });
    expect(undo).toMatchObject({
      status: 'applied',
      result: { affected: 1, skipped: [{ id: first!.id, reason: 'superseded' }] },
    });
    expect(mail.thread(second!.id)!.labelIds).toContain(
      mail.labels.find((l) => l.mailboxId === second!.mailboxId && l.systemId === 'inbox')!.id,
    );
    expect(mail.thread(second!.id)!.starred).toBe(!second!.starred);
  });

  it('unsnoozing keeps done', async () => {
    const server = new FakeServer({ mail: { threads: 40 } });
    const mail = server.mail!;
    const [first] = mail.view('inbox');
    mail.setThreadState(first!.id, {
      doneAt: '2026-11-01T00:00:00.000Z',
      snoozedUntil: '2030-01-01T00:00:00.000Z',
    });
    await send(server, MAIL_COMMANDS.snooze, { threadIds: [first!.id], until: null });
    expect(mail.threadState(first!.id)).toMatchObject({
      snoozedUntil: null,
      doneAt: '2026-11-01T00:00:00.000Z',
    });
  });
});

describe('select all', () => {
  it('reads a list page by page and says when it stopped at the limit', async () => {
    const server = new FakeServer({ mail: { threads: 600 } });
    const { createApiClient } = await import('../api.ts');
    const { createMailApi } = await import('./api.ts');
    const { selectAllThreads } = await import('./select-all.ts');
    const mail = createMailApi(createApiClient(server.transport()));
    const inbox = server.mail!.view('inbox');
    const progress: number[] = [];
    const all = await selectAllThreads(
      mail,
      { view: 'inbox' },
      { onProgress: (n) => progress.push(n) },
    );
    expect(all).toMatchObject({ capped: false });
    expect(all.threads.map((t) => t.id)).toEqual(inbox.map((t) => t.id));
    expect(progress.at(-1)).toBe(inbox.length);
    const capped = await selectAllThreads(mail, { view: 'inbox' }, { limit: 120 });
    expect(capped.capped).toBe(true);
    expect(capped.threads.map((t) => t.id)).toEqual(inbox.slice(0, 120).map((t) => t.id));
  });
});
