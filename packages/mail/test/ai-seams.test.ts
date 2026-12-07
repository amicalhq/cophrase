// SPDX-License-Identifier: AGPL-3.0-only

// The AI platform seams in mail, on PGlite and Postgres: the internal `set_app_labels` command
// (never over HTTP; local memberships with provenance, assignments, thread recompute, views,
// undo), the app-label branch of `mail.thread.set_labels` on label and folder providers,
// provider sync leaving app labels alone (and never kept alive by them), private labels staying
// private, re-linking after a rebuild, label provenance in thread detail, and AI provenance on
// drafts and reminders.
import type { ThreadDetail, ThreadListResponse, SnapshotResponse } from '@cophrase/contracts';
import { changes, commands, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createServer, type RequestContext, localServerIdentity } from '@cophrase/server';
import { loadServerConfig } from '@cophrase/config';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { relinkAllAppLabels } from '../src/labels/relink.ts';
import { createMailModule } from '../src/module.ts';
import {
  createMailbox,
  deleteMessages,
  deleteUnplacedMessages,
  upsertMessages,
} from '../src/repository.ts';
import {
  appLabelAssignments,
  drafts,
  labels,
  messageLabels,
  messages,
  threadStates,
  threads,
} from '../src/schema.ts';
import { afterMessagesStored } from '../src/senders/ingest.ts';
import { ChangeBuffer } from '../src/change-buffer.ts';
import { TriageRun } from '../src/triage/run.ts';
import { recomputeThreads } from '../src/threads.ts';
import { DRIVERS, colleagueIdentity, createMailDatabase, message } from './helpers.ts';
import { harness, opsOf, type Harness } from './writeback-helpers.ts';

const SET_APP_LABELS = 'mail.message.set_app_labels';

async function appLabel(
  handle: DatabaseHandle,
  identity: LocalIdentity,
  owner: 'user' | 'organization' = 'user',
): Promise<Id<'lbl'>> {
  const id = newId('lbl');
  await handle.db.insert(labels).values({
    id,
    organizationId: identity.organizationId,
    ownerType: owner,
    ownerId: owner === 'user' ? identity.userId : identity.organizationId,
    source: 'app',
    type: 'user',
    name: `App ${id.slice(-4)}`,
  });
  return id;
}

function contextOf(identity: LocalIdentity): RequestContext {
  return {
    deployment: 'embedded',
    userId: identity.userId,
    organizationId: identity.organizationId,
    actor: `user:${identity.userId}`,
    authMethod: 'local',
    role: 'owner',
  };
}

async function membership(handle: DatabaseHandle, messageId: Id<'msg'>, labelId: Id<'lbl'>) {
  const [row] = await handle.db
    .select()
    .from(messageLabels)
    .where(and(eq(messageLabels.messageId, messageId), eq(messageLabels.labelId, labelId)));
  return row;
}

