// SPDX-License-Identifier: AGPL-3.0-only

// The drafts job against a scripted provider: debounced and on-close provider saves, saves
// racing a provider save, lost receipts, sync linking (old Gmail versions, removal hints),
// edits and deletions made elsewhere with and without local edits, adoption, discard, and a
// lost lease.
import {
  CommandResponse,
  type Draft,
  type DraftDetail,
  type ThreadDetail,
} from '@cophrase/contracts';
import { jobs, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ProviderError, SendRefusedError } from '@cophrase/mail-providers';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import { BlobService, FilesystemBlobStore } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDrafts } from '../src/drafts/job.ts';
import { ensureProviderDraft, type PushContext } from '../src/drafts/provider-save.ts';
import { draftsPayload, ensureDraftsJobTx } from '../src/drafts/rows.ts';
import { DraftLeaseLost } from '../src/drafts/transitions.ts';
import { onDraftMessage } from '../src/hooks.ts';
import { sanitizerFrom, type MailModuleOptions } from '../src/options.ts';
import { deleteMessages, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { drafts, mailboxes, messages } from '../src/schema.ts';
import { loadMailbox } from '../src/sync/engine.ts';
import { DRAFTS_JOB } from '../src/sync/schedule.ts';
import { DraftProvider } from './drafts-fake.ts';
import {
  DRIVERS,
  addMailbox,
  allChanges,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

const SELF = 'me@example.test';
const START = Date.UTC(2026, 10, 4, 12);

for (const driver of DRIVERS) {
  for (const kind of ['gmail', 'microsoft'] as const) {
    describe.skipIf(!driver.enabled)(`drafts job (${kind}) on ${driver.name}`, () => {
      let handle: DatabaseHandle;
      let app: FastifyInstance;
      let identity: LocalIdentity;
      let mailbox: MailboxRef;
      let provider: DraftProvider;
      let options: MailModuleOptions;
      let root: string;
      let clock = START;
      const fetchBody = vi.fn(() =>
        Promise.resolve({ html: '<p>From provider</p>', text: 'From provider' }),
      );

      beforeEach(async () => {
        clock = START;
        handle = await createMailDatabase(driver);
        root = await mkdtemp(join(tmpdir(), 'cophrase-drafts-sync-'));
        options = {
          sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
          outgoing: createOutgoingSanitizer(),
          blobs: new BlobService({ store: new FilesystemBlobStore({ root }) }),
          fetchBody,
          now: () => new Date(clock),
        };
        ({ app, identity } = await createMailApp(handle, options));
        mailbox = await addMailbox(handle, identity, { provider: kind, address: SELF });
        await handle.db
          .update(mailboxes)
          .set({
            capabilities: sql`${mailboxes.capabilities} || '{"draftSync":"provider"}'::jsonb`,
          })
          .where(eq(mailboxes.id, mailbox.id));
        known.clear();
        provider = new DraftProvider(kind, () => clock);
      });
      afterEach(async () => {
        await app.close();
        await handle.close();
        await rm(root, { recursive: true, force: true });
      });

      async function command(type: string, payload: unknown, expectedRevision?: number) {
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
        const parsed = CommandResponse.parse(response.json()) as {
          status: string;
          result?: unknown;
          error?: { code: string };
        };
        expect(parsed.status, JSON.stringify(parsed.error)).toBe('applied');
        return parsed.result;
      }

      async function row(id: Id<'drf'>) {
        const [found] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
        return found;
      }

      /** The revision each draft's composer last saw (from command results), as a client keeps it. */
      const known = new Map<Id<'drf'>, number>();

      async function newDraft(subject = 'First') {
        const detail = (await command('mail.draft.create', {
          id: newId('drf'),
          kind: 'new',
          to: [{ email: 'alice@example.com' }],
        })) as DraftDetail;
        known.set(detail.draft.id, detail.draft.revision);
        await save(detail.draft.id, { subject });
        return detail.draft.id;
      }

      /** Saves like a composer: with the revision it last saw, not one re-read from the row. */
      async function save(id: Id<'drf'>, patch: Record<string, unknown>, push?: 'now') {
        const base = known.get(id) ?? (await row(id))!.revision;
        const saved = (await command(
          'mail.draft.save',
          { id, patch, ...(push ? { push } : {}) },
          base,
        )) as Draft;
        known.set(id, saved.revision);
        return saved;
      }

      async function pc(lease?: PushContext['lease']): Promise<PushContext> {
        return {
          db: handle.db,
          mailbox: (await loadMailbox(handle.db, mailbox.id))!,
          adapter: provider.adapter(),
          options,
          now: () => clock,
          ...(lease ? { lease } : {}),
        };
      }

      /** Runs the job once with the queued job's hints (and `extra`), like the runner would. */
      async function runJob(extra: Record<string, unknown> = {}) {
        const queued = await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, DRAFTS_JOB), eq(jobs.status, 'queued')));
        await handle.db.delete(jobs).where(eq(jobs.kind, DRAFTS_JOB));
        const merged: Record<string, unknown> = { mailboxId: mailbox.id, ...extra };
        for (const job of queued) {
          const payload = job.payload as Record<string, unknown>;
          for (const field of ['now', 'verify'] as const) {
            if (Array.isArray(payload[field])) {
              merged[field] = [
                ...((merged[field] as string[]) ?? []),
                ...(payload[field] as string[]),
              ];
            }
          }
          if (payload.reconcile) merged.reconcile = true;
          if (payload.verifyAll) merged.verifyAll = true;
        }
        return runDrafts(await pc(), draftsPayload(merged));
      }

      /** Sync stores the provider draft's current message (and hands it to linking). */
      async function syncDraft(key: string, extra: Parameters<typeof message>[0] = {}) {
        const draft = provider.drafts.get(key)!;
        const stored = message({
          providerMessageId: draft.messageId,
          providerThreadId: `t-${key}`,
          rfcMessageId: draft.rfcMessageId,
          subject: draft.subject,
          snippet: `snippet of ${draft.subject}`,
          from: { email: SELF },
          to: [{ email: 'bob@example.com' }],
          draft: true,
          folders: ['DRAFT'],
          providerVersion: draft.version,
          internalDate: new Date(draft.at),
          ...extra,
        });
        await handle.db.transaction(async (tx) => {
          const result = await upsertMessages(tx, mailbox, [stored]);
          await onDraftMessage(tx, {
            mailbox,
            stored: [stored],
            messageIds: result.messageIds,
            removed: [],
          });
        });
        return stored.providerMessageId;
      }

      /** Sync reports messages deleted. */
      async function syncRemoved(ids: string[]) {
        await handle.db.transaction(async (tx) => {
          await deleteMessages(tx, mailbox, ids);
          await onDraftMessage(tx, { mailbox, stored: [], messageIds: new Map(), removed: ids });
        });
      }

      async function queuedHints() {
        const [job] = await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, DRAFTS_JOB), eq(jobs.status, 'queued')));
        return job?.payload as
          { now?: string[]; verify?: string[]; reconcile?: boolean } | undefined;
      }

      it('saves to the provider 10 s after the last save and at most every 30 s', async () => {
        const id = await newDraft();
        expect((await runJob()).pushed).toBe(0);
        clock += 10_000;
        const first = await runJob();
        expect(first.pushed).toBe(1);
        expect(provider.drafts.size).toBe(1);
        const [key] = provider.drafts.keys();
        expect(await row(id)).toMatchObject({
          providerDraftId: key,
          providerSync: 'synced',
          pushedRevision: (await row(id))!.revision,
        });
        clock += 1_000;
        await save(id, { subject: 'Second' });
        clock += 10_000;
        // 11 s after the last provider save: still inside the 30 s interval.
        const capped = await runJob();
        expect(capped.pushed).toBe(0);
        expect(capped.nextAt?.getTime()).toBe(START + 10_000 + 30_000);
        clock = START + 40_000;
        expect((await runJob()).pushed).toBe(1);
        expect(provider.drafts.size).toBe(1);
        expect(provider.drafts.get(key!)!.subject).toBe('Second');
        if (kind === 'gmail') expect((await row(id))!.providerMessageIds).toHaveLength(2);
      });

      it('saves at once in the priority lane when the composer closes', async () => {
        const id = await newDraft();
        await save(id, { subject: 'Closed' }, 'now');
        expect((await queuedHints())?.now).toEqual([id]);
        expect((await runJob()).pushed).toBe(1);
        expect([...provider.drafts.values()][0]!.subject).toBe('Closed');
        expect((await row(id))!.providerSync).toBe('synced');
      });

      it('keeps a save made during a provider save pending, then saves it', async () => {
        const id = await newDraft();
        clock += 10_000;
        provider.afterApply = async () => {
          provider.afterApply = null;
          await save(id, { subject: 'During' });
        };
        await runJob();
        const during = await row(id);
        expect(during!.providerDraftId).not.toBeNull();
        expect(during!.providerSync).toBe('pending');
        expect(during!.pushedRevision).toBe(during!.revision - 1);
        clock += 30_000;
        expect((await runJob()).pushed).toBe(1);
        expect(provider.drafts.size).toBe(1);
        expect([...provider.drafts.values()][0]!.subject).toBe('During');
        expect((await row(id))!.providerSync).toBe('synced');
      });

      it('a lost create receipt finds the draft by Message-ID instead of creating a second', async () => {
        const id = await newDraft();
        clock += 10_000;
        provider.loseNextReceipt = true;
        const lost = await runJob();
        expect(lost.nextAt).not.toBeNull();
        const marked = await row(id);
        expect(marked!.providerDraftId).toBeNull();
        expect(marked!.saveStartedAt).not.toBeNull();
        expect(provider.drafts.size).toBe(1);
        clock += 60_000;
        expect((await runJob()).pushed).toBe(1);
        expect(provider.drafts.size).toBe(1);
        const linked = await row(id);
        expect(linked!.providerDraftId).toBe([...provider.drafts.keys()][0]);
        expect(linked!.providerSync).toBe('synced');
        // The second save updated the found draft.
        expect(provider.saves.at(-1)!.ref).toBeDefined();
      });

      it('a lost update receipt retries the update: no duplicate, no deletion', async () => {
        const id = await newDraft();
        clock += 10_000;
        await runJob();
        await save(id, { subject: 'Again' });
        clock += 60_000;
        provider.loseNextReceipt = true;
        await runJob();
        clock += 60_000;
        expect((await runJob()).pushed).toBe(1);
        expect(provider.drafts.size).toBe(1);
        expect((await row(id))!.providerSync).toBe('synced');
      });

      it('sync of our own copy links it; earlier Gmail versions are forgotten once gone', async () => {
        const id = await newDraft();
        clock += 10_000;
        await runJob();
        const key = (await row(id))!.providerDraftId!;
        const first = await syncDraft(key);
        expect(await queuedHints()).toBeUndefined();
        await save(id, { subject: 'v2' });
        clock += 60_000;
        await runJob();
        const second = await syncDraft(key);
        expect(await queuedHints()).toBeUndefined();
        if (kind === 'gmail') {
          expect((await row(id))!.providerMessageIds).toEqual([first, second]);
          await syncRemoved([first]);
          expect((await row(id))!.providerMessageIds).toEqual([second]);
          expect(await queuedHints()).toBeUndefined();
        }
        // The thread shows the draft once (as the draft), never the provider message.
        const [stored] = await handle.db
          .select({ threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.providerMessageId, second));
        const detail = await getJson<ThreadDetail>(app, `/v1/mail/threads/${stored!.threadId}`);
        expect(detail.status === 404 || detail.body.messages.length === 0).toBe(true);
      });

      it('an old message deleted before the link update deletes nothing', async () => {
        const id = await newDraft();
        clock += 10_000;
        await runJob();
        const key = (await row(id))!.providerDraftId!;
        const current = await syncDraft(key);
        await save(id, { subject: 'v2' });
        clock += 60_000;
        // The provider applied the update (Gmail: the old message is deleted) and sync reports
        // that before the job commits the new version.
        provider.afterApply = async () => {
          provider.afterApply = null;
          if (kind === 'gmail') await syncRemoved([current]);
        };
        await runJob();
        if (kind === 'gmail') {
          expect((await queuedHints())?.verify).toEqual([id]);
          await runJob();
        }
        expect(await row(id)).toMatchObject({ providerDraftId: key, providerSync: 'synced' });
        expect(provider.drafts.size).toBe(1);
      });

      it('an edit made elsewhere replaces a draft without local edits; its body loads on open', async () => {
        const id = await newDraft();
        clock += 10_000;
        await runJob();
        const key = (await row(id))!.providerDraftId!;
        await syncDraft(key);
        provider.editElsewhere(key, 'Edited at the provider');
        await syncDraft(key);
        expect((await queuedHints())?.[kind === 'gmail' ? 'reconcile' : 'verify']).toBeTruthy();
        const result = await runJob();
        expect(result.reconcile.edited).toBe(1);
        const replaced = await row(id);
        expect(replaced).toMatchObject({
          subject: 'Edited at the provider',
          providerSync: 'synced',
          pushedAt: null,
          quoteMode: null,
          providerVersion: provider.drafts.get(key)!.version,
        });
        const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${id}`);
        expect(detail.status).toBe(200);
        expect(detail.body.body.text).toBe('From provider');
        expect(detail.body.body.html).toContain('From provider');
        expect((await row(id))!.pushedAt).not.toBeNull();
        expect(provider.drafts.size).toBe(1);
      });

      it('an edit made elsewhere with local edits becomes a second draft; both are kept', async () => {
        const id = await newDraft();
        clock += 10_000;
        await runJob();
        const key = (await row(id))!.providerDraftId!;
        const rfc = (await row(id))!.rfcMessageId;
        await save(id, { subject: 'Local edit' });
        provider.editElsewhere(key, 'Remote edit');
        await syncDraft(key);
        await runJob();
        expect(await row(id)).toMatchObject({
          subject: 'Local edit',
          providerDraftId: null,
          providerSync: 'pending',
        });
        // Unlinked, the local draft is saved as a new provider draft after its debounce.
        clock += 10_000;
        await runJob();
        const local = await row(id);
        const all = await handle.db.select().from(drafts).where(eq(drafts.mailboxId, mailbox.id));
        expect(all).toHaveLength(2);
        const copy = all.find((entry) => entry.id !== id)!;
        expect(copy).toMatchObject({
          providerDraftId: key,
          notice: 'provider_copy',
          createdBy: 'provider',
          subject: 'Remote edit',
        });
        // The local draft got a new identity and was saved as a new provider draft.
        expect(local!.rfcMessageId).not.toBe(rfc);
        expect(local!.providerSync).toBe('synced');
        expect(provider.drafts.size).toBe(2);
        expect(provider.drafts.get(key)!.subject).toBe('Remote edit');
      });

      it('a deletion elsewhere removes a draft without local edits and keeps one with them', async () => {
        const clean = await newDraft('Clean');
        const edited = await newDraft('Edited');
        clock += 10_000;
        await runJob();
        const cleanKey = (await row(clean))!.providerDraftId!;
        const editedKey = (await row(edited))!.providerDraftId!;
        const cleanMessage = await syncDraft(cleanKey);
        const editedMessage = await syncDraft(editedKey);
        await save(edited, { subject: 'Not yet saved to the provider' });
        provider.drafts.delete(cleanKey);
        provider.drafts.delete(editedKey);
        await syncRemoved([cleanMessage, editedMessage]);
        expect((await queuedHints())?.verify?.sort()).toEqual([clean, edited].sort());
        await runJob();
        expect(await row(clean)).toBeUndefined();
        expect(await row(edited)).toMatchObject({
          providerDraftId: null,
          providerSync: 'local_only',
          notice: 'deleted_at_provider',
        });
        const changes = await allChanges(app);
        expect(changes.some((change) => change.entityId === clean && change.op === 'delete')).toBe(
          true,
        );
      });

      it('never deletes a draft the send pipeline owns, even when the provider reports it gone', async () => {
        const id = await newDraft();
        clock += 10_000;
        await runJob();
        const key = (await row(id))!.providerDraftId!;
        const stored = await syncDraft(key);
        await handle.db
          .update(drafts)
          .set({ state: 'sending', sendAt: new Date(clock), sendStartedAt: new Date(clock) })
          .where(eq(drafts.id, id));
        provider.drafts.delete(key);
        await syncRemoved([stored]);
        await runJob();
        expect(await row(id)).toMatchObject({ state: 'sending', providerDraftId: key });
      });

      it('adopts a draft made elsewhere once, with its body on open; stale versions are ignored', async () => {
        const key = provider.createElsewhere('<elsewhere@example.test>', 'From my phone');
        const synced = await syncDraft(key);
        if (kind === 'gmail') {
          // A message no draft lists any more (an old version) is never adopted.
          await syncDraft(key, { providerMessageId: 'stale-version', rfcMessageId: '<old@x>' });
        }
        const result = await runJob();
        expect(result.reconcile.adopted).toBe(1);
        const adopted = await handle.db
          .select()
          .from(drafts)
          .where(eq(drafts.mailboxId, mailbox.id));
        expect(adopted).toHaveLength(1);
        expect(adopted[0]).toMatchObject({
          createdBy: 'provider',
          providerDraftId: key,
          subject: 'From my phone',
          providerSync: 'synced',
          pushedAt: null,
        });
        // Sync again: still one row.
        await syncDraft(key);
        await runJob({ reconcile: true });
        expect(
          await handle.db.select().from(drafts).where(eq(drafts.mailboxId, mailbox.id)),
        ).toHaveLength(1);
        const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${adopted[0]!.id}`);
        expect(detail.body.body.text).toBe('From provider');
        // Shown once: the thread no longer lists the provider message.
        const [message0] = await handle.db
          .select({ threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.providerMessageId, synced));
        const thread = await getJson<ThreadDetail>(app, `/v1/mail/threads/${message0!.threadId}`);
        const shownIds = thread.status === 200 ? thread.body.messages.map((m) => m.id) : [];
        const [syncedRow] = await handle.db
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.providerMessageId, synced));
        expect(shownIds).not.toContain(syncedRow!.id);
        // Editing the adopted draft saves over the provider's copy, not a new one.
        await save(adopted[0]!.id, { subject: 'Edited here' }, 'now');
        await runJob();
        expect(provider.drafts.size).toBe(1);
        expect(provider.drafts.get(key)!.subject).toBe('Edited here');
      });

      it('discard deletes the provider copy, also one whose create was still in flight', async () => {
        const saved = await newDraft('Saved');
        clock += 10_000;
        await runJob();
        await command('mail.draft.discard', { id: saved });
        expect(provider.drafts.size).toBe(1);
        await runJob();
        expect(provider.drafts.size).toBe(0);
        expect(await row(saved)).toBeUndefined();

        const racing = await newDraft('Racing');
        clock += 10_000;
        provider.afterApply = async () => {
          provider.afterApply = null;
          await command('mail.draft.discard', { id: racing });
        };
        await runJob();
        expect((await row(racing))!.discardedAt).not.toBeNull();
        await runJob();
        expect(provider.drafts.size).toBe(0);
        expect(await row(racing)).toBeUndefined();
      });

      it('a discarded draft never shows its stored provider copy in the thread', async () => {
        const inbound = message({ providerThreadId: 'conv-discard' });
        await handle.db.transaction((tx) => upsertMessages(tx, mailbox, [inbound]));
        const id = await newDraft('Reply');
        clock += 10_000;
        await runJob();
        const [key] = provider.drafts.keys();
        const copy = await syncDraft(key!, { providerThreadId: 'conv-discard' });
        const [stored] = await handle.db
          .select({ id: messages.id, threadId: messages.threadId })
          .from(messages)
          .where(eq(messages.providerMessageId, copy));
        const shown = async () => {
          const thread = await getJson<ThreadDetail>(app, `/v1/mail/threads/${stored!.threadId}`);
          expect(thread.status).toBe(200);
          return thread.body.messages.map((m) => m.id);
        };
        expect(await shown()).not.toContain(stored!.id);

        await command('mail.draft.discard', { id });
        // Discarded, provider copy not deleted yet: still hidden.
        expect(await shown()).not.toContain(stored!.id);
        const before = (await allChanges(app)).length;
        await runJob();
        expect(provider.drafts.size).toBe(0);
        expect(await row(id)).toBeUndefined();
        // The draft row is gone and sync has not run: the copy stays hidden.
        expect(await shown()).not.toContain(stored!.id);
        expect(await shown()).toHaveLength(1);
        const [after] = await handle.db
          .select({ deletedAt: messages.deletedAt })
          .from(messages)
          .where(eq(messages.id, stored!.id));
        expect(after!.deletedAt).not.toBeNull();
        const changes = (await allChanges(app)).slice(before);
        expect(
          changes.some(
            (change) => change.entity === 'thread' && change.entityId === stored!.threadId,
          ),
        ).toBe(true);
      });

      it('a discarded draft whose create receipt was lost is found and deleted', async () => {
        const id = await newDraft();
        clock += 10_000;
        provider.loseNextReceipt = true;
        await runJob();
        await command('mail.draft.discard', { id });
        await runJob();
        expect(provider.drafts.size).toBe(0);
        expect(await row(id)).toBeUndefined();
      });

      it('a run that lost its lease writes nothing; the next run links what it created', async () => {
        const id = await newDraft();
        clock += 10_000;
        const [job] = await handle.db
          .insert(jobs)
          .values({
            kind: DRAFTS_JOB,
            payload: { mailboxId: mailbox.id },
            organizationId: identity.organizationId,
            status: 'running',
            leaseToken: 'lease-1',
            leaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .returning();
        provider.afterApply = async () => {
          provider.afterApply = null;
          await handle.db.update(jobs).set({ leaseToken: 'lease-2' }).where(eq(jobs.id, job!.id));
        };
        await expect(
          runDrafts(
            await pc({ jobId: job!.id, token: 'lease-1' }),
            draftsPayload({ mailboxId: mailbox.id }),
          ),
        ).rejects.toBeInstanceOf(DraftLeaseLost);
        expect((await row(id))!.providerDraftId).toBeNull();
        await handle.db.delete(jobs).where(eq(jobs.id, job!.id));
        clock += 30_000;
        await runJob();
        expect(provider.drafts.size).toBe(1);
        expect((await row(id))!.providerDraftId).toBe([...provider.drafts.keys()][0]);
      });

      it('gives the send pipeline an up-to-date provider draft; the job leaves a sending draft alone', async () => {
        const id = await newDraft('To send');
        await handle.db
          .update(drafts)
          .set({ state: 'sending', sendAt: new Date(clock), sendStartedAt: new Date(clock) })
          .where(eq(drafts.id, id));
        clock += 60_000;
        expect((await runJob()).pushed).toBe(0);
        expect(provider.drafts.size).toBe(0);
        const first = await ensureProviderDraft(await pc(), id);
        expect(first).toMatchObject({ upToDate: true });
        expect(provider.drafts.size).toBe(1);
        const again = await ensureProviderDraft(await pc(), id);
        expect(again?.ref).toEqual(first?.ref);
        expect(provider.saves).toHaveLength(1);
      });

      it('backs off on transient errors and pauses on revoked credentials', async () => {
        const id = await newDraft();
        clock += 10_000;
        provider.failNextSave.push(new ProviderError('rate_limited', 'slow down', 5_000));
        const limited = await runJob();
        expect(limited.nextAt!.getTime()).toBeGreaterThanOrEqual(clock + 5_000);
        clock += 30_000;
        provider.failNextSave.push(new ProviderError('auth_revoked', 'revoked'));
        const paused = await runJob();
        expect(paused.nextAt).toBeNull();
        expect((await row(id))!.providerSync).toBe('pending');
      });

      /** A draft saved once to the provider and synced; returns its id and provider key. */
      async function savedAndSynced(subject = 'First') {
        const id = await newDraft(subject);
        clock += 10_000;
        await runJob();
        const key = (await row(id))!.providerDraftId!;
        await syncDraft(key);
        return { id, key };
      }

      async function allRows() {
        return handle.db.select().from(drafts).where(eq(drafts.mailboxId, mailbox.id));
      }

      it('a lost update receipt seen first by sync is ours: one row, no notice, one provider draft', async () => {
        const { id, key } = await savedAndSynced();
        await save(id, { subject: 'v2' });
        clock += 60_000;
        // The update lands, its response is lost and the immediate re-read fails too.
        provider.afterApply = () => {
          provider.afterApply = null;
          provider.failNextGet.push(new ProviderError('network', 'down'));
          return Promise.resolve();
        };
        provider.loseNextReceipt = true;
        await runJob();
        expect((await row(id))!.saveStartedAt).not.toBeNull();
        // Sync stores the new version before the job knows it.
        await syncDraft(key);
        await runJob();
        const rows = await allRows();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id,
          notice: null,
          providerDraftId: key,
          saveStartedAt: null,
        });
        expect(provider.drafts.size).toBe(1);
        expect(provider.drafts.get(key)!.subject).toBe('v2');
        expect((await row(id))!.providerSync).toBe('synced');
      });

      it('a dead run whose save lands after a newer one never replaces the newer text', async () => {
        const { id, key } = await savedAndSynced();
        await save(id, { subject: 'v2' });
        clock += 60_000;
        // The v2 save is in flight when its run dies: it lands later.
        provider.holdNextSave = true;
        await runJob();
        await save(id, { subject: 'v3' });
        clock += 60_000;
        expect((await runJob()).pushed).toBe(1);
        expect(provider.drafts.get(key)!.subject).toBe('v3');
        clock += 5_000;
        provider.releaseHeld();
        await syncDraft(key);
        clock += 1_000;
        await runJob();
        const rows = await allRows();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ subject: 'v3', notice: null });
        // Recorded as ours, the late version is saved over with v3 on the next due run.
        clock += 30_000;
        await runJob();
        expect(provider.drafts.size).toBe(1);
        expect(provider.drafts.get(key)!.subject).toBe('v3');
        expect((await row(id))!.providerSync).toBe('synced');
      });

      it('accepts a save based on a bookkeeping revision; refuses one older than an edit', async () => {
        const id = await newDraft();
        const seen = known.get(id)!;
        clock += 10_000;
        await runJob();
        expect((await row(id))!.revision).toBeGreaterThan(seen);
        // The composer still holds the pre-save revision: no conflict, no fork.
        await save(id, { subject: 'Typed on' });
        // Another client edits; a composer on an older revision is now stale.
        const response = await app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: {
            id: newId('cmd'),
            type: 'mail.draft.save',
            payload: { id, patch: { subject: 'Old composer' } },
            expectedRevision: seen,
          },
        });
        const parsed = CommandResponse.parse(response.json()) as {
          error?: { code: string; details?: { current?: Draft } };
        };
        expect(parsed.error?.code).toBe('revision_mismatch');
        expect(parsed.error?.details?.current?.editedRevision).toBe(known.get(id));
      });

      it('a refused save keeps the draft local with a notice until the next save', async () => {
        const id = await newDraft();
        clock += 10_000;
        provider.failNextSave.push(new SendRefusedError('too_large', 'too big'));
        await runJob();
        expect(await row(id)).toMatchObject({
          providerSync: 'local_only',
          notice: 'save_refused',
          noticeCode: 'too_large',
        });
        const saves = provider.saves.length;
        clock += 60_000;
        await runJob();
        expect(provider.saves).toHaveLength(saves);
        const saved = await save(id, { subject: 'Smaller' });
        expect(saved).toMatchObject({ providerSync: 'pending', notice: null, noticeCode: null });
        clock += 10_000;
        expect((await runJob()).pushed).toBe(1);
      });

      it('more drafts to verify than a payload holds verifies every linked draft', async () => {
        const kept = await savedAndSynced('Kept');
        const gone = await savedAndSynced('Gone');
        provider.drafts.delete(gone.key);
        const ids = [...Array.from({ length: 600 }, () => newId('drf')), gone.id];
        await handle.db.transaction((tx) => ensureDraftsJobTx(tx, mailbox, { verify: ids }));
        const [job] = await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, DRAFTS_JOB), eq(jobs.status, 'queued')));
        expect(job!.payload).toMatchObject({ verifyAll: true });
        expect((job!.payload as { verify?: unknown }).verify).toBeUndefined();
        await runJob();
        expect(await row(gone.id)).toBeUndefined();
        expect(await row(kept.id)).toBeDefined();
      });

      it('a discarded draft whose create is not found yet is kept for an hour, then removed', async () => {
        const id = await newDraft();
        clock += 10_000;
        provider.failNextSave.push(new ProviderError('network', 'dropped before landing'));
        await runJob();
        await command('mail.draft.discard', { id });
        const waiting = await runJob();
        expect(await row(id)).toBeDefined();
        expect(waiting.nextAt!.getTime()).toBeLessThanOrEqual(clock + 5 * 60_000);
        clock += 61 * 60_000;
        await runJob();
        expect(await row(id)).toBeUndefined();
        expect(provider.drafts.size).toBe(0);
      });

      it('an edit made elsewhere and not yet synced is never saved over', async () => {
        const { id, key } = await savedAndSynced();
        await save(id, { subject: 'Mine' });
        provider.editElsewhere(key, 'Theirs');
        clock += 60_000;
        await runJob();
        clock += 10_000;
        await runJob();
        expect(provider.drafts.get(key)!.subject).toBe('Theirs');
        expect(provider.drafts.size).toBe(2);
        const rows = await allRows();
        expect(rows).toHaveLength(2);
        expect(rows.find((entry) => entry.id === id)!.subject).toBe('Mine');
        expect(rows.find((entry) => entry.id !== id)!.notice).toBe('provider_copy');
      });

      it('a draft over 5 MB is saved only when the composer closes', async () => {
        const id = await newDraft();
        const big = await options.blobs!.put(
          handle.db,
          identity.organizationId,
          new Uint8Array(4 * 1024 * 1024).fill(1),
          { declaredType: 'application/pdf', createdBy: identity.userId },
        );
        await save(id, {
          attachments: [
            {
              blobId: big.id,
              filename: 'big.pdf',
              mimeType: 'application/pdf',
              size: big.size,
              inline: false,
              contentId: null,
            },
          ],
        });
        clock += 60_000;
        expect((await runJob()).pushed).toBe(0);
        expect(provider.saves).toHaveLength(0);
        await save(id, { subject: 'Closing' }, 'now');
        expect((await runJob()).pushed).toBe(1);
      });

      if (kind === 'microsoft') {
        it('a lost save that never reached Graph after an edit elsewhere is not taken as ours', async () => {
          const { id, key } = await savedAndSynced();
          await save(id, { subject: 'Mine' });
          provider.editElsewhere(key, 'Theirs');
          clock += 120_000;
          provider.failNextSave.push(new ProviderError('network', 'never sent'));
          await runJob();
          // The old changeKey is kept: the next save gets 412 and splits a copy.
          clock += 60_000;
          await runJob();
          clock += 10_000;
          await runJob();
          expect(provider.drafts.get(key)!.subject).toBe('Theirs');
          expect(await allRows()).toHaveLength(2);
        });

        it('without modifiedAt, a lost Graph update is never adopted: a copy, nothing lost', async () => {
          provider.reportsModifiedAt = false;
          const { id } = await savedAndSynced();
          await save(id, { subject: 'Mine' });
          clock += 60_000;
          provider.loseNextReceipt = true;
          await runJob();
          clock += 60_000;
          await runJob();
          const rows = await allRows();
          expect(rows.length).toBeGreaterThanOrEqual(1);
          expect(rows.find((entry) => entry.id === id)!.subject).toBe('Mine');
        });

        it('a 412 on update (edited elsewhere meanwhile) applies the second-draft rule', async () => {
          const id = await newDraft();
          clock += 10_000;
          await runJob();
          const key = (await row(id))!.providerDraftId!;
          await save(id, { subject: 'Mine' });
          // Edited elsewhere, not yet seen by sync: our If-Match fails.
          provider.editElsewhere(key, 'Theirs');
          clock += 60_000;
          await runJob();
          clock += 10_000;
          await runJob();
          const all = await handle.db.select().from(drafts).where(eq(drafts.mailboxId, mailbox.id));
          expect(all).toHaveLength(2);
          expect(all.find((entry) => entry.id !== id)).toMatchObject({
            providerDraftId: key,
            notice: 'provider_copy',
          });
          const local = all.find((entry) => entry.id === id)!;
          expect(local.subject).toBe('Mine');
          expect(local.providerDraftId).not.toBe(key);
          expect(provider.drafts.size).toBe(2);
        });
      }
    });
  }
}
