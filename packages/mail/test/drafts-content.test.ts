// SPDX-License-Identifier: AGPL-3.0-only

// A provider draft's content through `GET /v1/mail/drafts/:id` on a scripted provider: what a
// client opens must be the provider's current version. Graph and IMAP keep one message identity
// across a draft's versions (Gmail's versions are separate messages), so a stored body may
// belong to an older version: repeated edits made elsewhere, a body prefetched before an edit,
// an edit landing while a body loads, and sync lagging behind the provider. Also opening,
// editing and saving adopted and externally replaced drafts with files and inline images, and
// that ordinary mail is not refetched.
import { CommandResponse, type Draft, type DraftDetail } from '@cophrase/contracts';
import { jobs, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import { BlobService, FilesystemBlobStore } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDrafts } from '../src/drafts/job.ts';
import type { PushContext } from '../src/drafts/provider-save.ts';
import { draftsPayload, hasUnpushedEdits, providerContentPending } from '../src/drafts/rows.ts';
import { detachDrafts } from '../src/identities/references.ts';
import { onDraftMessage } from '../src/hooks.ts';
import { sanitizerFrom, type MailModuleOptions } from '../src/options.ts';
import { upsertBodies, upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import {
  draftAttachments,
  drafts,
  mailboxes,
  messageBodies,
  messages,
  sendAsAliases,
} from '../src/schema.ts';
import { loadMailbox } from '../src/sync/engine.ts';
import { DRAFTS_JOB } from '../src/sync/schedule.ts';
import { DraftProvider, type StoredFile } from './drafts-fake.ts';
import {
  DRIVERS,
  addMailbox,
  attachment,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

const SELF = 'me@example.test';
const START = Date.UTC(2026, 10, 4, 12);
const body = (text: string) => ({ html: `<p>${text}</p>`, text });
/** A 1×1 PNG: blobs take their type from their bytes. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

for (const driver of DRIVERS) {
  for (const kind of ['microsoft', 'imap', 'gmail'] as const) {
    describe.skipIf(!driver.enabled)(`draft content (${kind}) on ${driver.name}`, () => {
      let handle: DatabaseHandle;
      let app: FastifyInstance;
      let identity: LocalIdentity;
      let mailbox: MailboxRef;
      let provider: DraftProvider;
      let options: MailModuleOptions;
      let root: string;
      let clock = START;
      /** Runs with what a body fetch read, before it returns (an edit landing meanwhile). */
      let afterBodyRead: (() => Promise<void>) | null = null;
      const fetchBody = vi.fn(async ({ providerMessageId }: { providerMessageId: string }) => {
        const draft = provider.byMessageId(providerMessageId);
        if (!draft) return null;
        const read = { html: draft.html, text: draft.text };
        const hook = afterBodyRead;
        afterBodyRead = null;
        await hook?.();
        return read;
      });
      const fetchBlob = vi.fn(
        ({
          providerMessageId,
          attachment: file,
        }: {
          providerMessageId: string;
          attachment: { providerRef: string };
        }) => {
          const draft = provider.byMessageId(providerMessageId);
          const found = draft?.files.find((entry) => entry.ref === file.providerRef);
          return Promise.resolve(found ? found.bytes : null);
        },
      );

      beforeEach(async () => {
        clock = START;
        afterBodyRead = null;
        fetchBody.mockClear();
        fetchBlob.mockClear();
        handle = await createMailDatabase(driver);
        root = await mkdtemp(join(tmpdir(), 'cophrase-drafts-content-'));
        options = {
          sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
          outgoing: createOutgoingSanitizer(),
          blobs: new BlobService({ store: new FilesystemBlobStore({ root }) }),
          fetchBody,
          fetchBlob,
          blobUrl: (path) => `cophrase://${path.replace(/^\/v1\//, '')}`,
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
        await handle.db.transaction((tx) =>
          upsertFolders(tx, mailbox, [
            {
              providerId: 'Drafts',
              name: 'Drafts',
              parentProviderId: null,
              type: 'system',
              systemId: 'draft',
              isFolder: kind !== 'gmail',
            },
          ]),
        );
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
        return found!;
      }

      async function pc(): Promise<PushContext> {
        return {
          db: handle.db,
          mailbox: (await loadMailbox(handle.db, mailbox.id))!,
          adapter: provider.adapter(),
          options,
          now: () => clock,
        };
      }

      /** Runs the drafts job once with the queued job's hints, like the runner would. */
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

      /** Sync stores the provider draft's current message and hands it to linking. */
      async function syncDraft(key: string) {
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
          folders: [
            {
              folderProviderId: 'Drafts',
              ...(kind === 'imap' ? { uid: draft.version } : {}),
            },
          ],
          // IMAP versions a message by MODSEQ (none without CONDSTORE), a draft by its UID.
          providerVersion: kind === 'microsoft' ? draft.version : null,
          internalDate: new Date(draft.at),
          attachments: draft.files.map((file) =>
            attachment({
              providerRef: file.ref,
              filename: file.filename,
              mimeType: file.mimeType,
              contentId: file.contentId,
              inline: file.inline,
              size: file.bytes.byteLength,
            }),
          ),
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
      }

      /** Background prefetch stores the draft's current body. */
      async function prefetch(key: string) {
        const draft = provider.drafts.get(key)!;
        await handle.db.transaction((tx) =>
          upsertBodies(tx, mailbox, [
            { providerMessageId: draft.messageId, html: draft.html, text: draft.text },
          ]),
        );
      }

      async function send(id: Id<'drf'>, expectedRevision: number) {
        const response = await app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: { id: newId('cmd'), type: 'mail.draft.send', payload: { id }, expectedRevision },
        });
        return CommandResponse.parse(response.json());
      }

      async function open(id: Id<'drf'>) {
        const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${id}`);
        expect(detail.status, JSON.stringify(detail.body)).toBe(200);
        return detail.body;
      }

      /** A draft made in another client, synced and adopted. */
      async function adopted(content: Parameters<DraftProvider['createElsewhere']>[2] = {}) {
        const rfcMessageId = `<elsewhere.${newId('cmd')}@example.test>`;
        const key = provider.createElsewhere(rfcMessageId, 'From my phone', {
          ...body('First version'),
          ...content,
        });
        await syncDraft(key);
        expect((await runJob({ reconcile: true })).reconcile.adopted).toBe(1);
        const [found] = await handle.db
          .select()
          .from(drafts)
          .where(eq(drafts.providerDraftId, key));
        return { id: found!.id, key };
      }

      /** An edit made elsewhere that sync saw and the drafts job applied. */
      async function editedElsewhere(
        key: string,
        subject: string,
        content: Parameters<DraftProvider['editElsewhere']>[2],
      ) {
        clock += 1_000;
        provider.editElsewhere(key, subject, content);
        await syncDraft(key);
        await runJob();
      }

      function file(name: string, cid?: string): StoredFile {
        return {
          ref: `ref-${name}-${newId('cmd')}`,
          filename: name,
          mimeType: cid ? 'image/png' : 'application/pdf',
          contentId: cid ?? null,
          inline: cid !== undefined,
          bytes: cid ? PNG : new TextEncoder().encode(`bytes of ${name}`),
        };
      }

      async function attachmentsOf(id: Id<'drf'>) {
        return handle.db
          .select()
          .from(draftAttachments)
          .where(eq(draftAttachments.draftId, id))
          .orderBy(draftAttachments.position);
      }

      it('shows the latest body after repeated edits made elsewhere', async () => {
        const { id, key } = await adopted();
        expect((await open(id)).body.text).toBe('First version');
        for (const text of ['Second version', 'Third version']) {
          await editedElsewhere(key, text, body(text));
          const detail = await open(id);
          expect(detail.draft.subject).toBe(text);
          expect(detail.body.text).toBe(text);
          expect(detail.body.html).toContain(text);
        }
      });

      it('a body prefetched before an edit elsewhere is not what opens', async () => {
        const { id, key } = await adopted();
        await prefetch(key);
        await editedElsewhere(key, 'Second version', body('Second version'));
        expect((await open(id)).body.text).toBe('Second version');
      });

      it('a local edit after an edit elsewhere keeps the newer provider text', async () => {
        const { id, key } = await adopted();
        await open(id);
        await editedElsewhere(key, 'Second version', body('New remote body'));
        const { draft } = await open(id);
        const saved = (await command(
          'mail.draft.save',
          { id, patch: { subject: 'Edited here' }, push: 'now' },
          draft.revision,
        )) as Draft;
        expect(saved.subject).toBe('Edited here');
        await runJob();
        expect(provider.drafts.size).toBe(1);
        expect(provider.drafts.get(key)).toMatchObject({
          subject: 'Edited here',
          text: 'New remote body',
        });
      });

      it('an edit made while a body loads is not overwritten by the older body', async () => {
        const { id, key } = await adopted();
        afterBodyRead = () => editedElsewhere(key, 'Second version', body('Second version'));
        const detail = await open(id);
        expect(detail.draft.subject).toBe('Second version');
        expect(detail.body.text).toBe('Second version');
        expect(await row(id)).toMatchObject({
          providerVersion: provider.drafts.get(key)!.version,
          bodyText: 'Second version',
        });
      });

      it('an edit made while a replaced draft loads opens the newest body', async () => {
        const { id, key } = await adopted();
        await open(id);
        await editedElsewhere(key, 'Second version', body('Second version'));
        afterBodyRead = () => editedElsewhere(key, 'Third version', body('Third version'));
        const detail = await open(id);
        expect(detail.body.text).toBe('Third version');
        expect(detail.draft.subject).toBe('Third version');
      });

      it('a provider that keeps changing is a retryable error, never an empty draft', async () => {
        const { id, key } = await adopted();
        let round = 0;
        const again = async (): Promise<void> => {
          round += 1;
          afterBodyRead = again;
          await editedElsewhere(key, `Version ${round}`, body(`Version ${round}`));
        };
        afterBodyRead = again;
        const detail = await getJson(app, `/v1/mail/drafts/${id}`);
        afterBodyRead = null;
        expect(detail.status).toBe(502);
        expect((await row(id)).pushedAt).toBeNull();
      });

      it('a body the provider no longer has fails the open instead of storing nothing', async () => {
        const { id, key } = await adopted();
        provider.drafts.delete(key);
        const detail = await getJson(app, `/v1/mail/drafts/${id}`);
        expect(detail.status).toBe(502);
        expect(await row(id)).toMatchObject({ pushedAt: null, bodyText: '' });
      });

      it('fetches a pending body once per version', async () => {
        const { id, key } = await adopted();
        await open(id);
        await open(id);
        await open(id);
        expect(fetchBody).toHaveBeenCalledTimes(1);
        await editedElsewhere(key, 'Second version', body('Second version'));
        await open(id);
        await open(id);
        expect(fetchBody).toHaveBeenCalledTimes(2);
      });

      it('an edit the job sees before sync waits for sync, so its metadata is not stale', async () => {
        const { id, key } = await adopted();
        await open(id);
        const opened = provider.drafts.get(key)!.version;
        clock += 1_000;
        const edited = provider.editElsewhere(key, 'Second version', body('Second version'));
        await runJob({ verify: [id] });
        // Gmail's new version is not linked to a message yet: the same wait, by identity.
        expect((await row(id)).providerVersion).toBe(opened);
        await syncDraft(key);
        await runJob({ verify: [id], reconcile: true });
        expect(await row(id)).toMatchObject({
          providerVersion: edited.version,
          subject: 'Second version',
        });
        expect((await open(id)).body.text).toBe('Second version');
      });

      it('a second draft made before sync takes its metadata and body on open', async () => {
        const { id, key } = await adopted();
        const { draft } = await open(id);
        await command('mail.draft.save', { id, patch: { subject: 'Mine' } }, draft.revision);
        clock += 1_000;
        provider.editElsewhere(key, 'Theirs', body('Theirs'));
        clock += 60_000;
        await runJob({ verify: [id], now: [id] });
        const rows = await handle.db.select().from(drafts).where(eq(drafts.mailboxId, mailbox.id));
        expect(rows).toHaveLength(2);
        const copy = rows.find((entry) => entry.id !== id)!;
        expect(copy.notice).toBe('provider_copy');
        expect((await getJson(app, `/v1/mail/drafts/${copy.id}`)).status).toBe(502);
        await syncDraft(key);
        const detail = await open(copy.id);
        expect(detail.draft.subject).toBe('Theirs');
        expect(detail.body.text).toBe('Theirs');
        expect((await row(id)).subject).toBe('Mine');
      });

      it('an edit elsewhere drops the stored body; a fetch older than the edit stores nothing', async () => {
        const { id, key } = await adopted();
        await prefetch(key);
        const providerMessageId = provider.drafts.get(key)!.messageId;
        const [before] = await handle.db
          .select({ id: messages.id, revision: messages.revision })
          .from(messages)
          .where(eq(messages.providerMessageId, providerMessageId));
        const stored = async () =>
          handle.db
            .select({ text: messageBodies.text })
            .from(messageBodies)
            .where(eq(messageBodies.messageId, before!.id));
        await editedElsewhere(key, 'Second version', body('Second version'));
        await handle.db.transaction((tx) =>
          upsertBodies(tx, mailbox, [
            {
              providerMessageId,
              ...body('First version'),
              messageRevision: before!.revision,
            },
          ]),
        );
        if (kind !== 'gmail') expect(await stored()).toEqual([]);
        expect((await open(id)).body.text).toBe('Second version');
      });

      it('opens an adopted draft with its files and inline images', async () => {
        const logo = file('logo.png', 'logo@cid');
        const report = file('report.pdf');
        const { id } = await adopted({
          html: '<p>With a picture</p><img src="cid:logo@cid">',
          text: 'With a picture',
          files: [logo, report],
        });
        const detail = await open(id);
        expect(detail.body.text).toBe('With a picture');
        expect(detail.body.html).toContain('cid:logo@cid');
        expect(
          detail.draft.attachments
            .map(({ filename, inline, contentId }) => ({ filename, inline, contentId }))
            .sort((a, b) => a.filename.localeCompare(b.filename)),
        ).toEqual([
          { filename: 'logo.png', inline: true, contentId: 'logo@cid' },
          { filename: 'report.pdf', inline: false, contentId: null },
        ]);
      });

      it('opens, edits and saves an adopted draft over the same provider draft', async () => {
        const logo = file('logo.png', 'logo@cid');
        const report = file('report.pdf');
        const { id, key } = await adopted({
          html: '<p>With a picture</p><img src="cid:logo@cid">',
          text: 'With a picture',
          files: [logo, report],
        });
        const { draft } = await open(id);
        await command(
          'mail.draft.save',
          { id, patch: { subject: 'Edited here' }, push: 'now' },
          draft.revision,
        );
        await runJob();
        expect(provider.drafts.size).toBe(1);
        const saved = provider.drafts.get(key)!;
        expect(saved).toMatchObject({ subject: 'Edited here', text: 'With a picture' });
        expect(saved.html).toContain('cid:logo@cid');
        expect(saved.files.map((entry) => entry.filename).sort()).toEqual([
          'logo.png',
          'report.pdf',
        ]);
        expect(await row(id)).toMatchObject({
          providerVersion: saved.version,
          providerSync: 'synced',
        });
      });

      it('a local draft replaced elsewhere opens the new body and files only', async () => {
        const created = (await command('mail.draft.create', {
          id: newId('drf'),
          kind: 'new',
          to: [{ email: 'alice@example.com' }],
        })) as DraftDetail;
        const id = created.draft.id;
        await command(
          'mail.draft.save',
          { id, patch: { subject: 'Mine' }, push: 'now' },
          created.draft.revision,
        );
        await runJob();
        const key = (await row(id)).providerDraftId!;
        await syncDraft(key);
        await prefetch(key);
        const logo = file('new-logo.png', 'new@cid');
        const report = file('new-report.pdf');
        await editedElsewhere(key, 'Replaced elsewhere', {
          html: '<p>Replaced</p><img src="cid:new@cid">',
          text: 'Replaced',
          files: [logo, report],
        });
        const detail = await open(id);
        expect(detail.draft.subject).toBe('Replaced elsewhere');
        expect(detail.body.text).toBe('Replaced');
        expect(detail.body.html).toContain('cid:new@cid');
        expect((await attachmentsOf(id)).map((entry) => entry.filename).sort()).toEqual([
          'new-logo.png',
          'new-report.pdf',
        ]);
        await command(
          'mail.draft.save',
          { id, patch: { subject: 'Edited after' }, push: 'now' },
          detail.draft.revision,
        );
        await runJob();
        expect(provider.drafts.size).toBe(1);
        expect(provider.drafts.get(key)).toMatchObject({
          subject: 'Edited after',
          text: 'Replaced',
        });
      });

      it('a file the provider cannot serve fails the open instead of being left out', async () => {
        const report = file('report.pdf');
        const { id } = await adopted({ files: [report] });
        fetchBlob.mockImplementationOnce(() => Promise.resolve(null));
        const detail = await getJson(app, `/v1/mail/drafts/${id}`);
        expect(detail.status).toBe(502);
        expect(await row(id)).toMatchObject({ pushedAt: null });
        expect((await open(id)).draft.attachments.map((entry) => entry.filename)).toEqual([
          'report.pdf',
        ]);
      });

      it('an inline part that is not an image stays a file the composer can keep', async () => {
        const { id } = await adopted({
          files: [{ ...file('terms.pdf'), contentId: 'terms@cid', inline: true }],
        });
        const detail = await open(id);
        expect(detail.draft.attachments).toMatchObject([
          { filename: 'terms.pdf', inline: false, contentId: null },
        ]);
        await command(
          'mail.draft.save',
          { id, patch: { attachments: detail.draft.attachments } },
          detail.draft.revision,
        );
      });

      it('files replaced by an edit elsewhere do not linger', async () => {
        const first = file('first.pdf');
        const { id, key } = await adopted({ files: [first] });
        await open(id);
        const second = file('second.pdf');
        await editedElsewhere(key, 'Second version', { files: [second] });
        expect((await open(id)).draft.attachments.map((entry) => entry.filename)).toEqual([
          'second.pdf',
        ]);
      });

      it('a draft whose content has not loaded never queues a send', async () => {
        const { id, key } = await adopted();
        const { draft } = await open(id);
        await editedElsewhere(key, 'Second version', body('New remote body'));
        const [pending] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
        expect(pending!.bodyText).toBe('');
        await handle.db
          .update(drafts)
          .set({ addresses: { ...pending!.addresses, to: [{ email: 'a@example.test' }] } })
          .where(eq(drafts.id, id));
        const refused = await send(id, pending!.editedRevision);
        expect(refused).toMatchObject({ status: 'rejected', error: { code: 'revision_mismatch' } });
        const [row] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
        expect(row!.state).toBe('editing');
        expect(draft.editedRevision).toBeLessThan(pending!.editedRevision);
        const opened = await open(id);
        expect(opened.body.text).toBe('New remote body');
        expect(await send(id, opened.draft.editedRevision)).toMatchObject({ status: 'applied' });
      });

      it('detaching an alias leaves a draft with unloaded content pending, unpushed', async () => {
        const { id, key } = await adopted();
        await open(id);
        await editedElsewhere(key, 'Second version', body('New remote body'));
        const aliasId = newId('sas');
        await handle.db.insert(sendAsAliases).values({
          id: aliasId,
          organizationId: mailbox.organizationId,
          mailboxId: mailbox.id,
          address: 'alias@example.test',
        });
        await handle.db.update(drafts).set({ aliasId }).where(eq(drafts.id, id));
        await handle.db.transaction((tx) =>
          detachDrafts(tx, mailbox.organizationId, 'alias', [aliasId], () => undefined),
        );
        const [row] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
        expect(providerContentPending(row!)).toBe(true);
        await runJob();
        expect(provider.drafts.get(key)).toMatchObject({ text: 'New remote body' });
        expect((await open(id)).body.text).toBe('New remote body');
      });

      it('detaching an alias from a pushed draft pushes it again', async () => {
        const { id } = await adopted();
        const { draft } = await open(id);
        await command(
          'mail.draft.save',
          { id, patch: { subject: 'Mine' }, push: 'now' },
          draft.revision,
        );
        await runJob();
        const aliasId = newId('sas');
        await handle.db.insert(sendAsAliases).values({
          id: aliasId,
          organizationId: mailbox.organizationId,
          mailboxId: mailbox.id,
          address: 'alias@example.test',
        });
        await handle.db.update(drafts).set({ aliasId }).where(eq(drafts.id, id));
        const [before] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
        expect(hasUnpushedEdits(before!)).toBe(false);
        await handle.db.transaction((tx) =>
          detachDrafts(tx, mailbox.organizationId, 'alias', [aliasId], () => undefined),
        );
        const [row] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
        expect(row!.aliasId).toBeNull();
        expect(hasUnpushedEdits(row!)).toBe(true);
        expect(providerContentPending(row!)).toBe(false);
      });

      it('a provider ref that is not valid never loads a message', async () => {
        const { id } = await adopted();
        await handle.db
          .update(drafts)
          .set({ providerRef: { provider: kind } })
          .where(eq(drafts.id, id));
        const detail = await getJson(app, `/v1/mail/drafts/${id}`);
        expect(detail.status).toBe(502);
        expect(fetchBody).not.toHaveBeenCalled();
      });

      it('never refetches the stored body of ordinary mail', async () => {
        const stored = message({
          providerMessageId: 'plain-1',
          folders: [{ folderProviderId: 'Drafts', ...(kind === 'imap' ? { uid: '5' } : {}) }],
        });
        const write = (version: string, changed: Partial<typeof stored> = {}) =>
          handle.db.transaction((tx) =>
            upsertMessages(tx, mailbox, [{ ...stored, ...changed, providerVersion: version }]),
          );
        await write('v1');
        await handle.db.transaction((tx) =>
          upsertBodies(tx, mailbox, [{ providerMessageId: 'plain-1', ...body('Kept') }]),
        );
        const [plain] = await handle.db
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.providerMessageId, 'plain-1'));
        await write('v2', { unread: true });
        await write('v3', { starred: true });
        const read = await getJson<{ text: string }>(app, `/v1/mail/messages/${plain!.id}/body`);
        expect(read.body.text).toBe('Kept');
        expect(fetchBody).not.toHaveBeenCalled();
      });
    });
  }
}