async function threadLabelIds(handle: DatabaseHandle, threadId: Id<'thr'>) {
  const [row] = await handle.db.select().from(threads).where(eq(threads.id, threadId));
  return row!.labelIds;
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`app labels and AI seams on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
    });
    afterEach(async () => {
      await h?.close();
      await handle?.close();
    });

    /** A fresh derived id for one of the run's steps (the runner takes only derived ids). */
    const derivedId = (runId: Id<'run'>) =>
      h.app.cophrase.deriveCommandId(h.identity.organizationId, 'run', runId, newId('cmd'));
    const runInternal = async (payload: unknown, runId: Id<'run'>, id?: Id<'cmd'>) =>
      h.app.cophrase.runCommand(
        { id: id ?? (await derivedId(runId)), type: SET_APP_LABELS, payload },
        contextOf(h.identity),
        { origin: `run:${runId}`, changeActor: `system:${runId}` },
      );

    it('refuses set_app_labels over HTTP and stores nothing', async () => {
      h = await harness(handle, 'labels');
      const seeded = await h.seed();
      const label = await appLabel(handle, h.identity);
      const id = newId('cmd');
      const response = await h.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id,
          type: SET_APP_LABELS,
          payload: {
            messages: [
              { messageId: seeded.messageId, add: [{ labelId: label, assignedBy: 'rule' }] },
            ],
          },
        },
      });
      expect(response.statusCode).toBe(400);
      expect(await membership(handle, seeded.messageId, label)).toBeUndefined();
      expect(await handle.db.select().from(commands).where(eq(commands.id, id))).toEqual([]);
    });

    it('sets AI and rule labels locally with provenance, recomputes, lists in the view, and undoes', async () => {
      h = await harness(handle, 'labels');
      const seeded = await h.seed();
      const ai = await appLabel(handle, h.identity);
      const filter = await appLabel(handle, h.identity, 'organization');
      const runId = newId('run');
      const outcome = await runInternal(
        {
          runId,
          messages: [
            {
              messageId: seeded.messageId,
              add: [
                { labelId: ai, assignedBy: 'ai', confidence: 0.86 },
                { labelId: filter, assignedBy: 'rule' },
              ],
            },
          ],
        },
        runId,
      );
      expect(outcome.response).toMatchObject({ status: 'applied', result: { affected: 2 } });
      const commandId = outcome.response.id;
      expect(await membership(handle, seeded.messageId, ai)).toMatchObject({
        assignedBy: 'ai',
        runId,
        providerState: 'synced',
        appliedByCommandId: commandId,
      });
      expect((await membership(handle, seeded.messageId, ai))!.confidence).toBeCloseTo(0.86);
      expect(await membership(handle, seeded.messageId, filter)).toMatchObject({
        assignedBy: 'rule',
        runId: null,
        confidence: null,
      });
      const assignments = await handle.db
        .select()
        .from(appLabelAssignments)
        .where(eq(appLabelAssignments.providerMessageId, seeded.providerMessageId));
      expect(assignments.map((row) => [row.labelId, row.assignedBy]).sort()).toEqual(
        [
          [ai, 'ai'],
          [filter, 'rule'],
        ].sort(),
      );
      // Local only: nothing queued for the provider.
      expect(await opsOf(h)).toEqual([]);
      // The thread carries the labels (feed upsert by the run's actor) and the view lists it.
      expect(await threadLabelIds(handle, seeded.threadId)).toEqual(
        expect.arrayContaining([ai, filter]),
      );
      const actors = await handle.db.select().from(changes).where(eq(changes.commandId, commandId));
      expect(actors.length).toBeGreaterThan(0);
      expect(new Set(actors.map((row) => row.actor))).toEqual(new Set([`system:${runId}`]));
      const view = await h.app.inject({ method: 'GET', url: `/v1/mail/threads?view=label:${ai}` });
      expect(view.json<ThreadListResponse>().threads.map((thread) => thread.id)).toEqual([
        seeded.threadId,
      ]);
      const detail = await h.app.inject({
        method: 'GET',
        url: `/v1/mail/threads/${seeded.threadId}`,
      });
      const provenance = detail.json<ThreadDetail>().messages[0]!.labelProvenance;
      expect(provenance).toEqual(
        expect.arrayContaining([
          { labelId: ai, assignedBy: 'ai', runId, confidence: expect.closeTo(0.86, 5) as unknown },
          { labelId: filter, assignedBy: 'rule', runId: null, confidence: null },
        ]),
      );
      // A retry with the same id replays (deterministic step ids).
      const replay = await runInternal(
        {
          runId,
          messages: [
            {
              messageId: seeded.messageId,
              add: [
                { labelId: ai, assignedBy: 'ai', confidence: 0.86 },
                { labelId: filter, assignedBy: 'rule' },
              ],
            },
          ],
        },
        runId,
        commandId,
      );
      expect(replay.replayed).toBe(true);

      // Undo like any command: memberships and assignments go.
      await h.command('mail.command.undo', { commandIds: [commandId] });
      expect(await membership(handle, seeded.messageId, ai)).toBeUndefined();
      expect(await membership(handle, seeded.messageId, filter)).toBeUndefined();
      expect(
        await handle.db
          .select()
          .from(appLabelAssignments)
          .where(eq(appLabelAssignments.providerMessageId, seeded.providerMessageId)),
      ).toEqual([]);
      expect(await threadLabelIds(handle, seeded.threadId)).not.toContain(ai);
    });

    it('refuses provider labels and AI provenance naming another run', async () => {
      h = await harness(handle, 'labels');
      const seeded = await h.seed();
      const ai = await appLabel(handle, h.identity);
      const runId = newId('run');
      const otherRun = await runInternal(
        {
          runId: newId('run'),
          messages: [
            {
              messageId: seeded.messageId,
              add: [{ labelId: ai, assignedBy: 'ai', confidence: 0.9 }],
            },
          ],
        },
        runId,
      );
      expect(otherRun.response).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
      const inbox = await h.labelId('INBOX');
      const provider = await runInternal(
        { messages: [{ messageId: seeded.messageId, add: [], remove: [inbox] }] },
        runId,
      );
      expect(provider.response).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
      expect(await membership(handle, seeded.messageId, inbox)).toBeDefined();
    });

    it('keeps app labels through provider re-syncs and never keeps a deleted message alive', async () => {
      h = await harness(handle, 'labels');
      const seeded = await h.seed();
      const ai = await appLabel(handle, h.identity);
      const runId = newId('run');
      await runInternal(
        {
          runId,
          messages: [
            {
              messageId: seeded.messageId,
              add: [{ labelId: ai, assignedBy: 'ai', confidence: 0.9 }],
            },
          ],
        },
        runId,
      );
      // Gmail placements are the complete set: the re-sync lists only provider labels.
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.id, seeded.messageId));
      await h.providerUpsert(
        [
          message({
            providerMessageId: seeded.providerMessageId,
            providerThreadId: row!.providerThreadId,
            folders: ['INBOX'],
          }),
        ],
        { incremental: true },
      );
      expect(await membership(handle, seeded.messageId, ai)).toBeDefined();
      expect(await threadLabelIds(handle, seeded.threadId)).toContain(ai);
      // A provider delete removes it although the AI label is still on it.
      await handle.db.transaction((tx) =>
        deleteMessages(tx, h.mailbox, [seeded.providerMessageId]),
      );
      const [gone] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.id, seeded.messageId));
      expect(gone!.deletedAt).not.toBeNull();
    });

    it('a folder provider deletes an unplaced message despite its app label', async () => {
      h = await harness(handle, 'folders');
      const seeded = await h.seed();
      const ai = await appLabel(handle, h.identity);
      const runId = newId('run');
      await runInternal(
        {
          runId,
          messages: [
            {
              messageId: seeded.messageId,
              add: [{ labelId: ai, assignedBy: 'ai', confidence: 0.7 }],
            },
          ],
        },
        runId,
      );
      // A covered folder listing without the message: its folder membership goes, the app one stays.
      const inbox = await h.labelId('inbox');
      await handle.db.transaction((tx) =>
        upsertMessages(tx, h.mailbox, [], { coveredFolders: [inbox] }),
      );
      await handle.db
        .delete(messageLabels)
        .where(
          and(eq(messageLabels.messageId, seeded.messageId), eq(messageLabels.labelId, inbox)),
        );
      expect(await membership(handle, seeded.messageId, ai)).toBeDefined();
      const deleted = await handle.db.transaction((tx) =>
        deleteUnplacedMessages(tx, h.mailbox, [seeded.messageId]),
      );
      expect(deleted).toEqual([seeded.messageId]);
    });

    for (const model of ['labels', 'folders'] as const) {
      it(`set_labels sets app labels locally on ${model} providers, even without write access`, async () => {
        h = await harness(handle, model, { write: false });
        const seeded = await h.seed();
        const label = await appLabel(handle, h.identity);
        const applied = await h.command('mail.thread.set_labels', {
          threadIds: [seeded.threadId],
          add: [label],
          remove: [],
        });
        expect(applied.result).toEqual({ affected: 1, skipped: [] });
        expect(await membership(handle, seeded.messageId, label)).toMatchObject({
          assignedBy: 'user',
          providerState: 'synced',
        });
        expect(await opsOf(h)).toEqual([]);
        expect(await threadLabelIds(handle, seeded.threadId)).toContain(label);
        await h.command('mail.command.undo', { commandIds: [applied.id] });
        expect(await membership(handle, seeded.messageId, label)).toBeUndefined();
      });
    }

    it("keeps a user's private labels off everyone else's mail and out of their reads", async () => {
      h = await harness(handle, 'labels');
      const mine = await h.seed();
      const privateLabel = await appLabel(handle, h.identity);
      const bob = await colleagueIdentity(handle, h.identity.organizationId);
      const bobMailbox = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: bob.organizationId,
          ownerUserId: bob.userId,
          provider: 'gmail',
          address: `${newId('usr')}@cophrase.test`,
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
      const bobRef = { id: bobMailbox, organizationId: bob.organizationId };
      const stored = await handle.db.transaction((tx) => upsertMessages(tx, bobRef, [message({})]));
      const bobMessage = [...stored.messageIds.values()][0]!;
      const [bobRow] = await handle.db.select().from(messages).where(eq(messages.id, bobMessage));

      // The write side refuses: even a run that locked Bob's message cannot put Alice's private
      // label on it.
      const staged = await handle.db.transaction(async (tx) => {
        const run = new TriageRun(tx, {
          organizationId: h.identity.organizationId,
          userId: h.identity.userId,
          commandId: null,
          commandAt: new Date(),
          dueAt: new Date(),
          changes: new ChangeBuffer(h.identity.organizationId),
        });
        await run.lock({ messageIds: [bobMessage] });
        const result = await run.stage({
          type: 'label',
          messageId: bobMessage,
          labelId: privateLabel,
          present: true,
        });
        // Reported as refused (`forbidden`), not silently treated as already set.
        expect(run.refused).toEqual([
          { messageId: bobMessage, threadId: bobRow!.threadId, labelId: privateLabel },
        ]);
        return result;
      });
      expect(staged).toBe(false);
      expect(await membership(handle, bobMessage, privateLabel)).toBeUndefined();

      // Read side, should a membership get there by any other path: Bob never sees the label.
      await handle.db.insert(messageLabels).values({
        messageId: bobMessage,
        labelId: privateLabel,
        mailboxId: bobMailbox,
        assignedBy: 'user',
      });
      await handle.db.transaction(async (tx) => {
        const buffer = new ChangeBuffer(h.identity.organizationId);
        await recomputeThreads(tx, buffer, [bobRow!.threadId!]);
        await buffer.flush(tx);
      });
      expect(await threadLabelIds(handle, bobRow!.threadId!)).toContain(privateLabel);
      const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
      const bobApp = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [createMailModule()],
        deployment: 'embedded',
        serverIdentity: localServerIdentity('embedded', {}, bob),
      });
      try {
        const list = await bobApp.inject({ method: 'GET', url: '/v1/mail/threads?view=all' });
        const listed = list.json<ThreadListResponse>().threads;
        expect(listed.map((thread) => thread.id)).toEqual([bobRow!.threadId]);
        expect(listed[0]!.labelIds).not.toContain(privateLabel);
        const detail = await bobApp.inject({
          method: 'GET',
          url: `/v1/mail/threads/${bobRow!.threadId}`,
        });
        const body = detail.json<ThreadDetail>();
        expect(body.thread.labelIds).not.toContain(privateLabel);
        expect(body.messages[0]!.labelIds).not.toContain(privateLabel);
        expect(body.messages[0]!.labelProvenance).toBeUndefined();
        const snapshot = await bobApp.inject({
          method: 'GET',
          url: `/v1/snapshot?entity=thread&scopeType=mailbox&scopeId=${bobMailbox}`,
        });
        const rows = snapshot.json<SnapshotResponse>().rows;
        expect(rows).toHaveLength(1);
        expect((rows[0]!.data as { labelIds: string[] }).labelIds).not.toContain(privateLabel);
        // Bob cannot list Alice's label as a view, nor set it.
        const view = await bobApp.inject({
          method: 'GET',
          url: `/v1/mail/threads?view=label:${privateLabel}`,
        });
        expect(view.statusCode).toBe(404);
      } finally {
        await bobApp.close();
      }
      // Alice's own view over her label lists her thread once labelled.
      await h.command('mail.thread.set_labels', {
        threadIds: [mine.threadId],
        add: [privateLabel],
        remove: [],
      });
      const view = await h.app.inject({
        method: 'GET',
        url: `/v1/mail/threads?view=label:${privateLabel}`,
      });
      expect(view.json<ThreadListResponse>().threads.map((thread) => thread.id)).toEqual([
        mine.threadId,
      ]);
    });

    it('re-links app labels to re-synced messages by provider identity, with no model call', async () => {
      h = await harness(handle, 'labels');
      const seeded = await h.seed();
      const ai = await appLabel(handle, h.identity);
      const runId = newId('run');
      await runInternal(
        {
          runId,
          messages: [
            {
              messageId: seeded.messageId,
              add: [{ labelId: ai, assignedBy: 'ai', confidence: 0.75 }],
            },
          ],
        },
        runId,
      );
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.id, seeded.messageId));

      // A rebuild: mail is gone (re-syncs with new ids); assignments came back from the backup.
      await handle.db.delete(threadStates);
      await handle.db.delete(messages).where(eq(messages.mailboxId, h.mailbox.id));
      await handle.db.delete(threads).where(eq(threads.mailboxId, h.mailbox.id));
      expect(await relinkAllAppLabels(handle.db)).toBe(0);
      const again = message({
        providerMessageId: seeded.providerMessageId,
        providerThreadId: row!.providerThreadId,
        folders: ['INBOX'],
      });
      const relinked = await handle.db.transaction(async (tx) => {
        const result = await upsertMessages(tx, h.mailbox, [again]);
        await afterMessagesStored(tx, h.mailbox, {
          messages: [again],
          messageIds: result.messageIds,
          insertedIds: result.insertedIds,
          incremental: false,
        });
        return result.messageIds.get(seeded.providerMessageId)!;
      });
      expect(relinked).not.toBe(seeded.messageId);
      expect(await membership(handle, relinked, ai)).toMatchObject({ assignedBy: 'ai', runId });
      const [fresh] = await handle.db.select().from(messages).where(eq(messages.id, relinked));
      expect(await threadLabelIds(handle, fresh!.threadId!)).toContain(ai);

      // The post-restore pass links what is present; idempotent.
      await handle.db.delete(messageLabels).where(eq(messageLabels.labelId, ai));
      expect(await relinkAllAppLabels(handle.db)).toBe(1);
      expect(await relinkAllAppLabels(handle.db)).toBe(0);
      expect(await membership(handle, relinked, ai)).toBeDefined();
    });

    it('marks drafts and reminders from AI runs, never from HTTP', async () => {
      h = await harness(handle, 'labels');
      const seeded = await h.seed();
      const runId = newId('run');
      const ctx = contextOf(h.identity);
      const at = new Date(h.clock.now + 86_400_000).toISOString();
      await h.command('mail.thread.set_reminder', { threadId: seeded.threadId, at });
      const state = async () =>
        (
          await handle.db
            .select()
            .from(threadStates)
            .where(eq(threadStates.threadId, seeded.threadId))
        )[0];
      expect((await state())?.remindSetBy).toBe('user');
      const later = new Date(h.clock.now + 2 * 86_400_000).toISOString();
      const outcome = await h.app.cophrase.runCommand(
        {
          id: await derivedId(runId),
          type: 'mail.thread.set_reminder',
          payload: { threadId: seeded.threadId, at: later },
        },
        ctx,
        { origin: `run:${runId}`, changeActor: `system:${runId}` },
      );
      expect(outcome.response.status).toBe('applied');
      expect((await state())?.remindSetBy).toBe('ai');

      const userDraft = newId('drf');
      const draftCommand = await h.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: newId('cmd'),
          type: 'mail.draft.create',
          payload: { id: userDraft, kind: 'new', mailboxId: h.mailbox.id },
        },
      });
      expect(draftCommand.json()).toMatchObject({ status: 'applied' });
      const aiDraft = newId('drf');
      const aiOutcome = await h.app.cophrase.runCommand(
        {
          id: await derivedId(runId),
          type: 'mail.draft.create',
          payload: { id: aiDraft, kind: 'new', mailboxId: h.mailbox.id },
        },
        ctx,
        { origin: `run:${runId}`, changeActor: `system:${runId}` },
      );
      expect(aiOutcome.response.status).toBe('applied');
      const rows = await handle.db
        .select({ id: drafts.id, createdBy: drafts.createdBy, aiRunId: drafts.aiRunId })
        .from(drafts)
        .where(sql`${drafts.id} in (${userDraft}, ${aiDraft})`);
      expect(rows).toEqual(
        expect.arrayContaining([
          { id: userDraft, createdBy: 'user', aiRunId: null },
          { id: aiDraft, createdBy: 'ai', aiRunId: runId },
        ]),
      );
    });
  });
}
