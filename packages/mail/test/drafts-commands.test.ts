// SPDX-License-Identifier: AGPL-3.0-only

// Draft commands and the draft route: server-built replies and forwards, revision checks and
// the save rules, attachments and their limits, discard, and linked drafts in thread detail.
import { CommandResponse, Draft, DraftDetail, type ThreadDetail } from '@cophrase/contracts';
import { jobs, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import { BlobService, FilesystemBlobStore } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sanitizerFrom } from '../src/options.ts';
import { upsertMessages, type MailboxRef } from '../src/repository.ts';
import {
  draftAttachments,
  drafts,
  mailboxPreferences,
  mailboxes,
  messages,
  sendAsAliases,
} from '../src/schema.ts';
import { DRAFTS_JOB } from '../src/sync/schedule.ts';
import {
  DRIVERS,
  addMailbox,
  allChanges,
  attachment,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

const SELF = 'me@example.test';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`draft commands on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let mailbox: MailboxRef;
    let blobs: BlobService;
    let root: string;
    let salesAlias: Id<'sas'>;
    const fetchBlob = vi.fn(() => Promise.resolve(new Uint8Array([7, 7, 7, 7])));

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      root = await mkdtemp(join(tmpdir(), 'cophrase-drafts-'));
      blobs = new BlobService({ store: new FilesystemBlobStore({ root }) });
      ({ app, identity } = await createMailApp(handle, {
        sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
        outgoing: createOutgoingSanitizer(),
        blobs,
        fetchBlob,
      }));
      mailbox = await addMailbox(handle, identity, { address: SELF });
      await handle.db
        .update(mailboxes)
        .set({
          displayName: 'Me Example',
          capabilities: sql`${mailboxes.capabilities} || '{"draftSync":"provider"}'::jsonb`,
        })
        .where(eq(mailboxes.id, mailbox.id));
      const inserted = await handle.db
        .insert(sendAsAliases)
        .values([
          {
            organizationId: identity.organizationId,
            mailboxId: mailbox.id,
            address: SELF,
            isPrimary: true,
            isDefault: true,
          },
          {
            organizationId: identity.organizationId,
            mailboxId: mailbox.id,
            address: 'sales@example.test',
            displayName: 'Sales',
          },
        ])
        .returning({ id: sendAsAliases.id, address: sendAsAliases.address });
      salesAlias = inserted.find((row) => row.address === 'sales@example.test')!.id;
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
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
      return CommandResponse.parse(response.json()) as {
        status: 'applied' | 'rejected';
        result?: unknown;
        error?: { code: string; message: string; details?: Record<string, unknown> };
      };
    }

    async function create(payload: Record<string, unknown>): Promise<DraftDetail> {
      const response = await command('mail.draft.create', { id: newId('drf'), ...payload });
      expect(response.status, JSON.stringify(response.error)).toBe('applied');
      return DraftDetail.parse(response.result);
    }

    async function store(fixture: Parameters<typeof message>[0]) {
      const provider = message(fixture);
      const result = await handle.db.transaction((tx) => upsertMessages(tx, mailbox, [provider]));
      return result.messageIds.get(provider.providerMessageId)!;
    }

    async function row(id: Id<'drf'>) {
      const [found] = await handle.db.select().from(drafts).where(eq(drafts.id, id));
      return found;
    }

    async function queuedJob() {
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

    async function blob(bytes: Uint8Array, type: string) {
      return blobs.put(handle.db, identity.organizationId, bytes, {
        declaredType: type,
        createdBy: identity.userId,
      });
    }

    it('builds a reply: Reply-To, own aliases removed, From the addressed alias, threading headers', async () => {
      const references = Array.from({ length: 45 }, (_, i) => `<ref${i}@example.com>`);
      const parentId = await store({
        providerMessageId: 'reply-parent',
        providerThreadId: 'reply-thread',
        from: { name: 'Alice', email: 'alice@example.com' },
        replyTo: [{ email: 'list@example.com' }],
        to: [{ email: 'SALES@example.test' }, { email: 'bob@example.com' }],
        cc: [{ email: SELF }, { email: 'carol@example.com' }],
        subject: 'RE: Plans',
        references,
      });
      const { draft, body } = await create({ kind: 'reply', parentMessageId: parentId });
      expect(draft).toMatchObject({
        kind: 'reply',
        to: [{ email: 'list@example.com' }],
        cc: [],
        subject: 'RE: Plans',
        aliasId: salesAlias,
        from: { email: 'sales@example.test', name: 'Sales' },
        parent: {
          mailboxId: mailbox.id,
          providerMessageId: 'reply-parent',
          providerThreadId: 'reply-thread',
        },
        quote: { mode: 'collapsed' },
        state: 'editing',
        providerSync: 'pending',
        revision: 1,
      });
      const [parentRow] = await handle.db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.id, parentId));
      expect(draft.threadId).toBe(parentRow!.threadId);
      expect(body).toEqual({ doc: null, html: '', text: '' });
      const stored = await row(draft.id);
      expect(stored!.inReplyTo).toBe('<reply-parent@example.com>');
      expect(stored!.references).toHaveLength(40);
      expect(stored!.references.slice(0, 20)).toEqual(references.slice(0, 20));
      expect(stored!.references.at(-1)).toBe('<reply-parent@example.com>');
      expect(stored!.rfcMessageId).toMatch(/^<[0-9a-f-]+@example\.test>$/);
      // The provider save is scheduled, debounced.
      const job = await queuedJob();
      expect(job).toBeDefined();
    });

    it('reply all copies To and Cc minus own addresses; replies to own mail go to its To', async () => {
      const parentId = await store({
        from: { email: 'alice@example.com' },
        to: [{ email: SELF }, { email: 'bob@example.com' }],
        cc: [{ email: 'carol@example.com' }, { email: 'ALICE@example.com' }],
        subject: 'Fwd: Budget',
      });
      const all = await create({ kind: 'reply_all', parentMessageId: parentId });
      expect(all.draft.to).toEqual([{ email: 'alice@example.com' }]);
      expect(all.draft.cc).toEqual([{ email: 'bob@example.com' }, { email: 'carol@example.com' }]);
      expect(all.draft.subject).toBe('Re: Fwd: Budget');
      // Addressed to the primary address only: the provider default (primary) sends.
      expect(all.draft.from).toEqual({ email: SELF, name: 'Me Example' });

      const ownId = await store({
        from: { email: SELF },
        to: [{ email: 'dave@example.com' }],
        cc: [{ email: 'erin@example.com' }],
        subject: 'Hello',
      });
      const own = await create({ kind: 'reply_all', parentMessageId: ownId });
      expect(own.draft.to).toEqual([{ email: 'dave@example.com' }]);
      expect(own.draft.cc).toEqual([{ email: 'erin@example.com' }]);
    });

    it('forwards copy the original files into owned blobs, without inline parts', async () => {
      const parentId = await store({
        subject: 'Report',
        attachments: [
          attachment({ providerRef: 'fwd-file', filename: 'report.pdf' }),
          attachment({
            providerRef: 'fwd-logo',
            filename: 'logo.png',
            mimeType: 'image/png',
            contentId: '<logo@x>',
            inline: true,
          }),
        ],
      });
      fetchBlob.mockClear();
      const { draft } = await create({ kind: 'forward', parentMessageId: parentId });
      expect(draft.subject).toBe('Fwd: Report');
      expect(draft.to).toEqual([]);
      expect(draft.attachments).toHaveLength(1);
      expect(draft.attachments[0]).toMatchObject({
        filename: 'report.pdf',
        size: 4,
        inline: false,
      });
      expect(fetchBlob).toHaveBeenCalledTimes(1);
      const owned = await blobs.find(
        handle.db,
        identity.organizationId,
        draft.attachments[0]!.blobId,
      );
      expect(owned?.kind).toBe('owned');
    });

    it('new mail uses the default mailbox, its preferred alias and the initial recipients', async () => {
      await handle.db.insert(mailboxPreferences).values({
        userId: identity.userId,
        mailboxId: mailbox.id,
        organizationId: identity.organizationId,
        defaultSendAsAliasId: salesAlias,
      });
      const { draft } = await create({ kind: 'new', to: [{ email: 'zoe@example.com' }] });
      expect(draft).toMatchObject({
        mailboxId: mailbox.id,
        aliasId: salesAlias,
        to: [{ email: 'zoe@example.com' }],
        parent: null,
        quote: null,
        threadId: null,
      });
      await handle.db
        .delete(mailboxPreferences)
        .where(eq(mailboxPreferences.userId, identity.userId));
      const taken = await command('mail.draft.create', { id: draft.id, kind: 'new' });
      expect(taken.error?.code).toBe('conflict');
    });

    it('sends only as verified provider aliases or user-defined identities', async () => {
      const [unverified, identityAlias] = await handle.db
        .insert(sendAsAliases)
        .values([
          {
            organizationId: identity.organizationId,
            mailboxId: mailbox.id,
            address: 'pending@example.test',
            verified: false,
          },
          {
            organizationId: identity.organizationId,
            mailboxId: mailbox.id,
            address: 'imap-id@example.test',
            verified: false,
            source: 'user',
          },
        ])
        .returning({ id: sendAsAliases.id });
      const refused = await command('mail.draft.create', {
        id: newId('drf'),
        kind: 'new',
        aliasId: unverified!.id,
      });
      expect(refused.error?.code).toBe('not_found');
      const { draft } = await create({ kind: 'new', aliasId: identityAlias!.id });
      expect(draft.from?.email).toBe('imap-id@example.test');
      const patched = await command(
        'mail.draft.save',
        { id: draft.id, patch: { aliasId: unverified!.id } },
        draft.revision,
      );
      expect(patched.error?.code).toBe('not_found');
      await handle.db
        .delete(sendAsAliases)
        .where(
          and(
            eq(sendAsAliases.mailboxId, mailbox.id),
            sql`${sendAsAliases.id} in (${unverified!.id}, ${identityAlias!.id})`,
          ),
        );
    });

    it('save checks the revision and returns the current row on a stale one', async () => {
      const { draft } = await create({ kind: 'new' });
      const missing = await command('mail.draft.save', { id: draft.id, patch: { subject: 'x' } });
      expect(missing.error?.code).toBe('bad_request');
      const saved = await command(
        'mail.draft.save',
        {
          id: draft.id,
          patch: {
            subject: 'Hello',
            body: { doc: { type: 'doc' }, html: '<p>Hi</p>', text: ' Hi \n there ' },
          },
        },
        1,
      );
      expect(saved.status).toBe('applied');
      expect(Draft.parse(saved.result)).toMatchObject({
        subject: 'Hello',
        snippet: 'Hi there',
        revision: 2,
      });
      // A second client still on revision 1.
      const stale = await command(
        'mail.draft.save',
        { id: draft.id, patch: { subject: 'Mine' } },
        1,
      );
      expect(stale.error?.code).toBe('revision_mismatch');
      expect(Draft.parse(stale.error?.details?.current)).toMatchObject({
        subject: 'Hello',
        revision: 2,
      });
      const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${draft.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.body).toEqual({
        doc: { type: 'doc' },
        html: '<p>Hi</p>',
        text: ' Hi \n there ',
      });
    });

    it('a save unsends a queued draft and clears a failure; an empty save changes nothing', async () => {
      const { draft } = await create({ kind: 'new' });
      await handle.db
        .update(drafts)
        .set({ state: 'queued', sendAt: new Date(Date.now() + 10_000) })
        .where(eq(drafts.id, draft.id));
      // Closing the composer of a queued draft must not unsend it.
      const closed = await command('mail.draft.save', { id: draft.id, patch: {}, push: 'now' }, 1);
      expect(Draft.parse(closed.result)).toMatchObject({ state: 'queued', revision: 1 });
      const edited = await command(
        'mail.draft.save',
        { id: draft.id, patch: { subject: 'Edit' } },
        1,
      );
      expect(Draft.parse(edited.result)).toMatchObject({ state: 'editing', sendAt: null });
      await handle.db
        .update(drafts)
        .set({ state: 'failed', failureCode: 'provider', failedAt: new Date() })
        .where(eq(drafts.id, draft.id));
      const retried = await command(
        'mail.draft.save',
        { id: draft.id, patch: { subject: 'Again' } },
        2,
      );
      expect(Draft.parse(retried.result)).toMatchObject({ state: 'editing', failure: null });
      await handle.db
        .update(drafts)
        .set({ state: 'sending', sendAt: new Date() })
        .where(eq(drafts.id, draft.id));
      const sending = await command(
        'mail.draft.save',
        { id: draft.id, patch: { subject: 'No' } },
        3,
      );
      expect(sending.error?.code).toBe('conflict');
    });

    it('push now queues an immediate provider save carrying the draft', async () => {
      const { draft } = await create({ kind: 'new' });
      await handle.db.delete(jobs).where(eq(jobs.kind, DRAFTS_JOB));
      await command(
        'mail.draft.save',
        { id: draft.id, patch: { subject: 'Close' }, push: 'now' },
        1,
      );
      const job = await queuedJob();
      expect((job!.payload as { now?: string[] }).now).toEqual([draft.id]);
      expect(job!.runAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('stores attachments from owned blobs and refuses bad ones', async () => {
      const { draft } = await create({ kind: 'new' });
      const file = await blob(new Uint8Array(100).fill(1), 'application/pdf');
      const image = await blob(PNG, 'image/png');
      const base = {
        filename: 'a.pdf',
        mimeType: 'application/pdf',
        size: 1,
        inline: false,
        contentId: null,
      };
      const ok = await command(
        'mail.draft.save',
        {
          id: draft.id,
          patch: {
            attachments: [
              { ...base, blobId: file.id },
              {
                ...base,
                blobId: image.id,
                filename: 'i.png',
                mimeType: 'image/png',
                inline: true,
                contentId: 'img@x',
              },
            ],
          },
        },
        1,
      );
      expect(ok.status, JSON.stringify(ok.error)).toBe('applied');
      // The stored size wins over the client's.
      expect(Draft.parse(ok.result).attachments.map((a) => a.size)).toEqual([100, PNG.byteLength]);
      const unknown = await command(
        'mail.draft.save',
        { id: draft.id, patch: { attachments: [{ ...base, blobId: newId('blb') }] } },
        2,
      );
      expect(unknown.error?.code).toBe('not_found');
      const notImage = await command(
        'mail.draft.save',
        {
          id: draft.id,
          patch: { attachments: [{ ...base, blobId: file.id, inline: true, contentId: 'f@x' }] },
        },
        2,
      );
      expect(notImage.error?.code).toBe('bad_request');
    });

    it('refuses to attach another member’s blob, which would let the draft read it', async () => {
      const { draft } = await create({ kind: 'new' });
      // Uploaded by someone else in the workspace; only its id is known.
      const foreign = await blobs.put(
        handle.db,
        identity.organizationId,
        new Uint8Array([7, 7, 7]),
        {
          declaredType: 'application/octet-stream',
          createdBy: newId('usr'),
        },
      );
      const attempt = await command(
        'mail.draft.save',
        {
          id: draft.id,
          patch: {
            attachments: [
              {
                blobId: foreign.id,
                filename: 'x.bin',
                mimeType: 'application/octet-stream',
                size: 1,
                inline: false,
                contentId: null,
              },
            ],
          },
        },
        1,
      );
      expect(attempt.error).toMatchObject({
        code: 'not_found',
        details: { missing: [foreign.id] },
      });
    });

    it('never lets a save grow attachments past the message limit, repeated blobs included', async () => {
      await handle.db
        .update(mailboxes)
        .set({
          capabilities: sql`${mailboxes.capabilities} || '{"maxAttachmentBytes":250}'::jsonb`,
        })
        .where(eq(mailboxes.id, mailbox.id));
      try {
        const { draft } = await create({ kind: 'new' });
        const file = await blob(new Uint8Array(100).fill(2), 'application/pdf');
        const entry = {
          blobId: file.id,
          filename: 'a.pdf',
          mimeType: 'application/pdf',
          size: 100,
          inline: false,
          contentId: null,
        };
        const twice = await command(
          'mail.draft.save',
          { id: draft.id, patch: { attachments: [entry, entry] } },
          1,
        );
        expect(twice.error?.code).toBe('bad_request');
        const repeated = await command(
          'mail.draft.save',
          { id: draft.id, patch: { attachments: [entry, entry, entry, entry, entry] } },
          1,
        );
        expect(repeated.error?.code).toBe('bad_request');
        const big = await blob(new Uint8Array(300).fill(3), 'application/pdf');
        const over = await command(
          'mail.draft.save',
          { id: draft.id, patch: { attachments: [{ ...entry, blobId: big.id }] } },
          1,
        );
        expect(over.error).toMatchObject({ code: 'bad_request', details: { reason: 'too_large' } });
        expect(
          await handle.db
            .select()
            .from(draftAttachments)
            .where(eq(draftAttachments.draftId, draft.id)),
        ).toEqual([]);
      } finally {
        await handle.db
          .update(mailboxes)
          .set({ capabilities: sql`${mailboxes.capabilities} - 'maxAttachmentBytes'` })
          .where(eq(mailboxes.id, mailbox.id));
      }
    });

    it('discard removes a never-saved draft at once and keeps a provider-linked one for the job', async () => {
      const local = await create({ kind: 'new' });
      const linked = await create({ kind: 'new' });
      await handle.db
        .update(drafts)
        .set({
          providerDraftId: 'r-1',
          providerRef: { provider: 'gmail', draftId: 'r-1', messageId: 'm-1' },
        })
        .where(eq(drafts.id, linked.draft.id));
      expect((await command('mail.draft.discard', { id: local.draft.id })).status).toBe('applied');
      expect(await row(local.draft.id)).toBeUndefined();
      expect((await command('mail.draft.discard', { id: linked.draft.id })).status).toBe('applied');
      expect((await row(linked.draft.id))!.discardedAt).not.toBeNull();
      const changes = await allChanges(app);
      const deletes = changes.filter(
        (change) => change.entity === 'draft' && change.op === 'delete',
      );
      expect(deletes.map((change) => change.entityId)).toEqual(
        expect.arrayContaining([local.draft.id, linked.draft.id]),
      );
      const detail = await getJson(app, `/v1/mail/drafts/${linked.draft.id}`);
      expect(detail.status).toBe(404);
      expect((await command('mail.draft.discard', { id: linked.draft.id })).error?.code).toBe(
        'not_found',
      );
    });

    it('keeps drafts private to their author', async () => {
      const { draft } = await create({ kind: 'new' });
      const other = await otherIdentity(handle);
      const { app: otherApp } = await createMailApp(handle, {}, other);
      try {
        expect((await getJson(otherApp, `/v1/mail/drafts/${draft.id}`)).status).toBe(404);
      } finally {
        await otherApp.close();
      }
    });

    it('thread detail shows a linked provider draft once, as the draft', async () => {
      const parentId = await store({
        providerMessageId: 'td-parent',
        providerThreadId: 'td-thread',
      });
      const { draft } = await create({ kind: 'reply', parentMessageId: parentId });
      await store({
        providerMessageId: 'td-draft-1',
        providerThreadId: 'td-thread',
        draft: true,
        folders: ['DRAFT'],
      });
      await store({
        providerMessageId: 'td-other-draft',
        providerThreadId: 'td-thread',
        draft: true,
        folders: ['DRAFT'],
      });
      await handle.db
        .update(drafts)
        .set({ providerDraftId: 'r-td', providerMessageIds: ['td-draft-1'] })
        .where(eq(drafts.id, draft.id));
      const detail = await getJson<ThreadDetail>(app, `/v1/mail/threads/${draft.threadId}`);
      const ids = await handle.db
        .select({ id: messages.id, providerMessageId: messages.providerMessageId })
        .from(messages)
        .where(eq(messages.threadId, draft.threadId!));
      const shown = detail.body.messages.map(
        (entry) => ids.find((m) => m.id === entry.id)?.providerMessageId,
      );
      expect(shown).toEqual(expect.arrayContaining(['td-parent', 'td-other-draft']));
      expect(shown).not.toContain('td-draft-1');
      // A draft no local draft links (made in another mail app) stays, flagged as a draft so
      // clients show it as one rather than as sent mail.
      const flagged = detail.body.messages.map((entry, i) => [shown[i], entry.draft]);
      expect(flagged).toEqual(
        expect.arrayContaining([
          ['td-parent', false],
          ['td-other-draft', true],
        ]),
      );
    });

    it('thread detail hides the IMAP Drafts copy (`<id>#draft`) of a linked draft', async () => {
      const parentId = await store({
        providerMessageId: '<td-imap-parent@example.com>',
        providerThreadId: 'td-imap-thread',
      });
      const { draft } = await create({ kind: 'reply', parentMessageId: parentId });
      await store({
        providerMessageId: '<td-imap-draft@example.com>#draft',
        providerThreadId: 'td-imap-thread',
        draft: true,
        folders: ['DRAFT'],
      });
      // IMAP links a draft by its Message-ID, without remembered message ids.
      await handle.db
        .update(drafts)
        .set({ providerDraftId: '<td-imap-draft@example.com>', providerMessageIds: [] })
        .where(eq(drafts.id, draft.id));
      const detail = await getJson<ThreadDetail>(app, `/v1/mail/threads/${draft.threadId}`);
      const ids = await handle.db
        .select({ id: messages.id, providerMessageId: messages.providerMessageId })
        .from(messages)
        .where(eq(messages.threadId, draft.threadId!));
      const shown = detail.body.messages.map(
        (entry) => ids.find((m) => m.id === entry.id)?.providerMessageId,
      );
      expect(shown).toEqual(['<td-imap-parent@example.com>']);
    });
  });
}
