// SPDX-License-Identifier: AGPL-3.0-only

import { Label, Mailbox, ThreadSummary } from '@cophrase/contracts';
import { type DatabaseHandle, ensureLocalIdentity, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  applyFlagUpdates,
  clearFolderMemberships,
  deleteMessages,
  deleteUnplacedMessages,
  getSyncState,
  inBatches,
  listIdentities,
  MAX_BATCH_SIZE,
  recomputeLabelThreads,
  removeFolders,
  removePlacements,
  removePlacementsByUid,
  repairLabelCounts,
  saveSyncState,
  setFolderUidValidity,
  updateCoverage,
  upsertBodies,
  upsertFolders,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import {
  attachments,
  labels,
  mailboxes,
  messageBodies,
  messageLabels,
  messages,
  threadLabels,
  threads,
} from '../src/schema.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  attachment,
  changesSince,
  createMailDatabase,
  latestCursor,
  message,
} from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail repository on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let identity: LocalIdentity;
    let mailbox: MailboxRef;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      identity = await ensureLocalIdentity(handle.db);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      mailbox = await addMailbox(handle, identity);
      await handle.db.transaction((tx) => upsertFolders(tx, mailbox, GMAIL_FOLDERS));
    });

    const upsert = (
      batch: Parameters<typeof upsertMessages>[2],
      options?: Parameters<typeof upsertMessages>[3],
    ) => handle.db.transaction((t) => upsertMessages(t, mailbox, batch, options));
    const labelId = async (providerId: string) => {
      const [row] = await handle.db
        .select()
        .from(labels)
        .where(and(eq(labels.mailboxId, mailbox.id), eq(labels.providerId, providerId)));
      return row!;
    };
    const threadOf = async (providerThreadId: string) => {
      const [row] = await handle.db
        .select()
        .from(threads)
        .where(
          and(eq(threads.mailboxId, mailbox.id), eq(threads.providerThreadId, providerThreadId)),
        );
      return row;
    };
    const since = (cursor: string) =>
      changesSince(handle, mailbox.organizationId, cursor, [{ type: 'mailbox', id: mailbox.id }]);

    it('creates a mailbox with a mailbox-level sync state and a mailbox change', async () => {
      const cursor = await latestCursor(handle, identity.organizationId);
      const created = await addMailbox(handle, identity);
      const { changes } = await changesSince(handle, identity.organizationId, cursor, [
        { type: 'mailbox', id: created.id },
      ]);
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        entity: 'mailbox',
        op: 'upsert',
        revision: 1,
        actor: 'system:mail-sync',
      });
      const parsed = Mailbox.parse(changes[0]!.data);
      expect(parsed.sync).toMatchObject({ coveredSince: null, messagesSynced: 0 });
      expect(await getSyncState(handle.db, created)).toMatchObject({
        resource: 'mail',
        folderId: null,
      });
    });

    it('upserts folders idempotently, resolving parents, and emits label changes once', async () => {
      const labelsNow = await handle.db
        .select()
        .from(labels)
        .where(eq(labels.mailboxId, mailbox.id));
      expect(labelsNow).toHaveLength(GMAIL_FOLDERS.length);
      const alpha = labelsNow.find((row) => row.providerId === 'Label_2')!;
      const projects = labelsNow.find((row) => row.providerId === 'Label_1')!;
      expect(alpha.parentId).toBe(projects.id);
      expect(alpha).toMatchObject({
        source: 'provider',
        ownerType: 'mailbox',
        ownerId: mailbox.id,
        revision: 1,
      });

      const cursor = await latestCursor(handle, mailbox.organizationId);
      await handle.db.transaction((t) => upsertFolders(t, mailbox, GMAIL_FOLDERS));
      expect((await since(cursor)).changes).toEqual([]);

      const renamed = GMAIL_FOLDERS.map((folder) =>
        folder.providerId === 'Label_1' ? { ...folder, name: 'Work', color: '#ff0000' } : folder,
      );
      await handle.db.transaction((t) => upsertFolders(t, mailbox, renamed));
      const { changes } = await since(cursor);
      expect(changes).toHaveLength(1);
      expect(Label.parse(changes[0]!.data)).toMatchObject({
        name: 'Work',
        color: '#ff0000',
        revision: 2,
      });
    });

    it('reports a UIDVALIDITY change instead of applying it', async () => {
      const imap = await addMailbox(handle, identity, { provider: 'imap' });
      const folder = {
        providerId: 'INBOX',
        name: 'Inbox',
        parentProviderId: null,
        type: 'system' as const,
        systemId: 'inbox' as const,
        isFolder: true,
        uidValidity: '1',
      };
      const first = await handle.db.transaction((t) => upsertFolders(t, imap, [folder]));
      expect(first.uidValidityChanged).toEqual([]);
      const second = await handle.db.transaction((t) =>
        upsertFolders(t, imap, [{ ...folder, uidValidity: '2' }]),
      );
      expect(second.uidValidityChanged).toEqual([first.labelIds.get('INBOX')]);
      const [row] = await handle.db
        .select()
        .from(labels)
        .where(eq(labels.id, first.labelIds.get('INBOX')!));
      expect(row!.uidvalidity).toBe('1');
    });

    it('upserts messages into threads with derived summaries and label counts', async () => {
      const cursor = await latestCursor(handle, mailbox.organizationId);
      const t = `t-${newId('thr')}`;
      const result = await upsert([
        message({
          providerThreadId: t,
          internalDate: new Date('2026-02-01T10:00:00Z'),
          subject: 'Plan',
          from: { name: 'Alice', email: 'alice@example.com' },
          unread: true,
        }),
        message({
          providerThreadId: t,
          internalDate: new Date('2026-02-01T11:00:00Z'),
          subject: 'Re: Plan',
          from: { name: 'Bob', email: 'bob@example.com' },
          snippet: 'latest',
          folders: ['INBOX', 'Label_1'],
          starred: true,
        }),
        message({
          providerThreadId: t,
          internalDate: new Date('2026-02-01T12:00:00Z'),
          subject: 'Re: Plan',
          from: { name: 'Alice A.', email: 'ALICE@example.com' },
          snippet: 'newest',
          attachments: [attachment()],
          folders: ['SENT'],
        }),
      ]);
      expect(result.inserted).toBe(3);
      expect(result.unknownFolders).toEqual([]);
      const thread = (await threadOf(t))!;
      expect(thread).toMatchObject({
        subject: 'Plan',
        snippet: 'newest',
        messageCount: 3,
        unreadCount: 1,
        starred: true,
        hasAttachments: true,
        inAll: true,
        revision: 1,
      });
      // Senders deduplicated by address, most recent last.
      expect(thread.participants.map((p) => p.email)).toEqual([
        'bob@example.com',
        'ALICE@example.com',
      ]);
      const inbox = await labelId('INBOX');
      const sent = await labelId('SENT');
      const projects = await labelId('Label_1');
      expect([...thread.labelIds].sort()).toEqual([inbox.id, sent.id, projects.id].sort());
      expect(inbox).toMatchObject({ totalCount: 1, unreadCount: 1 });

      const { changes } = await since(cursor);
      const threadChanges = changes.filter((change) => change.entity === 'thread');
      expect(threadChanges).toHaveLength(1);
      expect(threadChanges[0]).toMatchObject({
        scopeType: 'mailbox',
        scopeId: mailbox.id,
        op: 'upsert',
      });
      ThreadSummary.parse(threadChanges[0]!.data);
      expect(
        changes
          .filter((change) => change.entity === 'label')
          .map((change) => change.entityId)
          .sort(),
      ).toEqual([inbox.id, sent.id, projects.id].sort());
      const mailboxChange = changes.find((change) => change.entity === 'mailbox');
      expect(Mailbox.parse(mailboxChange!.data).sync.messagesSynced).toBe(3);
    });

    it('is idempotent: replaying the same batch changes and emits nothing', async () => {
      const batch = [
        message({ unread: true }),
        message({ folders: ['INBOX', 'STARRED'], starred: true }),
      ];
      await upsert(batch);
      const cursor = await latestCursor(handle, mailbox.organizationId);
      const replay = await upsert(batch);
      expect(replay).toMatchObject({ inserted: 0, updated: 0, threadsChanged: [] });
      expect((await since(cursor)).changes).toEqual([]);
      const [count] = await handle.db
        .select({ n: mailboxes.messageCount })
        .from(mailboxes)
        .where(eq(mailboxes.id, mailbox.id));
      expect(count!.n).toBe(2);
    });

    it('updates a thread on a flag change and bumps only its revision', async () => {
      const first = message({ unread: true });
      await upsert([first]);
      const before = (await threadOf(first.providerThreadId))!;
      const cursor = await latestCursor(handle, mailbox.organizationId);
      await upsert([{ ...first, unread: false }]);
      const after = (await threadOf(first.providerThreadId))!;
      expect(after).toMatchObject({ unreadCount: 0, revision: before.revision + 1 });
      const { changes } = await since(cursor);
      expect(changes.map((change) => change.entity).sort()).toEqual(['label', 'thread']);
      expect((await labelId('INBOX')).unreadCount).toBe(0);
    });

    it('reports placements in unknown folders and skips them', async () => {
      const result = await upsert([message({ folders: ['INBOX', 'Label_99'] })]);
      expect(result.unknownFolders).toEqual(['Label_99']);
    });

    it('merges placements: provider data never touches pending memberships', async () => {
      const original = message({ folders: ['INBOX', 'Label_1'] });
      const { messageIds } = await upsert([original]);
      const messageId = messageIds.get(original.providerMessageId)!;
      const inbox = await labelId('INBOX');
      const projects = await labelId('Label_1');
      const alpha = await labelId('Label_2');
      // A local archive (pending_remove on INBOX) and a local label add (pending_add on Alpha).
      await handle.db
        .update(messageLabels)
        .set({ providerState: 'pending_remove' })
        .where(and(eq(messageLabels.messageId, messageId), eq(messageLabels.labelId, inbox.id)));
      await handle.db.insert(messageLabels).values({
        messageId,
        labelId: alpha.id,
        mailboxId: mailbox.id,
        providerState: 'pending_add',
      });
      // The provider has not applied either yet: still INBOX + Label_1, and no Alpha.
      await upsert([original]);
      const rows = await handle.db
        .select()
        .from(messageLabels)
        .where(eq(messageLabels.messageId, messageId));
      expect(Object.fromEntries(rows.map((row) => [row.labelId, row.providerState]))).toEqual({
        [inbox.id]: 'pending_remove',
        [projects.id]: 'synced',
        [alpha.id]: 'pending_add',
      });
      // Provider drops Label_1 (synced: removed); pending rows stay.
      await upsert([{ ...original, placements: [{ folderProviderId: 'INBOX' }] }]);
      const after = await handle.db
        .select()
        .from(messageLabels)
        .where(eq(messageLabels.messageId, messageId));
      expect(after.map((row) => row.labelId).sort()).toEqual([inbox.id, alpha.id].sort());
    });

    it('computes summaries from effective memberships including pending state', async () => {
      const original = message({ folders: ['INBOX'] });
      const { messageIds } = await upsert([original]);
      const messageId = messageIds.get(original.providerMessageId)!;
      const inbox = await labelId('INBOX');
      const alpha = await labelId('Label_2');
      await handle.db
        .update(messageLabels)
        .set({ providerState: 'pending_remove' })
        .where(and(eq(messageLabels.messageId, messageId), eq(messageLabels.labelId, inbox.id)));
      await handle.db.insert(messageLabels).values({
        messageId,
        labelId: alpha.id,
        mailboxId: mailbox.id,
        providerState: 'pending_add',
      });
      const thread = (await threadOf(original.providerThreadId))!;
      const cursor = await latestCursor(handle, mailbox.organizationId);
      await handle.db.transaction(async (t) => {
        const { ChangeBuffer, recomputeThreads } = await import('../src/repository.ts');
        const buffer = new ChangeBuffer(mailbox.organizationId);
        await recomputeThreads(t, buffer, [thread.id]);
        await buffer.flush(t);
      });
      const recomputed = (await threadOf(original.providerThreadId))!;
      expect(recomputed.labelIds).toEqual([alpha.id]);
      const views = await handle.db
        .select()
        .from(threadLabels)
        .where(eq(threadLabels.threadId, thread.id));
      expect(views.map((row) => row.labelId)).toEqual([alpha.id]);
      expect((await labelId('INBOX')).totalCount).toBe(0);
      expect((await since(cursor)).changes.some((change) => change.entityId === thread.id)).toBe(
        true,
      );
    });

    it('keeps a pending flag local and takes provider data for the other one', async () => {
      const original = message({ unread: true });
      const { messageIds } = await upsert([original]);
      const messageId = messageIds.get(original.providerMessageId)!;
      await handle.db
        .update(messages)
        .set({ unread: false, unreadProviderState: 'pending' })
        .where(eq(messages.id, messageId));
      await upsert([{ ...original, unread: true, starred: true, subject: 'Changed subject' }]);
      const [row] = await handle.db.select().from(messages).where(eq(messages.id, messageId));
      // `unread` is pending (ours wins); `starred` is synced (the provider's change lands).
      expect(row).toMatchObject({ unread: false, starred: true, subject: 'Changed subject' });
      const updates = await handle.db.transaction((t) =>
        applyFlagUpdates(t, mailbox, [
          { providerMessageId: original.providerMessageId, unread: true },
        ]),
      );
      expect(updates.missing).toEqual([]);
      const [still] = await handle.db.select().from(messages).where(eq(messages.id, messageId));
      expect(still!.unread).toBe(false);
    });

    it('applies provider flag and placement updates and reports unknown messages', async () => {
      const original = message({ folders: ['INBOX'] });
      await upsert([original]);
      const result = await handle.db.transaction((t) =>
        applyFlagUpdates(t, mailbox, [
          {
            providerMessageId: original.providerMessageId,
            starred: true,
            placements: [{ folderProviderId: 'TRASH' }],
          },
          { providerMessageId: 'missing-one', unread: true },
        ]),
      );
      expect(result.missing).toEqual(['missing-one']);
      const thread = (await threadOf(original.providerThreadId))!;
      expect(thread).toMatchObject({
        starred: true,
        inAll: false,
        labelIds: [(await labelId('TRASH')).id],
      });
    });

    it('moves a message between threads and deletes the emptied thread', async () => {
      const original = message({ providerThreadId: 'old-thread-' + newId('thr') });
      await upsert([original]);
      const oldThread = (await threadOf(original.providerThreadId))!;
      const cursor = await latestCursor(handle, mailbox.organizationId);
      const moved = { ...original, providerThreadId: 'new-thread-' + newId('thr') };
      await upsert([moved]);
      expect(await threadOf(original.providerThreadId)).toBeUndefined();
      expect((await threadOf(moved.providerThreadId))!.messageCount).toBe(1);
      const { changes } = await since(cursor);
      expect(changes.find((change) => change.entityId === oldThread.id)).toMatchObject({
        op: 'delete',
        revision: oldThread.revision + 1,
      });
    });

    it('removes memberships per folder and deletes a message only when no membership is left', async () => {
      const folderBox = await addMailbox(handle, identity, { provider: 'microsoft' });
      await handle.db.transaction((t) =>
        upsertFolders(t, folderBox, [
          {
            providerId: 'f-inbox',
            name: 'Inbox',
            parentProviderId: null,
            type: 'system',
            systemId: 'inbox',
            isFolder: true,
          },
          {
            providerId: 'f-archive',
            name: 'Archive',
            parentProviderId: null,
            type: 'system',
            systemId: 'archive',
            isFolder: true,
          },
        ]),
      );
      const moved = message({ folders: ['f-inbox'] });
      await handle.db.transaction((t) => upsertMessages(t, folderBox, [moved]));
      // Move: added to Archive first, removed from Inbox in another folder's delta.
      await handle.db.transaction((t) =>
        upsertMessages(t, folderBox, [
          {
            ...moved,
            placements: [{ folderProviderId: 'f-inbox' }, { folderProviderId: 'f-archive' }],
          },
        ]),
      );
      const affected = await handle.db.transaction((t) =>
        removePlacements(t, folderBox, [
          { providerMessageId: moved.providerMessageId, folderProviderId: 'f-inbox' },
        ]),
      );
      expect(affected).toHaveLength(1);
      expect(
        await handle.db.transaction((t) => deleteUnplacedMessages(t, folderBox, affected)),
      ).toEqual([]);
      // Deleted: removed from Archive too; the message goes at the end of the round.
      await handle.db.transaction((t) =>
        removePlacements(t, folderBox, [
          { providerMessageId: moved.providerMessageId, folderProviderId: 'f-archive' },
        ]),
      );
      const deleted = await handle.db.transaction((t) =>
        deleteUnplacedMessages(t, folderBox, affected),
      );
      expect(deleted).toEqual(affected);
      const [row] = await handle.db.select().from(messages).where(eq(messages.id, affected[0]!));
      expect(row!.deletedAt).not.toBeNull();
      expect(row!.threadId).toBeNull();
      const [box] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, folderBox.id));
      expect(box!.messageCount).toBe(0);
    });

    it('deletes Gmail messages fully and revives one that reappears, keeping its body', async () => {
      const gone = message({ folders: [] });
      const kept = message({ providerThreadId: gone.providerThreadId, folders: ['INBOX'] });
      const { messageIds } = await upsert([gone, kept]);
      await handle.db.transaction((t) =>
        upsertBodies(t, mailbox, [
          { providerMessageId: gone.providerMessageId, html: '<p>x</p>', text: 'x' },
        ]),
      );
      const deleted = await handle.db.transaction((t) =>
        deleteMessages(t, mailbox, [gone.providerMessageId]),
      );
      expect(deleted).toEqual([messageIds.get(gone.providerMessageId)]);
      expect((await threadOf(gone.providerThreadId))!.messageCount).toBe(1);
      await upsert([gone]);
      const [revived] = await handle.db.select().from(messages).where(eq(messages.id, deleted[0]!));
      expect(revived!.deletedAt).toBeNull();
      expect((await threadOf(gone.providerThreadId))!.messageCount).toBe(2);
      const bodies = await handle.db
        .select()
        .from(messageBodies)
        .where(eq(messageBodies.messageId, deleted[0]!));
      expect(bodies).toHaveLength(1);
    });

    it('keeps a deleted message alive while it has a pending membership', async () => {
      const original = message({ folders: ['INBOX'] });
      const { messageIds } = await upsert([original]);
      const messageId = messageIds.get(original.providerMessageId)!;
      const alpha = await labelId('Label_2');
      await handle.db.insert(messageLabels).values({
        messageId,
        labelId: alpha.id,
        mailboxId: mailbox.id,
        providerState: 'pending_add',
      });
      expect(
        await handle.db.transaction((t) =>
          deleteMessages(t, mailbox, [original.providerMessageId]),
        ),
      ).toEqual([]);
      const thread = (await threadOf(original.providerThreadId))!;
      expect(thread.labelIds).toEqual([alpha.id]);
    });

    it('replaces attachments, or keeps them for metadata-only data', async () => {
      const original = message({
        attachments: [
          attachment({ providerRef: 'a1' }),
          attachment({
            providerRef: 'img',
            contentId: '<logo@x>',
            inline: true,
            mimeType: 'image/png',
          }),
        ],
      });
      const { messageIds } = await upsert([original]);
      const messageId = messageIds.get(original.providerMessageId)!;
      const list = () =>
        handle.db.select().from(attachments).where(eq(attachments.messageId, messageId));
      expect((await list()).map((row) => row.contentId).sort()).toEqual(['logo@x', null].sort());
      await upsert([{ ...original, attachments: [], snippet: 'metadata only' }], {
        attachments: 'keep',
      });
      expect(await list()).toHaveLength(2);
      expect((await threadOf(original.providerThreadId))!.hasAttachments).toBe(true);
      await upsert([
        {
          ...original,
          attachments: [attachment({ providerRef: 'img', contentId: 'logo@x', inline: true })],
        },
      ]);
      expect((await list()).map((row) => row.providerRef)).toEqual(['img']);
      expect((await threadOf(original.providerThreadId))!.hasAttachments).toBe(false);
    });

    it('marks outside-window messages and brings them inside when listed in the window', async () => {
      const original = message();
      const { messageIds } = await upsert([original], { outsideWindow: true });
      const id = messageIds.get(original.providerMessageId)!;
      const outside = async () =>
        (await handle.db.select().from(messages).where(eq(messages.id, id)))[0]!.outsideWindow;
      expect(await outside()).toBe(true);
      await upsert([original], { outsideWindow: true });
      expect(await outside()).toBe(true);
      await upsert([original]);
      expect(await outside()).toBe(false);
      await upsert([original], { outsideWindow: true });
      expect(await outside()).toBe(false);
    });

    it('stores bodies with a content hash and a full-text vector over subject, sender and text', async () => {
      const original = message({
        subject: 'Quarterly numbers',
        from: { name: 'Zed Finance', email: 'zed@corp.example' },
      });
      const { messageIds } = await upsert([original]);
      const id = messageIds.get(original.providerMessageId)!;
      const result = await handle.db.transaction((t) =>
        upsertBodies(t, mailbox, [
          {
            providerMessageId: original.providerMessageId,
            html: '<p>Budget</p>',
            text: 'The budget is approved',
          },
          { providerMessageId: 'nope', html: null, text: 'x' },
        ]),
      );
      expect(result).toEqual({ stored: 1, missing: ['nope'] });
      const again = await handle.db.transaction((t) =>
        upsertBodies(t, mailbox, [
          {
            providerMessageId: original.providerMessageId,
            html: '<p>Budget</p>',
            text: 'The budget is approved',
          },
        ]),
      );
      expect(again.stored).toBe(0);
      const match = async (q: string) =>
        (
          await handle.db
            .select({ id: messageBodies.messageId })
            .from(messageBodies)
            .where(
              sql`${messageBodies.searchVector} @@ plainto_tsquery('simple', ${q}) and ${messageBodies.messageId} = ${id}`,
            )
        ).length;
      expect(await match('budget approved')).toBe(1);
      expect(await match('quarterly')).toBe(1);
      expect(await match('zed')).toBe(1);
      expect(await match('missing')).toBe(0);
      // A subject change reaches the vector.
      await upsert([{ ...original, subject: 'Annual numbers' }]);
      expect(await match('annual')).toBe(1);
    });

    it('updates coverage and emits a mailbox change only when progress moves', async () => {
      const cursor = await latestCursor(handle, mailbox.organizationId);
      const since1 = new Date('2025-06-01T00:00:00Z');
      await handle.db.transaction((t) =>
        updateCoverage(t, mailbox, { metadataSince: since1, bodiesSince: since1 }),
      );
      await handle.db.transaction((t) => updateCoverage(t, mailbox, { metadataSince: since1 }));
      await handle.db.transaction((t) =>
        saveSyncState(t, mailbox, {}, { cursor: 'h-1', status: 'incremental' }),
      );
      const { changes } = await since(cursor);
      expect(changes).toHaveLength(1);
      expect(Mailbox.parse(changes[0]!.data).sync).toMatchObject({
        coveredSince: since1.toISOString(),
        bodiesSince: since1.toISOString(),
      });
      // Per-folder states are separate rows keyed by folder.
      const inbox = await labelId('INBOX');
      await handle.db.transaction((t) =>
        saveSyncState(t, mailbox, { folderId: inbox.id }, { cursor: 'delta-1' }),
      );
      expect((await getSyncState(handle.db, mailbox, { folderId: inbox.id }))!.cursor).toBe(
        'delta-1',
      );
      expect((await getSyncState(handle.db, mailbox))!.cursor).toBe('h-1');
    });

    it('clears a folder in batches for a UIDVALIDITY reset; messages survive', async () => {
      const imap = await addMailbox(handle, identity, { provider: 'imap' });
      const { labelIds } = await handle.db.transaction((t) =>
        upsertFolders(t, imap, [
          {
            providerId: 'INBOX',
            name: 'INBOX',
            parentProviderId: null,
            type: 'system',
            systemId: 'inbox',
            isFolder: true,
            uidValidity: '7',
          },
        ]),
      );
      const inboxId = labelIds.get('INBOX')!;
      const batch = Array.from({ length: 5 }, (_, index) =>
        message({ folders: [{ folderProviderId: 'INBOX', uid: String(index + 1) }] }),
      );
      await handle.db.transaction((t) => upsertMessages(t, imap, batch));
      const uids = await handle.db
        .select({ uid: messageLabels.uid })
        .from(messageLabels)
        .where(eq(messageLabels.labelId, inboxId));
      expect(uids.map((row) => row.uid).sort()).toEqual([1, 2, 3, 4, 5]);
      let rounds = 0;
      for (;;) {
        rounds += 1;
        const step = await handle.db.transaction((t) =>
          clearFolderMemberships(t, imap, inboxId, { limit: 2 }),
        );
        if (step.done) break;
      }
      expect(rounds).toBe(3);
      await handle.db.transaction((t) => setFolderUidValidity(t, mailbox, inboxId, '8'));
      const live = await handle.db
        .select()
        .from(messages)
        .where(and(eq(messages.mailboxId, imap.id), isNull(messages.deletedAt)));
      expect(live).toHaveLength(5);
      expect(
        await handle.db.select().from(threads).where(eq(threads.mailboxId, imap.id)),
      ).toHaveLength(5);
      const [inbox] = await handle.db.select().from(labels).where(eq(labels.id, inboxId));
      expect(inbox).toMatchObject({ totalCount: 0, uidvalidity: '8' });
      // Re-listing restores memberships with the new UIDs.
      await handle.db.transaction((t) =>
        upsertMessages(
          t,
          imap,
          batch.map((m, index) => ({
            ...m,
            placements: [{ folderProviderId: 'INBOX', uid: String(index + 100) }],
          })),
        ),
      );
      const [refilled] = await handle.db.select().from(labels).where(eq(labels.id, inboxId));
      expect(refilled!.totalCount).toBe(5);
    });

    it('removes folders, emits label deletes and recomputes their threads', async () => {
      const original = message({ folders: ['INBOX', 'Label_2'] });
      await upsert([original]);
      const alpha = await labelId('Label_2');
      const cursor = await latestCursor(handle, mailbox.organizationId);
      await handle.db.transaction((t) => removeFolders(t, mailbox, ['Label_2']));
      const thread = (await threadOf(original.providerThreadId))!;
      expect(thread.labelIds).toEqual([(await labelId('INBOX')).id]);
      const { changes } = await since(cursor);
      expect(changes.find((change) => change.entityId === alpha.id)).toMatchObject({
        op: 'delete',
        entity: 'label',
      });
    });

    it('keeps incremental label counts equal to a full recount through mixed operations', async () => {
      const batch = Array.from({ length: 40 }, (_, index) =>
        message({
          providerThreadId: `mix-${mailbox.id}-${index % 13}`,
          unread: index % 3 === 0,
          folders: index % 4 === 0 ? ['INBOX', 'Label_1'] : index % 5 === 0 ? ['TRASH'] : ['INBOX'],
        }),
      );
      await inBatches(handle.db, batch, (t, items) => upsertMessages(t, mailbox, items), 7);
      await handle.db.transaction((t) =>
        applyFlagUpdates(
          t,
          mailbox,
          batch
            .slice(0, 10)
            .map((m) => ({ providerMessageId: m.providerMessageId, unread: false })),
        ),
      );
      await handle.db.transaction((t) =>
        deleteMessages(
          t,
          mailbox,
          batch.slice(10, 15).map((m) => m.providerMessageId),
        ),
      );
      await handle.db.transaction((t) =>
        removePlacements(
          t,
          mailbox,
          batch
            .slice(15, 20)
            .map((m) => ({ providerMessageId: m.providerMessageId, folderProviderId: 'INBOX' })),
        ),
      );
      const before = await handle.db.select().from(labels).where(eq(labels.mailboxId, mailbox.id));
      const repaired = await handle.db.transaction((t) => repairLabelCounts(t, mailbox));
      expect(repaired).toBe(0);
      const after = await handle.db.select().from(labels).where(eq(labels.mailboxId, mailbox.id));
      expect(after.map((row) => [row.id, row.totalCount, row.unreadCount])).toEqual(
        before.map((row) => [row.id, row.totalCount, row.unreadCount]),
      );
      const inbox = after.find((row) => row.providerId === 'INBOX')!;
      const [direct] = await handle.db
        .select({ n: sql<number>`count(distinct ${threads.id})::int` })
        .from(threads)
        .where(and(eq(threads.mailboxId, mailbox.id), sql`${inbox.id} = any(${threads.labelIds})`));
      expect(inbox.totalCount).toBe(direct!.n);
    });

    it('keeps memberships outside the folders a folder-provider call covered', async () => {
      const imap = await addMailbox(handle, identity, { provider: 'imap' });
      const { labelIds } = await handle.db.transaction((t) =>
        upsertFolders(t, imap, [
          {
            providerId: 'INBOX',
            name: 'INBOX',
            parentProviderId: null,
            type: 'system',
            systemId: 'inbox',
            isFolder: true,
            uidValidity: '1',
          },
          {
            providerId: 'Work',
            name: 'Work',
            parentProviderId: null,
            type: 'user',
            systemId: null,
            isFolder: true,
            uidValidity: '9',
          },
        ]),
      );
      const inbox = labelIds.get('INBOX')!;
      const work = labelIds.get('Work')!;
      const copy = message({ folders: [{ folderProviderId: 'INBOX', uid: '5' }] });
      await handle.db.transaction((t) =>
        upsertMessages(t, imap, [copy], { coveredFolders: [inbox] }),
      );
      // The Work folder's sync reports the same Message-ID there.
      await handle.db.transaction((t) =>
        upsertMessages(
          t,
          imap,
          [{ ...copy, placements: [{ folderProviderId: 'Work', uid: '77' }] }],
          {
            coveredFolders: [work],
          },
        ),
      );
      const rows = await handle.db
        .select()
        .from(messageLabels)
        .where(eq(messageLabels.mailboxId, imap.id));
      expect(rows.map((row) => [row.labelId, row.uid]).sort()).toEqual(
        [
          [inbox, 5],
          [work, 77],
        ].sort(),
      );
      // Same for flag/placement updates: only the covered folder is authoritative.
      await handle.db.transaction((t) =>
        applyFlagUpdates(t, imap, [{ providerMessageId: copy.providerMessageId, placements: [] }], {
          coveredFolders: [work],
        }),
      );
      const after = await handle.db
        .select()
        .from(messageLabels)
        .where(eq(messageLabels.mailboxId, imap.id));
      expect(after.map((row) => row.labelId)).toEqual([inbox]);
      // Without coveredFolders the placements are the complete set (Gmail).
      await handle.db.transaction((t) =>
        upsertMessages(t, imap, [
          { ...copy, placements: [{ folderProviderId: 'Work', uid: '78' }] },
        ]),
      );
      const complete = await handle.db
        .select()
        .from(messageLabels)
        .where(eq(messageLabels.mailboxId, imap.id));
      expect(complete.map((row) => row.labelId)).toEqual([work]);
    });

    it('expunges by UID under the stored UIDVALIDITY and lists identities in pages', async () => {
      const imap = await addMailbox(handle, identity, { provider: 'imap' });
      const { labelIds } = await handle.db.transaction((t) =>
        upsertFolders(t, imap, [
          {
            providerId: 'INBOX',
            name: 'INBOX',
            parentProviderId: null,
            type: 'system',
            systemId: 'inbox',
            isFolder: true,
            uidValidity: '3',
          },
          {
            providerId: 'Archive',
            name: 'Archive',
            parentProviderId: null,
            type: 'system',
            systemId: 'archive',
            isFolder: true,
            uidValidity: '4',
          },
        ]),
      );
      const inbox = labelIds.get('INBOX')!;
      const batch = [1, 2, 3].map((uid) =>
        message({
          folders: [
            { folderProviderId: 'INBOX', uid: String(uid) },
            { folderProviderId: 'Archive', uid: String(uid + 10) },
          ],
        }),
      );
      await handle.db.transaction((t) => upsertMessages(t, imap, batch));
      const stale = await handle.db.transaction((t) =>
        removePlacementsByUid(t, imap, { labelId: inbox, uidValidity: '2', uids: [1] }),
      );
      expect(stale).toEqual({ stale: true, messageIds: [] });
      const removed = await handle.db.transaction((t) =>
        removePlacementsByUid(t, imap, {
          folderProviderId: 'INBOX',
          uidValidity: '3',
          uids: [1, 2, 99],
        }),
      );
      expect(removed.stale).toBe(false);
      expect(removed.messageIds).toHaveLength(2);
      // Still in Archive: nothing is unplaced yet.
      expect(
        await handle.db.transaction((t) => deleteUnplacedMessages(t, imap, removed.messageIds)),
      ).toEqual([]);

      const entries = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: Awaited<ReturnType<typeof listIdentities>> = await listIdentities(
          handle.db,
          imap.id,
          cursor,
          2,
        );
        entries.push(...page.entries);
        cursor = page.next;
        pages += 1;
      } while (cursor);
      expect(pages).toBe(2);
      expect(entries).toHaveLength(4);
      expect(entries).toContainEqual({
        providerMessageId: batch[2]!.providerMessageId,
        folderProviderId: 'INBOX',
        uidValidity: '3',
        uid: 3,
      });
    });

    it('moves an existing folder under a folder created in the same call', async () => {
      const box = await addMailbox(handle, identity, { provider: 'microsoft' });
      await handle.db.transaction((t) =>
        upsertFolders(t, box, [
          {
            providerId: 'child',
            name: 'Child',
            parentProviderId: null,
            type: 'user',
            systemId: null,
            isFolder: true,
          },
        ]),
      );
      const result = await handle.db.transaction((t) =>
        upsertFolders(t, box, [
          {
            providerId: 'child',
            name: 'Child',
            parentProviderId: 'parent',
            type: 'user',
            systemId: null,
            isFolder: true,
          },
          {
            providerId: 'parent',
            name: 'Parent',
            parentProviderId: 'grand',
            type: 'user',
            systemId: null,
            isFolder: true,
          },
          {
            providerId: 'grand',
            name: 'Grand',
            parentProviderId: null,
            type: 'user',
            systemId: null,
            isFolder: true,
          },
        ]),
      );
      const rows = await handle.db.select().from(labels).where(eq(labels.mailboxId, box.id));
      const byProvider = new Map(rows.map((row) => [row.providerId, row]));
      expect(byProvider.get('child')!.parentId).toBe(result.labelIds.get('parent'));
      expect(byProvider.get('parent')!.parentId).toBe(result.labelIds.get('grand'));
      expect(byProvider.get('child')!.revision).toBe(2);
    });

    it('gives each system role to one label and swaps roles without conflicts', async () => {
      const box = await addMailbox(handle, identity, { provider: 'imap' });
      const folder = (providerId: string, systemId: 'inbox' | 'trash' | null) => ({
        providerId,
        name: providerId,
        parentProviderId: null,
        type: systemId ? ('system' as const) : ('user' as const),
        systemId,
        isFolder: true,
      });
      await handle.db.transaction((t) =>
        upsertFolders(t, box, [folder('A', 'inbox'), folder('B', 'inbox'), folder('C', 'trash')]),
      );
      const roles = async () => {
        const out: Record<string, [string | null, string]> = {};
        for (const row of await handle.db
          .select()
          .from(labels)
          .where(eq(labels.mailboxId, box.id))) {
          out[row.providerId!] = [row.systemId, row.type];
        }
        return out;
      };
      expect(await roles()).toEqual({
        A: ['inbox', 'system'],
        B: [null, 'user'],
        C: ['trash', 'system'],
      });
      // An existing holder not described in a call keeps its role.
      await handle.db.transaction((t) => upsertFolders(t, box, [folder('D', 'trash')]));
      expect((await roles()).D).toEqual([null, 'user']);
      // Swap inbox and trash between A and C in one call.
      const swapped = await handle.db.transaction((t) =>
        upsertFolders(t, box, [folder('A', 'trash'), folder('C', 'inbox')]),
      );
      expect(swapped.systemChanged).toHaveLength(2);
      expect(await roles()).toMatchObject({ A: ['trash', 'system'], C: ['inbox', 'system'] });
      // The database refuses a second holder outright.
      await expect(
        handle.db
          .update(labels)
          .set({ systemId: 'inbox' })
          .where(and(eq(labels.mailboxId, box.id), eq(labels.providerId, 'B'))),
      ).rejects.toThrow();
    });

    it('recomputes threads when a folder becomes trash', async () => {
      const box = await addMailbox(handle, identity, { provider: 'microsoft' });
      const plain = {
        providerId: 'old',
        name: 'Old',
        parentProviderId: null,
        type: 'user' as const,
        systemId: null,
        isFolder: true,
      };
      await handle.db.transaction((t) => upsertFolders(t, box, [plain]));
      const batch = Array.from({ length: 5 }, () => message({ folders: ['old'] }));
      await handle.db.transaction((t) => upsertMessages(t, box, batch));
      const result = await handle.db.transaction((t) =>
        upsertFolders(t, box, [{ ...plain, type: 'system', systemId: 'trash' }]),
      );
      const labelId = result.labelIds.get('old')!;
      expect(result.systemChanged).toEqual([labelId]);
      const cursor = await latestCursor(handle, box.organizationId);
      let next: Id<'thr'> | null = null;
      let rounds = 0;
      do {
        ({ next } = await handle.db.transaction((t) =>
          recomputeLabelThreads(t, box, labelId, next, { limit: 2 }),
        ));
        rounds += 1;
      } while (next);
      expect(rounds).toBe(3);
      const rows = await handle.db.select().from(threads).where(eq(threads.mailboxId, box.id));
      expect(rows.every((row) => !row.inAll)).toBe(true);
      const views = await handle.db
        .select()
        .from(threadLabels)
        .where(eq(threadLabels.labelId, labelId));
      expect(views.every((row) => row.systemId === 'trash')).toBe(true);
      const { changes } = await changesSince(handle, box.organizationId, cursor, [
        { type: 'mailbox', id: box.id },
      ]);
      expect(changes.filter((change) => change.entity === 'thread')).toHaveLength(5);
    });

    it('bumps the thread when a message changes but the summary does not', async () => {
      const t = `same-${newId('thr')}`;
      const first = message({ providerThreadId: t, starred: true });
      const second = message({ providerThreadId: t });
      await upsert([first, second]);
      const before = (await threadOf(t))!;
      const cursor = await latestCursor(handle, mailbox.organizationId);
      await handle.db.transaction((t2) =>
        applyFlagUpdates(t2, mailbox, [
          { providerMessageId: second.providerMessageId, starred: true },
        ]),
      );
      const after = (await threadOf(t))!;
      expect(after.starred).toBe(true);
      expect(after.revision).toBe(before.revision + 1);
      const { changes } = await since(cursor);
      expect(
        changes.filter((change) => change.entity === 'thread').map((change) => change.revision),
      ).toEqual([after.revision]);
    });

    it('refuses batches above the transaction budget', async () => {
      const big = Array.from({ length: MAX_BATCH_SIZE + 1 }, () => message());
      await expect(upsert(big)).rejects.toThrow(RangeError);
      await expect(
        handle.db.transaction((t) =>
          deleteMessages(
            t,
            mailbox,
            big.map((m) => m.providerMessageId),
          ),
        ),
      ).rejects.toThrow(RangeError);
    });

    it('rejects ids with the wrong TypeID prefix', async () => {
      await expect(
        handle.db.insert(threads).values({
          id: newId('msg') as unknown as Id<'thr'>,
          organizationId: mailbox.organizationId,
          mailboxId: mailbox.id,
          providerThreadId: 'bad',
          lastMessageAt: new Date(),
        }),
      ).rejects.toThrow();
    });
  });
}
