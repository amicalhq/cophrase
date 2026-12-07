// SPDX-License-Identifier: AGPL-3.0-only

// Mirroring app labels to Gmail (`AI/<name>`) end to end on the Gmail fake and the real job
// runner, on PGlite and Postgres: the toggle creates the `AI` parent and the mirror label,
// applying and removing the app label writes the mirror label back through the outbox, undo
// reverts both, sync round trips keep both memberships without new writes, rename, toggle off,
// clashes, folder providers and other users' mailboxes.
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createJobRunner } from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LABEL_MIRROR_JOB,
  createLabelMirrorJob,
  loadMirrorSummaries,
} from '../src/mirrors/index.ts';
import { createMailbox } from '../src/repository.ts';
import {
  labelMirrors,
  labels,
  mailboxes,
  messageLabels,
  messages,
  writebackOps,
} from '../src/schema.ts';
import { ensureMailboxJob } from '../src/sync/schedule.ts';
import { DRIVERS, addMailbox, colleagueIdentity, createMailDatabase } from './helpers.ts';
import { recent, syncHarness, type SyncHarness } from './sync-helpers.ts';

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`label mirrors on the Gmail fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let harness: SyncHarness;
    let mailboxId: Id<'mbx'>;
    /**
     * When armed, the next `labels.list` is answered now (what Gmail has at this moment) but
     * delivered only once its gate opens: a stale listing arriving late.
     */
    let hold: { captured: () => void; gate: Promise<void> } | null = null;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GmailFake();
      hold = null;
      const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const armed = hold;
        const isList =
          (init?.method ?? 'GET') === 'GET' && new URL(url).pathname.endsWith('/labels');
        if (!armed || !isList) return fake.fetch(input, init);
        hold = null;
        const response = await fake.fetch(input, init);
        const body = await response.text();
        armed.captured();
        await armed.gate;
        return new Response(body, { status: response.status, headers: response.headers });
      };
      harness = await syncHarness(handle, {
        adapters: { fetch, gmail: { sleep: () => Promise.resolve() } },
        writebackDelayMs: 0,
      });
      mailboxId = await harness.addMailbox('gmail');
      harness.credentials.setOAuth(mailboxId, FAKE_ACCESS_TOKEN);
      const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailboxId));
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...row!.capabilities, write: true } })
        .where(eq(mailboxes.id, mailboxId));
    });
    afterEach(async () => {
      await harness.close();
      await handle.close();
    });

    const runJobs = async () => {
      const runner = createJobRunner({ db: handle.db, jobs: harness.sync.jobs, leaseMs: 30_000 });
      await runner.drain();
    };

    const command = async (type: string, payload: unknown, id: Id<'cmd'> = newId('cmd')) => {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id, type, payload },
      });
      const body = response.json<{ status: string; result: unknown }>();
      expect(body.status).toBe('applied');
      return { id, result: body.result };
    };

    const insert = (subject: string, index: number) =>
      fake.insertMessage(
        {
          from: { name: 'Shop', email: 'shop@example.test' },
          to: [{ email: 'user@cophrase.test' }],
          subject,
          date: recent(index),
          text: subject,
        },
        { labelIds: ['INBOX'] },
      );

    const local = async (providerId: string) => {
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(and(eq(messages.mailboxId, mailboxId), eq(messages.providerMessageId, providerId)));
      return row!;
    };

    const createAppLabel = async (name: string) => {
      const id = newId('lbl');
      await command('mail.label.create', { id, name });
      return id;
    };

    const setLabels = (threadId: Id<'thr'>, add: Id<'lbl'>[], remove: Id<'lbl'>[] = []) =>
      command('mail.thread.set_labels', { threadIds: [threadId], add, remove });

    const mirrorRows = (labelId: Id<'lbl'>) =>
      handle.db.select().from(labelMirrors).where(eq(labelMirrors.labelId, labelId));

    const memberships = (messageId: Id<'msg'>) =>
      handle.db.select().from(messageLabels).where(eq(messageLabels.messageId, messageId));

    const gmailIds = (providerId: string) => fake.getMessage(providerId)!.labelIds;

    it('creates AI/<name>, backfills, writes adds and removes back, undo reverts both, sync keeps both', async () => {
      const before = insert('Receipt one', 1);
      const later = insert('Receipt two', 2);
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      const one = await local(before);
      const two = await local(later);
      await setLabels(one.threadId!, [label]);

      // Folder-provider and another user's mailboxes get no mirror.
      const outlook = await addMailbox(handle, harness.identity, { provider: 'microsoft' });
      const bob = await colleagueIdentity(handle, harness.identity.organizationId);
      const bobMailbox = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: bob.organizationId,
          ownerUserId: bob.userId,
          provider: 'gmail',
          address: 'bob@cophrase.test',
          capabilities: {
            multiLabel: true,
            categories: false,
            folders: false,
            serverSearch: true,
            write: true,
          },
          authMethod: 'oauth',
          status: 'ready',
        }),
      );

      const enabled = await command('mail.label.update', { id: label, syncToProvider: true });
      expect(enabled.result).toMatchObject({
        syncToProvider: true,
        mirrors: [{ mailboxId, status: 'pending', errorCode: null }],
      });
      const rows = await mirrorRows(label);
      expect(rows.map((row) => row.mailboxId)).toEqual([mailboxId]);
      expect(rows.map((row) => row.mailboxId)).not.toContain(outlook.id);
      expect(rows.map((row) => row.mailboxId)).not.toContain(bobMailbox);

      await runJobs();
      const parentId = fake.labelIdByName('AI');
      const mirrorId = fake.labelIdByName('AI/Receipts');
      expect(parentId).not.toBeNull();
      expect(mirrorId).not.toBeNull();
      expect(fake.labelRequests.map((request) => [request.method, request.name])).toEqual([
        ['POST', 'AI'],
        ['POST', 'AI/Receipts'],
      ]);
      const [mirror] = await mirrorRows(label);
      expect(mirror).toMatchObject({ status: 'active', errorCode: null });
      const [providerLabel] = await handle.db
        .select()
        .from(labels)
        .where(eq(labels.id, mirror!.providerLabelId!));
      expect(providerLabel).toMatchObject({
        source: 'provider',
        type: 'user',
        systemId: null,
        providerId: mirrorId,
        name: 'Receipts',
        mailboxId,
      });
      // Backfill: the message labelled before the toggle got the mirror label.
      expect(gmailIds(before)).toContain(mirrorId);
      expect(gmailIds(later)).not.toContain(mirrorId);

      // Apply: the app label (local) and the mirror label (write-back) together.
      const applied = await setLabels(two.threadId!, [label]);
      await runJobs();
      expect(gmailIds(later)).toContain(mirrorId);
      expect(await handle.db.select().from(writebackOps)).toEqual([]);

      // Sync round trip: our own writes echo back; nothing duplicates, flips or queues again.
      fake.expireHistory();
      await harness.runUntilIdle(mailboxId);
      await harness.runUntilIdle(mailboxId);
      await runJobs();
      const mirrorLabels = await handle.db
        .select()
        .from(labels)
        .where(and(eq(labels.mailboxId, mailboxId), eq(labels.providerId, mirrorId!)));
      expect(mirrorLabels).toHaveLength(1);
      for (const message of [one, two]) {
        const rows = await memberships(message.id);
        expect(rows.find((row) => row.labelId === label)).toMatchObject({
          providerState: 'synced',
        });
        expect(rows.find((row) => row.labelId === mirror!.providerLabelId)).toMatchObject({
          providerState: 'synced',
        });
      }
      expect(await handle.db.select().from(writebackOps)).toEqual([]);
      expect(fake.labelRequests).toHaveLength(2);
      expect(gmailIds(before)).toContain(mirrorId);

      // Undo of the apply: both go.
      await command('mail.command.undo', { commandIds: [applied.id] });
      await runJobs();
      expect(gmailIds(later)).not.toContain(mirrorId);
      expect((await memberships(two.id)).map((row) => row.labelId)).not.toContain(label);

      // Remove, then undo the remove: both come back.
      const removed = await setLabels(one.threadId!, [], [label]);
      await runJobs();
      expect(gmailIds(before)).not.toContain(mirrorId);
      await command('mail.command.undo', { commandIds: [removed.id] });
      await runJobs();
      expect(gmailIds(before)).toContain(mirrorId);
      expect((await memberships(one.id)).map((row) => row.labelId)).toContain(label);

      // The label entity shows the mirror.
      const summaries = await loadMirrorSummaries(handle.db, [label]);
      expect(summaries.get(label)).toEqual([{ mailboxId, status: 'active', errorCode: null }]);
      // No system label or category was ever created or renamed.
      expect(fake.labelRequests.every((request) => request.name.startsWith('AI'))).toBe(true);
    });

    it('a sync between the apply and its write-back keeps the pending mirror add', async () => {
      const providerId = insert('Bill', 1);
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      const mirrorId = fake.labelIdByName('AI/Receipts')!;
      const [mirror] = await mirrorRows(label);
      const row = await local(providerId);
      await setLabels(row.threadId!, [label]);
      // Sync runs first: Gmail does not have the label yet; the pending add stays.
      fake.expireHistory();
      await harness.runUntilIdle(mailboxId);
      const pending = (await memberships(row.id)).find(
        (entry) => entry.labelId === mirror!.providerLabelId,
      );
      expect(pending?.providerState).toBe('pending_add');
      await runJobs();
      await harness.runUntilIdle(mailboxId);
      expect(gmailIds(providerId)).toContain(mirrorId);
      const settled = await memberships(row.id);
      expect(
        settled.find((entry) => entry.labelId === mirror!.providerLabelId)?.providerState,
      ).toBe('synced');
      expect(settled.find((entry) => entry.labelId === label)?.providerState).toBe('synced');
      expect(await handle.db.select().from(writebackOps)).toEqual([]);
    });

    it('a stale folder listing applied after the mirror label was created keeps it', async () => {
      const providerId = insert('Bill', 1);
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      await setLabels((await local(providerId)).threadId!, [label]);

      // A label change makes the next sync re-list folders; hold that listing.
      const other = fake.createLabel('Other');
      fake.modifyMessage(providerId, { add: [other] });
      let captured!: () => void;
      const listed = new Promise<void>((resolve) => (captured = resolve));
      let release!: () => void;
      hold = { captured, gate: new Promise<void>((resolve) => (release = resolve)) };
      const syncing = harness.runUntilIdle(mailboxId);
      await listed;

      // Meanwhile the mirror job creates and stores AI/Receipts.
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      const mirrorId = fake.labelIdByName('AI/Receipts')!;
      const [mirror] = await mirrorRows(label);
      expect(mirror).toMatchObject({ status: 'active', providerRef: mirrorId });

      // The listing taken before the create arrives: the newer label rows survive it.
      release();
      await syncing;
      const [still] = await handle.db
        .select()
        .from(labels)
        .where(eq(labels.id, mirror!.providerLabelId!));
      expect(still?.providerId).toBe(mirrorId);
      expect((await mirrorRows(label))[0]!.providerLabelId).toBe(mirror!.providerLabelId);
      await runJobs();
      await harness.runUntilIdle(mailboxId);
      expect(gmailIds(providerId)).toContain(mirrorId);
      expect((await mirrorRows(label))[0]).toMatchObject({ status: 'active', errorCode: null });
    });

    it('adopts its own label by provider id when the local row is gone (never name_taken)', async () => {
      const providerId = insert('Bill', 1);
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      await setLabels((await local(providerId)).threadId!, [label]);
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      const mirrorId = fake.labelIdByName('AI/Receipts')!;
      const [mirror] = await mirrorRows(label);
      // As after a rebuild or a lost row: the local provider label goes, the record stays.
      await handle.db.delete(labels).where(eq(labels.id, mirror!.providerLabelId!));
      expect((await mirrorRows(label))[0]!.providerLabelId).toBeNull();
      await ensureMailboxJob(handle.db, LABEL_MIRROR_JOB, {
        id: mailboxId,
        organizationId: harness.identity.organizationId,
      });
      await runJobs();
      const [after] = await mirrorRows(label);
      expect(after).toMatchObject({ status: 'active', errorCode: null, providerRef: mirrorId });
      expect(after!.providerLabelId).not.toBeNull();
      expect(fake.labelRequests.filter((request) => request.method === 'POST')).toHaveLength(2);
      expect(gmailIds(providerId)).toContain(mirrorId);
    });

    for (const landed of [false, true]) {
      it(`restarts after create_started (create ${landed ? 'landed, answer lost' : 'never sent'})`, async () => {
        await harness.runUntilIdle(mailboxId);
        const label = await createAppLabel('Receipts');
        fake.createLabel('AI');
        const ours = landed ? fake.createLabel('AI/Receipts') : null;
        // The state a crash leaves: the toggle on, the marker written, nothing recorded.
        await handle.db.update(labels).set({ syncToProvider: true }).where(eq(labels.id, label));
        await handle.db.insert(labelMirrors).values({
          labelId: label,
          mailboxId,
          organizationId: harness.identity.organizationId,
          status: 'pending',
          errorCode: 'create_started',
        });
        await ensureMailboxJob(handle.db, LABEL_MIRROR_JOB, {
          id: mailboxId,
          organizationId: harness.identity.organizationId,
        });
        await runJobs();
        const mirrorId = fake.labelIdByName('AI/Receipts');
        expect(mirrorId).toBe(ours ?? mirrorId);
        expect((await mirrorRows(label))[0]).toMatchObject({
          status: 'active',
          errorCode: null,
          providerRef: mirrorId,
        });
        expect(fake.labelRequests.filter((request) => request.method === 'POST')).toHaveLength(
          landed ? 0 : 1,
        );
      });
    }

    it('catches up after the mailbox took no writes: adds and removes once it is back', async () => {
      const first = insert('A', 1);
      const second = insert('B', 2);
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      const one = await local(first);
      const two = await local(second);
      await setLabels(one.threadId!, [label]);
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      const mirrorId = fake.labelIdByName('AI/Receipts')!;
      expect(gmailIds(first)).toContain(mirrorId);

      await handle.db
        .update(mailboxes)
        .set({ status: 'reconnect_required' })
        .where(eq(mailboxes.id, mailboxId));
      const applied = await setLabels(two.threadId!, [label]);
      await setLabels(one.threadId!, [], [label]);
      expect(await handle.db.select().from(writebackOps)).toEqual([]);
      expect((await mirrorRows(label))[0]!.status).toBe('pending');
      // Undo on that mailbox: the app label part, without a write-access skip for the mirror.
      const undone = await command('mail.command.undo', { commandIds: [applied.id] });
      expect(undone.result).toMatchObject({ skipped: [] });
      await setLabels(two.threadId!, [label]);

      const job = createLabelMirrorJob({ engine: harness.sync.engine, now: Date.now });
      expect(await job.orphaned(handle.db, new Date())).toEqual([]);
      await handle.db.update(mailboxes).set({ status: 'ready' }).where(eq(mailboxes.id, mailboxId));
      const orphans = await job.orphaned(handle.db, new Date());
      expect(orphans.map((orphan) => orphan.key.value)).toEqual([mailboxId]);
      await ensureMailboxJob(handle.db, LABEL_MIRROR_JOB, {
        id: mailboxId,
        organizationId: harness.identity.organizationId,
      });
      await runJobs();
      expect(gmailIds(second)).toContain(mirrorId);
      expect(gmailIds(first)).not.toContain(mirrorId);
      expect((await mirrorRows(label))[0]).toMatchObject({ status: 'active' });
      expect(await job.orphaned(handle.db, new Date())).toEqual([]);
    });

    it('gives a Gmail mailbox linked after the toggle its own pending mirror', async () => {
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      await command('mail.label.update', { id: label, syncToProvider: true });
      const second = await addMailbox(handle, harness.identity, { provider: 'gmail' });
      await addMailbox(handle, harness.identity, { provider: 'imap' });
      const bob = await colleagueIdentity(handle, harness.identity.organizationId);
      await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: bob.organizationId,
          ownerUserId: bob.userId,
          provider: 'gmail',
          address: 'bob2@cophrase.test',
          capabilities: {
            multiLabel: true,
            categories: false,
            folders: false,
            serverSearch: true,
            write: true,
          },
          authMethod: 'oauth',
          status: 'ready',
        }),
      );
      const rows = await mirrorRows(label);
      expect(rows.map((row) => row.mailboxId).sort()).toEqual([mailboxId, second.id].sort());
      expect(rows.find((row) => row.mailboxId === second.id)?.status).toBe('pending');
    });

    it('renames the mirror label with the app label, keeping its id', async () => {
      const providerId = insert('Bill', 1);
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      await setLabels((await local(providerId)).threadId!, [label]);
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      const mirrorId = fake.labelIdByName('AI/Receipts')!;

      await command('mail.label.update', { id: label, name: 'Bills' });
      expect((await mirrorRows(label))[0]!.status).toBe('pending');
      await runJobs();
      expect(fake.labelName(mirrorId)).toBe('AI/Bills');
      expect(fake.labelIdByName('AI/Receipts')).toBeNull();
      expect((await mirrorRows(label))[0]).toMatchObject({ status: 'active', errorCode: null });
      expect(gmailIds(providerId)).toContain(mirrorId);
      expect(fake.labelRequests.filter((request) => request.method === 'POST')).toHaveLength(2);
    });

    it('turning it off removes the mirror label and keeps the app label; on again adopts it', async () => {
      const first = insert('A', 1);
      const second = insert('B', 2);
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      const one = await local(first);
      const two = await local(second);
      await setLabels(one.threadId!, [label]);
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      const mirrorId = fake.labelIdByName('AI/Receipts')!;
      const applied = await setLabels(two.threadId!, [label]);
      await runJobs();
      expect(gmailIds(second)).toContain(mirrorId);

      const off = await command('mail.label.update', { id: label, syncToProvider: false });
      expect(off.result).toMatchObject({ syncToProvider: false, mirrors: [] });
      await runJobs();
      expect(gmailIds(first)).not.toContain(mirrorId);
      expect(gmailIds(second)).not.toContain(mirrorId);
      // The app label and its memberships stay; the provider label stays in Gmail.
      expect((await memberships(one.id)).map((row) => row.labelId)).toContain(label);
      expect(fake.labelName(mirrorId)).toBe('AI/Receipts');

      // With the toggle off, applying and undoing write nothing to Gmail.
      await command('mail.command.undo', { commandIds: [applied.id] });
      await setLabels(two.threadId!, [label]);
      await runJobs();
      expect(gmailIds(second)).not.toContain(mirrorId);
      expect(await handle.db.select().from(writebackOps)).toEqual([]);

      // On again: the label the mirror created is adopted (no create), memberships backfilled.
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      expect(fake.labelRequests.filter((request) => request.method === 'POST')).toHaveLength(2);
      expect((await mirrorRows(label))[0]).toMatchObject({ status: 'active' });
      expect(gmailIds(first)).toContain(mirrorId);
      expect(gmailIds(second)).toContain(mirrorId);
    });

    it("fails name_taken on the user's own AI/<name> label (any case) and never touches it", async () => {
      const providerId = insert('A', 1);
      fake.createLabel('AI');
      const theirs = fake.createLabel('ai/receipts');
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      await setLabels((await local(providerId)).threadId!, [label]);
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      expect((await mirrorRows(label))[0]).toMatchObject({
        status: 'error',
        errorCode: 'name_taken',
        providerLabelId: null,
      });
      expect(gmailIds(providerId)).not.toContain(theirs);
      expect(fake.labelName(theirs)).toBe('ai/receipts');
      // The existing `AI` parent was adopted, nothing created.
      expect(fake.labelRequests).toEqual([]);
      expect(await handle.db.select().from(writebackOps)).toEqual([]);

      // A rename tries again under the new name.
      const renamed = await command('mail.label.update', { id: label, name: 'Bills' });
      expect(renamed.result).toMatchObject({ mirrors: [{ status: 'pending', errorCode: null }] });
      await runJobs();
      expect((await mirrorRows(label))[0]).toMatchObject({ status: 'active' });
      expect(gmailIds(providerId)).toContain(fake.labelIdByName('AI/Bills'));
    });

    it('adopts its own label when the create answer was lost', async () => {
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      fake.injectFault({
        status: 0,
        after: true,
        match: (request) => request.method === 'POST' && request.path === 'labels',
        times: 2,
      });
      await command('mail.label.update', { id: label, syncToProvider: true });
      await runJobs();
      expect((await mirrorRows(label))[0]).toMatchObject({ status: 'active', errorCode: null });
      expect(fake.labelRequests.map((request) => request.name)).toEqual(['AI', 'AI/Receipts']);
    });

    it("refuses a mirror on another user's mailbox: no provider call, no write", async () => {
      await harness.runUntilIdle(mailboxId);
      const label = await createAppLabel('Receipts');
      const bob = await colleagueIdentity(handle, harness.identity.organizationId);
      // A row put there by any other path (the toggle never creates one).
      await handle.db
        .update(mailboxes)
        .set({ ownerUserId: bob.userId })
        .where(eq(mailboxes.id, mailboxId));
      await handle.db.update(labels).set({ syncToProvider: true }).where(eq(labels.id, label));
      await handle.db.insert(labelMirrors).values({
        labelId: label,
        mailboxId,
        organizationId: harness.identity.organizationId,
        status: 'pending',
      });
      await ensureMailboxJob(handle.db, LABEL_MIRROR_JOB, {
        id: mailboxId,
        organizationId: harness.identity.organizationId,
      });
      await runJobs();
      expect((await mirrorRows(label))[0]).toMatchObject({
        status: 'error',
        errorCode: 'forbidden',
      });
      expect(fake.labelRequests).toEqual([]);
      expect(await handle.db.select().from(writebackOps)).toEqual([]);
    });

    it('offers no mirror on folder providers', async () => {
      const label = await createAppLabel('Receipts');
      await handle.db.delete(mailboxes).where(eq(mailboxes.id, mailboxId));
      await addMailbox(handle, harness.identity, { provider: 'microsoft' });
      await addMailbox(handle, harness.identity, { provider: 'imap' });
      const enabled = await command('mail.label.update', { id: label, syncToProvider: true });
      expect(enabled.result).toMatchObject({ syncToProvider: true, mirrors: [] });
      expect(await mirrorRows(label)).toEqual([]);
    });
  });
}
