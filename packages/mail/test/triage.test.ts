// SPDX-License-Identifier: AGPL-3.0-only

// Triage commands and their undo, through the command API, against a scripted provider: local
// state at once (pending attributes, recomputed threads, effects), ops due after the delay, the
// outbox invariant after every step, skips, and the 100-thread cap.
import { MAIL_COMMANDS, type ThreadSummary, type TriageResult } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { labels, triageEffects } from '../src/schema.ts';
import { DRIVERS, createMailDatabase, getJson } from './helpers.ts';
import {
  drain,
  expectInvariant,
  harness,
  membershipOf,
  messageRow,
  notificationsOf,
  opsOf,
  threadRow,
  threadState,
  type Harness,
} from './writeback-helpers.ts';

const result = (response: { result?: unknown }) => response.result as TriageResult;

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`triage commands (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'labels');
    });
    afterEach(async () => {
      await h.close();
    });

    const inboxIds = async () => {
      const { body } = await getJson<{ threads: ThreadSummary[] }>(
        h.app,
        `/v1/mail/threads?view=inbox&mailboxId=${h.mailbox.id}`,
      );
      return body.threads.map((thread) => thread.id);
    };

    it('archives at once, answers with the confirming seq, and writes back after the delay', async () => {
      const a = await h.seed();
      const response = await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId],
        archived: true,
      });
      expect(response.status).toBe('applied');
      expect(result(response)).toEqual({ affected: 1, skipped: [] });
      expect(response.seq).toMatch(/^\d+$/);
      // Optimistic-ready: the thread left the Inbox before the provider heard of it.
      expect(await inboxIds()).toEqual([]);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('pending_remove');
      await expectInvariant(h);
      const [op] = await opsOf(h);
      expect(op).toMatchObject({ kind: 'remove_label', state: 'queued' });
      expect(op!.dueAt.getTime()).toBe(h.clock.now + 2000);

      // Not due yet: nothing reaches the provider.
      await h.writeback(1000);
      expect(h.provider.calls).toEqual([]);
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual([]);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBeNull();
      expect(await opsOf(h)).toEqual([]);
      // Settled: the provider's state was re-read after the write.
      expect(h.provider.calls.map((call) => call.method)).toEqual([
        'applyChanges',
        'getWriteState',
      ]);
      await expectInvariant(h);
    });

    it('the feed changes of a command carry its id', async () => {
      const a = await h.seed();
      const commandId = newId('cmd');
      await h.command(
        MAIL_COMMANDS.setStarred,
        { threadIds: [a.threadId], starred: true },
        commandId,
      );
      const changes = (
        await getJson<{ changes: { commandId: string | null; entityId: string }[] }>(
          h.app,
          '/v1/changes?cursor=0&limit=1000',
        )
      ).body.changes;
      expect(changes.filter((change) => change.entityId === a.threadId).at(-1)?.commandId).toBe(
        commandId,
      );
    });

    it('undo inside the due window never reaches the provider', async () => {
      const a = await h.seed();
      const archive = newId('cmd');
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true }, archive);
      const undo = await h.command(MAIL_COMMANDS.undo, { commandIds: [archive] });
      expect(result(undo)).toEqual({ affected: 1, skipped: [] });
      expect(await inboxIds()).toEqual([a.threadId]);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('synced');
      // Only a settle remains (the provider's changes while pending are re-read).
      expect((await opsOf(h)).map((op) => op.kind)).toEqual(['settle']);
      await expectInvariant(h);
      await drain(h);
      expect(h.provider.applyCalls).toEqual([]);
    });

    it('undo after the write restores the provider too', async () => {
      const a = await h.seed();
      const archive = newId('cmd');
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true }, archive);
      await drain(h);
      await h.command(MAIL_COMMANDS.undo, { commandIds: [archive] });
      await expectInvariant(h);
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['INBOX']);
      expect(await membershipOf(h, a.messageId, 'INBOX')).toBe('synced');
    });

    it('undoes an undo group spanning split commands as one', async () => {
      const seeded = await Promise.all([h.seed(), h.seed(), h.seed()]);
      const undoGroupId = newId('udg');
      await h.command(MAIL_COMMANDS.archive, {
        threadIds: seeded.slice(0, 2).map((s) => s.threadId),
        archived: true,
        undoGroupId,
      });
      await h.command(MAIL_COMMANDS.archive, {
        threadIds: [seeded[2].threadId],
        archived: true,
        undoGroupId,
      });
      expect(await inboxIds()).toEqual([]);
      const undo = await h.command(MAIL_COMMANDS.undo, { undoGroupId });
      expect(result(undo).affected).toBe(3);
      expect((await inboxIds()).sort()).toEqual(seeded.map((s) => s.threadId).sort());
      await expectInvariant(h);
    });

    it('reports an attribute changed since as superseded', async () => {
      const a = await h.seed();
      const star = newId('cmd');
      await h.command(MAIL_COMMANDS.setStarred, { threadIds: [a.threadId], starred: true }, star);
      await h.command(MAIL_COMMANDS.setStarred, { threadIds: [a.threadId], starred: false });
      const undo = await h.command(MAIL_COMMANDS.undo, { commandIds: [star] });
      expect(result(undo)).toEqual({
        affected: 0,
        skipped: [{ id: a.threadId, reason: 'superseded' }],
      });
    });

    it('undoing an archive restores the Inbox and keeps a star set since', async () => {
      const a = await h.seed();
      const archive = newId('cmd');
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: true }, archive);
      await h.command(MAIL_COMMANDS.setStarred, { threadIds: [a.threadId], starred: true });
      const undo = await h.command(MAIL_COMMANDS.undo, { commandIds: [archive] });
      expect(result(undo)).toEqual({ affected: 1, skipped: [] });
      const { body } = await getJson<{ threads: ThreadSummary[] }>(
        h.app,
        `/v1/mail/threads?view=inbox&mailboxId=${h.mailbox.id}`,
      );
      expect(body.threads.map((t) => [t.id, t.starred])).toEqual([[a.threadId, true]]);
      await expectInvariant(h);
    });

    it('done archives and records done_at; re-inboxing clears it', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId],
        archived: true,
        done: true,
      });
      expect((await threadState(h, a.threadId))?.doneAt?.getTime()).toBe(h.clock.now);
      await h.command(MAIL_COMMANDS.archive, { threadIds: [a.threadId], archived: false });
      expect((await threadState(h, a.threadId))?.doneAt).toBeNull();
      expect(await inboxIds()).toEqual([a.threadId]);
      await expectInvariant(h);
    });

    it('trash adds Trash and removes Inbox; untrash restores the Inbox', async () => {
      const a = await h.seed();
      await h.command(MAIL_COMMANDS.trash, { threadIds: [a.threadId], trashed: true });
      expect((await threadRow(h, a.threadId)).inAll).toBe(false);
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['TRASH']);
      await h.command(MAIL_COMMANDS.trash, { threadIds: [a.threadId], trashed: false });
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['INBOX']);
      await expectInvariant(h);
    });

    it('moves to spam and to a label; sets labels', async () => {
      const a = await h.seed();
      const b = await h.seed();
      await h.command(MAIL_COMMANDS.move, {
        threadIds: [a.threadId],
        labelId: await h.labelId('SPAM'),
      });
      await h.command(MAIL_COMMANDS.move, {
        threadIds: [b.threadId],
        labelId: await h.labelId('Label_1'),
      });
      await h.command(MAIL_COMMANDS.setLabels, {
        threadIds: [b.threadId],
        add: [await h.labelId('Label_2')],
      });
      await drain(h);
      expect([...h.provider.messages.get(a.providerMessageId)!.folders]).toEqual(['SPAM']);
      expect([...h.provider.messages.get(b.providerMessageId)!.folders].sort()).toEqual([
        'Label_1',
        'Label_2',
      ]);
      await expectInvariant(h);
    });

    it('reads a thread whole, marks only its latest message unread, and takes message targets', async () => {
      const first = await h.seed({ providerThreadId: 't-read', unread: true });
      const second = await h.seed({ providerThreadId: 't-read', unread: true });
      await h.command(MAIL_COMMANDS.setRead, { threadIds: [first.threadId], read: true });
      expect((await threadRow(h, first.threadId)).unreadCount).toBe(0);
      await h.command(MAIL_COMMANDS.setRead, { threadIds: [first.threadId], read: false });
      expect((await messageRow(h, first.messageId)).unread).toBe(false);
      expect((await messageRow(h, second.messageId)).unread).toBe(true);
      const byMessage = await h.command(MAIL_COMMANDS.setRead, {
        messageIds: [first.messageId],
        read: false,
      });
      expect(result(byMessage).affected).toBe(1);
      await expectInvariant(h);
      await drain(h);
      expect(h.provider.messages.get(first.providerMessageId)!.unread).toBe(true);
    });

    it('coalesces ops on one attribute: last intent wins, a return to base cancels', async () => {
      const a = await h.seed();
      for (const starred of [true, false, true]) {
        await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred });
      }
      const ops = (await opsOf(h)).filter((op) => op.kind !== 'settle');
      expect(ops).toHaveLength(1);
      expect(ops[0]).toMatchObject({ attribute: 'starred', value: true });
      await h.command(MAIL_COMMANDS.setStarred, { messageIds: [a.messageId], starred: false });
      expect((await opsOf(h)).filter((op) => op.kind !== 'settle')).toEqual([]);
      expect((await messageRow(h, a.messageId)).starredProviderState).toBe('synced');
      await expectInvariant(h);
    });

    it('records before and after per message and attribute', async () => {
      const a = await h.seed({ starred: false });
      const commandId = newId('cmd');
      await h.command(
        MAIL_COMMANDS.setStarred,
        { threadIds: [a.threadId], starred: true },
        commandId,
      );
      const effects = await handle.db
        .select()
        .from(triageEffects)
        .where(eq(triageEffects.commandId, commandId));
      expect(effects.map((e) => [e.messageId, e.attribute, e.before, e.after])).toEqual([
        [a.messageId, 'starred', { v: false }, { v: true }],
      ]);
    });

    it('skips mailboxes without write access and unknown threads; caps targets at 100', async () => {
      const a = await h.seed();
      const readOnly = await harness(handle, 'labels', { write: false });
      try {
        const b = await readOnly.seed();
        const missing = newId('thr');
        const response = await h.command(MAIL_COMMANDS.archive, {
          threadIds: [a.threadId, b.threadId, missing],
          archived: true,
        });
        expect(result(response)).toEqual({
          affected: 1,
          skipped: [
            { id: b.threadId, reason: 'no_write_access' },
            { id: missing, reason: 'not_found' },
          ],
        });
      } finally {
        await readOnly.close();
      }
      const tooMany = await h.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: newId('cmd'),
          type: MAIL_COMMANDS.archive,
          payload: { threadIds: Array.from({ length: 101 }, () => newId('thr')), archived: true },
        },
      });
      expect(tooMany.statusCode).toBe(400);
    });
  });

  describe.runIf(driver.enabled)(`triage on a folder provider (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    beforeEach(async () => {
      h = await harness(handle, 'folders');
    });
    afterEach(async () => {
      await h.close();
    });

    it('archives by moving to Archive, keeps sent mail in Sent, and undoes the move', async () => {
      const received = await h.seed({ providerThreadId: 't-f', folders: ['inbox'] });
      const sent = await h.seed({ providerThreadId: 't-f', folders: ['sentitems'] });
      const archive = newId('cmd');
      await h.command(
        MAIL_COMMANDS.archive,
        { threadIds: [received.threadId], archived: true },
        archive,
      );
      expect(await membershipOf(h, received.messageId, 'inbox')).toBe('pending_remove');
      expect(await membershipOf(h, received.messageId, 'archive')).toBe('pending_add');
      expect(await membershipOf(h, sent.messageId, 'sentitems')).toBe('synced');
      await expectInvariant(h);
      await drain(h);
      expect([...h.provider.messages.get(received.providerMessageId)!.folders]).toEqual([
        'archive',
      ]);
      expect(await membershipOf(h, received.messageId, 'inbox')).toBeNull();
      expect(await membershipOf(h, received.messageId, 'archive')).toBe('synced');
      await h.command(MAIL_COMMANDS.undo, { commandIds: [archive] });
      await drain(h);
      expect([...h.provider.messages.get(received.providerMessageId)!.folders]).toEqual(['inbox']);
      await expectInvariant(h);
    });

    it('replaces a queued move with a new destination, and cancels a move back', async () => {
      const a = await h.seed({ folders: ['inbox'] });
      await h.command(MAIL_COMMANDS.move, {
        threadIds: [a.threadId],
        labelId: await h.labelId('projects'),
      });
      await h.command(MAIL_COMMANDS.move, {
        threadIds: [a.threadId],
        labelId: await h.labelId('archive'),
      });
      const moves = (await opsOf(h)).filter((op) => op.kind === 'move');
      expect(moves).toHaveLength(1);
      expect(moves[0]!.labelId).toBe(await h.labelId('archive'));
      expect(moves[0]!.fromLabelId).toBe(await h.labelId('inbox'));
      expect(await membershipOf(h, a.messageId, 'projects')).toBeNull();
      await expectInvariant(h);
      await h.command(MAIL_COMMANDS.move, {
        threadIds: [a.threadId],
        labelId: await h.labelId('inbox'),
      });
      expect((await opsOf(h)).filter((op) => op.kind === 'move')).toEqual([]);
      expect(await membershipOf(h, a.messageId, 'inbox')).toBe('synced');
      expect(await membershipOf(h, a.messageId, 'archive')).toBeNull();
      await expectInvariant(h);
    });

    it('without an Archive folder, Done changes nothing and tells the user once', async () => {
      await handle.db
        .delete(labels)
        .where(and(eq(labels.mailboxId, h.mailbox.id), eq(labels.providerId, 'archive')));
      const a = await h.seed({ folders: ['inbox'] });
      const b = await h.seed({ folders: ['inbox'] });
      const noticesOfMailbox = async () =>
        (await notificationsOf(h)).filter(
          (row) => (row.data as { mailboxId?: string }).mailboxId === h.mailbox.id,
        );

      const done = newId('cmd');
      const response = await h.command(
        MAIL_COMMANDS.archive,
        { threadIds: [a.threadId, b.threadId], archived: true, done: true },
        done,
      );
      expect(result(response)).toEqual({
        affected: 0,
        skipped: [
          { id: a.threadId, reason: 'move_unsupported' },
          { id: b.threadId, reason: 'move_unsupported' },
        ],
      });
      // Nothing changed locally: still in the Inbox, not done, nothing queued for the provider.
      expect(await membershipOf(h, a.messageId, 'inbox')).toBe('synced');
      expect((await threadState(h, a.threadId))?.doneAt ?? null).toBeNull();
      expect(await opsOf(h)).toEqual([]);
      await expectInvariant(h);
      // One notice for the mailbox, saying why (the client explains how to fix it).
      expect((await noticesOfMailbox()).map((row) => row.data)).toEqual([
        {
          kind: 'write_failed',
          commandId: done,
          mailboxId: h.mailbox.id,
          count: 2,
          code: 'no_archive_folder',
        },
      ]);

      // Pressing Done again, or snoozing, answers the same skip without a second notice today.
      const again = await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId],
        archived: true,
        done: true,
      });
      expect(result(again).skipped).toEqual([{ id: a.threadId, reason: 'move_unsupported' }]);
      const snoozed = await h.command(MAIL_COMMANDS.snooze, {
        threadIds: [b.threadId],
        until: new Date(h.clock.now + 3600_000).toISOString(),
      });
      expect(result(snoozed).skipped).toEqual([{ id: b.threadId, reason: 'move_unsupported' }]);
      expect((await threadState(h, b.threadId))?.snoozedUntil ?? null).toBeNull();
      expect(await noticesOfMailbox()).toHaveLength(1);

      // Moving back to the Inbox needs no Archive folder and tells nobody anything.
      const back = await h.command(MAIL_COMMANDS.archive, {
        threadIds: [a.threadId],
        archived: false,
      });
      expect(result(back).skipped).toEqual([]);
      expect(await noticesOfMailbox()).toHaveLength(1);
    });
  });
}
