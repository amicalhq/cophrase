// SPDX-License-Identifier: AGPL-3.0-only

// From across accounts: a reply's default From (the address the mail was sent to, in any of the
// user's mailboxes) and moving a draft to another mailbox (`mail.draft.save` with
// `patch.mailboxId`), against two scripted providers. The old provider copy is deleted only
// after the new mailbox holds the draft; a failed create or delete is retried; never two copies.
import { CommandResponse, type Draft, type DraftDetail } from '@cophrase/contracts';
import { jobs, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import { BlobService, FilesystemBlobStore } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { outgoingDraft } from '../src/drafts/outgoing.ts';
import { runDrafts } from '../src/drafts/job.ts';
import { draftsPayload } from '../src/drafts/rows.ts';
import { sanitizerFrom, type MailModuleOptions } from '../src/options.ts';
import { upsertMessages, type MailboxRef } from '../src/repository.ts';
import { draftAttachments, drafts, mailboxes, sendAsAliases } from '../src/schema.ts';
import { loadMailbox } from '../src/sync/engine.ts';
import { DRAFTS_JOB } from '../src/sync/schedule.ts';
import { DraftProvider } from './drafts-fake.ts';
import {
  DRIVERS,
  addMailbox,
  allChanges,
  createMailApp,
  createMailDatabase,
  message,
} from './helpers.ts';

const WORK = 'me@work.test';
const HOME = 'me@home.test';
const START = Date.UTC(2026, 10, 7, 12);

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`drafts across mailboxes on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let work: MailboxRef;
    let home: MailboxRef;
    let salesAlias: Id<'sas'>;
    let homeAlias: Id<'sas'>;
    let providers: Map<Id<'mbx'>, DraftProvider>;
    let options: MailModuleOptions;
    let root: string;
    let clock = START;
    const known = new Map<Id<'drf'>, number>();

    beforeEach(async () => {
      clock = START;
      known.clear();
      handle = await createMailDatabase(driver);
      root = await mkdtemp(join(tmpdir(), 'cophrase-drafts-move-'));
      options = {
        sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
        outgoing: createOutgoingSanitizer(),
        blobs: new BlobService({ store: new FilesystemBlobStore({ root }) }),
        fetchBody: vi.fn(() => Promise.resolve({ html: '<p>Original</p>', text: 'Original' })),
        now: () => new Date(clock),
      };
      ({ app, identity } = await createMailApp(handle, options));
      work = await addMailbox(handle, identity, { provider: 'gmail', address: WORK });
      home = await addMailbox(handle, identity, { provider: 'microsoft', address: HOME });
      await handle.db
        .update(mailboxes)
        .set({
          capabilities: sql`${mailboxes.capabilities} || '{"draftSync":"provider"}'::jsonb`,
        })
        .where(eq(mailboxes.organizationId, identity.organizationId));
      const inserted = await handle.db
        .insert(sendAsAliases)
        .values([
          {
            organizationId: identity.organizationId,
            mailboxId: work.id,
            address: WORK,
            isPrimary: true,
            isDefault: true,
          },
          {
            organizationId: identity.organizationId,
            mailboxId: work.id,
            address: 'sales@work.test',
            displayName: 'Sales',
          },
          {
            organizationId: identity.organizationId,
            mailboxId: home.id,
            address: HOME,
            isPrimary: true,
            isDefault: true,
          },
        ])
        .returning({ id: sendAsAliases.id, address: sendAsAliases.address });
      salesAlias = inserted.find((entry) => entry.address === 'sales@work.test')!.id;
      homeAlias = inserted.find((entry) => entry.address === HOME)!.id;
      providers = new Map([
        [work.id, new DraftProvider('gmail', () => clock)],
        [home.id, new DraftProvider('microsoft', () => clock)],
      ]);
    });
    afterEach(async () => {
      await app.close();
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });

    async function send(type: string, payload: unknown, expectedRevision?: number) {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: {
          id: newId('cmd'),
          type,
          payload,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        },
      });
      return CommandResponse.parse(response.json()) as {
        status: string;
        result?: unknown;
        error?: { code: string };
      };
    }

    async function command(type: string, payload: unknown, expectedRevision?: number) {
      const parsed = await send(type, payload, expectedRevision);
      expect(parsed.status, JSON.stringify(parsed.error)).toBe('applied');
      return parsed.result;
    }

    async function save(id: Id<'drf'>, patch: Record<string, unknown>) {
      const saved = (await command('mail.draft.save', { id, patch }, known.get(id))) as Draft;
      known.set(id, saved.revision);
      return saved;
    }

    async function create(payload: Record<string, unknown>) {
      const detail = (await command('mail.draft.create', {
        id: newId('drf'),
        ...payload,
      })) as DraftDetail;
      known.set(detail.draft.id, detail.draft.revision);
      return detail.draft;
    }

    async function row(id: Id<'drf'>) {
      const [found] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
      return found;
    }

    async function allRows() {
      return handle.db
        .select()
        .from(drafts)
        .where(eq(drafts.organizationId, identity.organizationId));
    }

    /** Runs the mailbox's drafts job once, as the runner would (its queued job consumed). */
    async function runJob(mailbox: MailboxRef) {
      await handle.db
        .delete(jobs)
        .where(and(eq(jobs.kind, DRAFTS_JOB), sql`${jobs.payload}->>'mailboxId' = ${mailbox.id}`));
      return runDrafts(
        {
          db: handle.db,
          mailbox: (await loadMailbox(handle.db, mailbox.id))!,
          adapter: providers.get(mailbox.id)!.adapter(),
          options,
          now: () => clock,
        },
        draftsPayload({ mailboxId: mailbox.id }),
      );
    }

    async function queued(mailbox: MailboxRef) {
      const [job] = await handle.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, DRAFTS_JOB),
            eq(jobs.status, 'queued'),
            sql`${jobs.payload}->>'mailboxId' = ${mailbox.id}`,
          ),
        );
      return job;
    }

    /** A new draft in `work`, saved to its provider. */
    async function pushedDraft() {
      const draft = await create({
        kind: 'new',
        mailboxId: work.id,
        to: [{ email: 'ann@x.test' }],
      });
      const blob = await options.blobs!.put(
        handle.db,
        identity.organizationId,
        new Uint8Array([1, 2, 3]),
        {
          declaredType: 'application/pdf',
          createdBy: identity.userId,
        },
      );
      await save(draft.id, {
        subject: 'Plans',
        body: { doc: null, html: '<p>Hello</p>', text: 'Hello' },
        attachments: [
          {
            blobId: blob.id,
            filename: 'plan.pdf',
            mimeType: 'application/pdf',
            size: 3,
            inline: false,
            contentId: null,
          },
        ],
      });
      clock += 10_000;
      expect((await runJob(work)).pushed).toBe(1);
      expect((await row(draft.id))!.providerDraftId).not.toBeNull();
      return draft.id;
    }

    async function storeIn(mailbox: MailboxRef, fixture: Parameters<typeof message>[0]) {
      const provider = message(fixture);
      const result = await handle.db.transaction((tx) => upsertMessages(tx, mailbox, [provider]));
      return result.messageIds.get(provider.providerMessageId)!;
    }

    it('a reply goes from the address the mail was sent to, in whichever account', async () => {
      const toHome = await storeIn(work, { to: [{ email: 'HOME@x.test' }], cc: [{ email: HOME }] });
      const reply = await create({ kind: 'reply', parentMessageId: toHome });
      expect(reply).toMatchObject({
        mailboxId: home.id,
        aliasId: homeAlias,
        from: { email: HOME },
      });
      // The parent still names the thread's mailbox, so the reply shows in its thread.
      expect(reply.parent?.mailboxId).toBe(work.id);
      expect(reply.to).toEqual([{ name: 'Alice Example', email: 'alice@example.com' }]);

      const toSales = await storeIn(work, {
        to: [{ email: 'sales@work.test' }],
        cc: [{ email: HOME }],
      });
      expect(await create({ kind: 'reply_all', parentMessageId: toSales })).toMatchObject({
        mailboxId: work.id,
        aliasId: salesAlias,
      });

      const toNobody = await storeIn(work, { to: [{ email: 'list@x.test' }] });
      expect((await create({ kind: 'forward', parentMessageId: toNobody })).mailboxId).toBe(
        work.id,
      );
    });

    it('moves a draft: same id, content and attachments, then the old copy goes after the create', async () => {
      const id = await pushedDraft();
      const before = (await row(id))!;
      const moved = await save(id, { mailboxId: home.id, aliasId: homeAlias });
      expect(moved).toMatchObject({
        id,
        mailboxId: home.id,
        aliasId: homeAlias,
        from: { email: HOME },
        subject: 'Plans',
        providerSync: 'pending',
        attachments: [expect.objectContaining({ filename: 'plan.pdf' })],
      });
      const after = (await row(id))!;
      expect(after).toMatchObject({ providerDraftId: null, pushedAt: null, bodyText: 'Hello' });
      expect(after.rfcMessageId).not.toBe(before.rfcMessageId);
      expect(after.rfcMessageId).toMatch(/@home\.test>$/);
      // The old link waits on a hidden discarded row; the feed knows one draft.
      const copy = (await allRows()).find((entry) => entry.id !== id)!;
      expect(copy).toMatchObject({
        mailboxId: work.id,
        movedToId: id,
        providerDraftId: before.providerDraftId,
        rfcMessageId: before.rfcMessageId,
      });
      expect(copy.discardedAt).not.toBeNull();
      const feed = (await allChanges(app)).filter((change) => change.entity === 'draft');
      expect(new Set(feed.map((change) => change.entityId))).toEqual(new Set([id]));

      // The old mailbox's job runs first: the copy stays until the new mailbox holds the draft.
      clock += 1_000;
      expect(await queued(work)).toBeDefined();
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(1);

      clock += 10_000;
      expect((await runJob(home)).pushed).toBe(1);
      const created = [...providers.get(home.id)!.drafts.values()];
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({
        subject: 'Plans',
        files: [expect.objectContaining({ filename: 'plan.pdf' })],
      });
      // The confirming push woke the old mailbox's job, which now deletes the copy and its row.
      expect(await queued(work)).toBeDefined();
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(0);
      expect((await allRows()).map((entry) => entry.id)).toEqual([id]);
      expect(
        await handle.db.select().from(draftAttachments).where(eq(draftAttachments.draftId, id)),
      ).toHaveLength(1);
    });

    it('a failed create keeps the old copy, and the move completes once the create succeeds', async () => {
      const id = await pushedDraft();
      await save(id, { mailboxId: home.id, aliasId: null });
      const homeProvider = providers.get(home.id)!;
      homeProvider.failNextSave.push(new ProviderError('rate_limited', 'slow down', 1_000));
      clock += 10_000;
      expect((await runJob(home)).nextAt).not.toBeNull();
      expect(homeProvider.drafts.size).toBe(0);
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(1);

      clock += 60_000;
      expect((await runJob(home)).pushed).toBe(1);
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(0);
      expect(homeProvider.drafts.size).toBe(1);
    });

    it('a failed delete is retried, never leaving both copies for good', async () => {
      const id = await pushedDraft();
      await save(id, { mailboxId: home.id, aliasId: homeAlias });
      clock += 10_000;
      await runJob(home);
      const workProvider = providers.get(work.id)!;
      workProvider.failNextDelete.push(new ProviderError('network', 'reset', null));
      const failed = await runJob(work);
      expect(failed.nextAt).not.toBeNull();
      expect(workProvider.drafts.size).toBe(1);
      expect((await allRows()).some((entry) => entry.movedToId === id)).toBe(true);

      clock += 60_000;
      await runJob(work);
      expect(workProvider.drafts.size).toBe(0);
      expect(providers.get(home.id)!.drafts.size).toBe(1);
      expect((await allRows()).map((entry) => entry.id)).toEqual([id]);
    });

    it('a save in flight for the old mailbox never links to the moved draft', async () => {
      const draft = await create({ kind: 'new', mailboxId: work.id });
      await save(draft.id, { subject: 'Racing' });
      const workProvider = providers.get(work.id)!;
      // The move lands while the old mailbox's create is at the provider.
      workProvider.afterApply = async () => {
        workProvider.afterApply = null;
        await save(draft.id, { mailboxId: home.id });
      };
      clock += 10_000;
      await runJob(work);
      expect(await row(draft.id)).toMatchObject({ mailboxId: home.id, providerDraftId: null });
      clock += 10_000;
      await runJob(home);
      // The create that landed is found by the old Message-ID and deleted.
      await runJob(work);
      expect(workProvider.drafts.size).toBe(0);
      expect(providers.get(home.id)!.drafts.size).toBe(1);
      expect((await allRows()).map((entry) => entry.id)).toEqual([draft.id]);
    });

    it('a sent or discarded moved draft lets the old copy go; undo send works after a move', async () => {
      const id = await pushedDraft();
      await save(id, { mailboxId: home.id });
      const queuedSend = (await command('mail.draft.send', { id }, known.get(id))) as {
        state: string;
      };
      expect(queuedSend.state).toBe('queued');
      expect(await row(id)).toMatchObject({ mailboxId: home.id, state: 'queued' });
      // Queued for sending from the new account: the old copy is no longer needed.
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(0);
      expect(await command('mail.draft.unsend', { id })).toMatchObject({ outcome: 'unsent' });
      expect(await row(id)).toMatchObject({ mailboxId: home.id, state: 'editing' });
    });

    it('moving refuses an identity of another mailbox and unknown mailboxes', async () => {
      const draft = await create({ kind: 'new', mailboxId: work.id });
      const wrongAlias = await send(
        'mail.draft.save',
        { id: draft.id, patch: { mailboxId: home.id, aliasId: salesAlias } },
        draft.revision,
      );
      expect(wrongAlias.error?.code).toBe('not_found');
      const missing = await send(
        'mail.draft.save',
        { id: draft.id, patch: { mailboxId: newId('mbx') } },
        draft.revision,
      );
      expect(missing.error?.code).toBe('not_found');
      expect((await row(draft.id))!.mailboxId).toBe(work.id);
    });

    it('a reply sent from another account carries no provider thread of the old one', async () => {
      const parentId = await storeIn(work, { to: [{ email: HOME }] });
      const reply = await create({ kind: 'reply', parentMessageId: parentId });
      const built = await outgoingDraft(handle.db, options, (await row(reply.id))!, {
        structured: false,
      });
      expect(built.message.parent).toBeNull();
      expect(built.message.inReplyTo).toMatch(/@example\.com>$/);
    });

    it('reply all leaves out every address the user owns, in every account', async () => {
      await handle.db.insert(sendAsAliases).values({
        organizationId: identity.organizationId,
        mailboxId: home.id,
        address: 'old@home.test',
        verified: false,
      });
      const parentId = await storeIn(work, {
        to: [{ email: 'sales@work.test' }],
        cc: [{ email: HOME }, { email: 'OLD@home.test' }, { email: 'bob@x.test' }],
      });
      const reply = await create({ kind: 'reply_all', parentMessageId: parentId });
      expect(reply).toMatchObject({ mailboxId: work.id, aliasId: salesAlias });
      expect(reply.to).toEqual([{ name: 'Alice Example', email: 'alice@example.com' }]);
      expect(reply.cc).toEqual([{ email: 'bob@x.test' }]);
    });

    it('moving back before the move is confirmed takes the held copy back', async () => {
      const id = await pushedDraft();
      const before = (await row(id))!;
      await save(id, { mailboxId: home.id });
      await save(id, { mailboxId: work.id, subject: 'Back again' });
      // One row, linked to the copy it had: no second provider draft in the old mailbox.
      expect(await allRows()).toHaveLength(1);
      expect(await row(id)).toMatchObject({
        mailboxId: work.id,
        providerDraftId: before.providerDraftId,
        rfcMessageId: before.rfcMessageId,
        pushedRevision: null,
        providerSync: 'pending',
      });
      // The copy keeps its last push time: the next push waits out the 30 s interval.
      clock += 30_000;
      expect((await runJob(work)).pushed).toBe(1);
      const workProvider = providers.get(work.id)!;
      expect(workProvider.drafts.size).toBe(1);
      expect([...workProvider.drafts.values()][0]!.subject).toBe('Back again');
      expect(workProvider.saves.at(-1)!.ref).toBeDefined();
      expect(providers.get(home.id)!.drafts.size).toBe(0);
    });

    it('a move in the undo window unsends the draft (the send claim then loses)', async () => {
      const id = await pushedDraft();
      const queuedSend = (await command('mail.draft.send', { id }, known.get(id))) as {
        state: string;
      };
      expect(queuedSend.state).toBe('queued');
      known.set(id, (await row(id))!.revision);
      await save(id, { mailboxId: home.id });
      expect(await row(id)).toMatchObject({
        mailboxId: home.id,
        state: 'editing',
        sendAt: null,
        scheduled: false,
      });
      // Editing again in the new account: the copy is held until the new mailbox has it.
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(1);
    });

    it('a create that may have landed is still looked for after a hold longer than an hour', async () => {
      const draft = await create({ kind: 'new', mailboxId: work.id });
      await save(draft.id, { subject: 'Lost create' });
      const workProvider = providers.get(work.id)!;
      // The create goes out and its answer is lost; it lands at the provider much later.
      workProvider.holdNextSave = true;
      clock += 10_000;
      expect((await runJob(work)).nextAt).not.toBeNull();
      expect((await row(draft.id))!.saveStartedAt).not.toBeNull();
      await save(draft.id, { mailboxId: home.id });
      const copy = (await allRows()).find((entry) => entry.movedToId === draft.id)!;
      expect(copy.saveStartedAt).not.toBeNull();

      // Two hours pass before the new mailbox takes the draft; the copy is held meanwhile.
      clock += 2 * 60 * 60_000;
      await runJob(work);
      clock += 10_000;
      expect((await runJob(home)).pushed).toBe(1);
      // The search for the lost create starts now, not two hours ago: the row is kept.
      await runJob(work);
      expect((await allRows()).some((entry) => entry.id === copy.id)).toBe(true);
      workProvider.releaseHeld();
      expect(workProvider.drafts.size).toBe(1);
      clock += 5 * 60_000;
      await runJob(work);
      expect(workProvider.drafts.size).toBe(0);
      expect((await allRows()).map((entry) => entry.id)).toEqual([draft.id]);
    });

    it('a new mailbox whose credentials are revoked keeps the copy, rechecked every 5 min', async () => {
      const id = await pushedDraft();
      await save(id, { mailboxId: home.id });
      providers.get(home.id)!.failNextSave.push(new ProviderError('auth_revoked', 'revoked', null));
      clock += 10_000;
      expect((await runJob(home)).nextAt).toBeNull();
      const held = await runJob(work);
      expect(held.nextAt?.getTime()).toBe(clock + 5 * 60_000);
      expect(providers.get(work.id)!.drafts.size).toBe(1);
    });

    it('the old copy edited or deleted elsewhere during the hold still goes', async () => {
      const workProvider = providers.get(work.id)!;
      const edited = await pushedDraft();
      const [editedKey] = workProvider.drafts.keys();
      await save(edited, { mailboxId: home.id });
      workProvider.editElsewhere(editedKey!, 'Edited on the phone');
      await runJob(work);
      expect(workProvider.drafts.has(editedKey!)).toBe(true);

      const deleted = await pushedDraft();
      const deletedKey = [...workProvider.drafts.keys()].find((key) => key !== editedKey)!;
      await save(deleted, { mailboxId: home.id });
      workProvider.drafts.delete(deletedKey);

      clock += 10_000;
      expect((await runJob(home)).pushed).toBe(2);
      await runJob(work);
      expect(workProvider.drafts.size).toBe(0);
      expect((await allRows()).map((entry) => entry.id).sort()).toEqual([edited, deleted].sort());
    });

    it('moving to a mailbox that keeps no provider drafts lets the copy go at once', async () => {
      const local = await addMailbox(handle, identity, {
        provider: 'imap',
        address: 'me@local.test',
      });
      const id = await pushedDraft();
      const moved = await save(id, { mailboxId: local.id });
      expect(moved).toMatchObject({ mailboxId: local.id, providerSync: 'local_only' });
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(0);
      expect((await allRows()).map((entry) => entry.id)).toEqual([id]);
    });

    it('discarding the moved draft releases the copy (its reference is nulled)', async () => {
      const id = await pushedDraft();
      await save(id, { mailboxId: home.id });
      await command('mail.draft.discard', { id });
      expect(await row(id)).toBeUndefined();
      const [copy] = await allRows();
      expect(copy).toMatchObject({ mailboxId: work.id, movedToId: null });
      await runJob(work);
      expect(providers.get(work.id)!.drafts.size).toBe(0);
      expect(await allRows()).toHaveLength(0);
    });

    it('a move is refused when the attachments exceed the new mailbox’s limit', async () => {
      const id = await pushedDraft();
      await handle.db
        .update(mailboxes)
        .set({
          capabilities: sql`${mailboxes.capabilities} || '{"maxAttachmentBytes":2}'::jsonb`,
        })
        .where(eq(mailboxes.id, home.id));
      const refused = await send(
        'mail.draft.save',
        { id, patch: { mailboxId: home.id } },
        known.get(id),
      );
      expect(refused.error).toMatchObject({
        code: 'bad_request',
        details: { reason: 'too_large' },
      });
      expect((await row(id))!.mailboxId).toBe(work.id);
      expect(await allRows()).toHaveLength(1);
    });
  });
}
