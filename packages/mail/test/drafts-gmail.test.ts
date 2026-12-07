// SPDX-License-Identifier: AGPL-3.0-only

// Drafts end to end on the Gmail fake: the real sync engine, adapter and `mail.drafts` job
// handler. Replies thread, sync links our own drafts (shown once), edits and deletions made in
// Gmail reach the local draft, drafts made in Gmail are adopted, and a lost create receipt
// leaves exactly one draft.
import { loadServerConfig } from '@cophrase/config';
import { CommandResponse, type DraftDetail, type ThreadDetail } from '@cophrase/contracts';
import { jobs, type DatabaseHandle, ensureLocalIdentity, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { buildOutgoingMessage } from '@cophrase/mail-providers';
import { createGmailAdapter } from '@cophrase/mail-providers/gmail';
import { FAKE_ACCESS_TOKEN, GmailFake } from '@cophrase/mail-providers/gmail/fake';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import {
  BlobService,
  FilesystemBlobStore,
  createEventHub,
  createServer,
  type JobContext,
  localServerIdentity,
} from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMailModule } from '../src/module.ts';
import { sanitizerFrom } from '../src/options.ts';
import { createMailbox } from '../src/repository.ts';
import { drafts, messages } from '../src/schema.ts';
import { createMailSync, type MailSync } from '../src/sync/index.ts';
import { DRAFTS_JOB, scheduleMailboxSync } from '../src/sync/schedule.ts';
import { DRIVERS, createMailDatabase, getJson } from './helpers.ts';
import { CAPABILITIES, FakeCredentials } from './sync-helpers.ts';

const MODIFY = 'https://www.googleapis.com/auth/gmail.modify';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`drafts on the Gmail fake (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: GmailFake;
    let sync: MailSync;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let mailboxId: Id<'mbx'>;
    let root: string;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      fake = new GmailFake();
      root = await mkdtemp(join(tmpdir(), 'cophrase-drafts-gmail-'));
      const credentials = new FakeCredentials();
      identity = await ensureLocalIdentity(handle.db);
      sync = createMailSync({
        credentials,
        pollIntervalMs: 60_000,
        adapters: { fetch: fake.fetch, gmail: { sleep: () => Promise.resolve() } },
      });
      const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
      app = await createServer({
        config: serverConfig,
        db: handle.db,
        modules: [
          createMailModule({
            sync,
            sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
            outgoing: createOutgoingSanitizer(),
            blobs: new BlobService({ store: new FilesystemBlobStore({ root }) }),
          }),
        ],
        deployment: 'embedded',
        serverIdentity: localServerIdentity('embedded', {}, identity),
        events: createEventHub({ debounceMs: 1 }),
      });
      mailboxId = await handle.db.transaction(async (tx) => {
        const id = await createMailbox(tx, {
          organizationId: identity.organizationId,
          ownerUserId: identity.userId,
          provider: 'gmail',
          address: fake.address,
          capabilities: CAPABILITIES.gmail,
          authMethod: 'oauth',
        });
        await scheduleMailboxSync(tx, { id, organizationId: identity.organizationId });
        return id;
      });
      credentials.current.set(mailboxId, {
        kind: 'oauth',
        accessToken: FAKE_ACCESS_TOKEN,
        expiresAt: null,
        scope: MODIFY,
      });
    });
    afterEach(async () => {
      await app.close();
      await sync.close();
      await handle.close();
      await rm(root, { recursive: true, force: true });
    });

    async function syncNow() {
      for (let run = 0; run < 50; run += 1) {
        const result = await sync.engine.syncMailbox(handle.db, mailboxId);
        if (result.delayMs !== 0) return;
      }
      throw new Error('sync never idled');
    }

    /** Runs the drafts job handler once, as the runner would (a claimed job with a lease). */
    async function runDraftsJob() {
      const queued = await handle.db
        .select()
        .from(jobs)
        .where(and(eq(jobs.kind, DRAFTS_JOB), eq(jobs.status, 'queued')));
      const payload = queued[0]?.payload ?? { mailboxId };
      await handle.db.delete(jobs).where(eq(jobs.kind, DRAFTS_JOB));
      const [job] = await handle.db
        .insert(jobs)
        .values({
          kind: DRAFTS_JOB,
          payload,
          organizationId: identity.organizationId,
          status: 'running',
          leaseToken: 'lease',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
      const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
      const context: JobContext = {
        db: handle.db,
        job: job!,
        signal: new AbortController().signal,
        log,
        notifyChanges: () => {},
        modules: [],
        runCommand: () => Promise.reject(new Error('no command runner in this test')),
        publish: () => {},
        deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
        now: Date.now,
      };
      await sync.jobs[DRAFTS_JOB]!.handle(context);
      await handle.db.delete(jobs).where(eq(jobs.id, job!.id));
    }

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
        error?: unknown;
      };
      expect(parsed.status, JSON.stringify(parsed.error)).toBe('applied');
      return parsed.result;
    }

    async function draftRows() {
      return handle.db.select().from(drafts).where(eq(drafts.mailboxId, mailboxId));
    }

    async function replyDraft() {
      fake.insertMessage(
        {
          from: { name: 'Alice', email: 'alice@example.com' },
          to: [{ email: fake.address }],
          subject: 'Lunch?',
          date: new Date(Date.now() - 3_600_000),
          text: 'Are you free?',
          messageId: '<lunch@example.com>',
        },
        { labelIds: ['INBOX'] },
      );
      await syncNow();
      const [parent] = await handle.db
        .select()
        .from(messages)
        .where(and(eq(messages.mailboxId, mailboxId), eq(messages.subject, 'Lunch?')));
      const detail = (await command('mail.draft.create', {
        id: newId('drf'),
        kind: 'reply',
        parentMessageId: parent!.id,
      })) as DraftDetail;
      await command(
        'mail.draft.save',
        {
          id: detail.draft.id,
          patch: { body: { doc: null, html: '<p>Yes, at noon.</p>', text: 'Yes, at noon.' } },
          push: 'now',
        },
        detail.draft.revision,
      );
      await runDraftsJob();
      return { draftId: detail.draft.id, parent: parent! };
    }

    it('saves a reply as a Gmail draft in the thread and shows it once after sync', async () => {
      const { draftId, parent } = await replyDraft();
      const [listed] = fake.draftList();
      expect(fake.draftList()).toHaveLength(1);
      expect(listed!.subject).toBe('Re: Lunch?');
      const raw = fake.rawMessage(listed!.messageId);
      expect(raw).toMatch(/In-Reply-To: <lunch@example\.com>/);
      expect(raw).toMatch(/Yes, at noon\./);
      expect(fake.getMessage(listed!.messageId)?.threadId).toBe(parent.providerThreadId);
      const [row] = await draftRows();
      expect(row).toMatchObject({
        id: draftId,
        providerDraftId: listed!.draftId,
        providerSync: 'synced',
      });

      await syncNow();
      await runDraftsJob();
      expect(await draftRows()).toHaveLength(1);
      const thread = await getJson<ThreadDetail>(app, `/v1/mail/threads/${parent.threadId}`);
      expect(thread.body.messages.map((m) => m.id)).toEqual([parent.id]);
    });

    it('takes an edit made in Gmail, and a deletion in Gmail removes the draft', async () => {
      const { draftId } = await replyDraft();
      await syncNow();
      const [listed] = fake.draftList();
      fake.editDraftElsewhere(listed!.draftId, {
        from: { email: fake.address },
        to: [{ email: 'alice@example.com' }],
        subject: 'Re: Lunch? (edited)',
        date: new Date(),
        text: 'Make it one.',
        messageId: (await draftRows())[0]!.rfcMessageId,
      });
      await syncNow();
      await runDraftsJob();
      const [edited] = await draftRows();
      expect(edited).toMatchObject({ id: draftId, subject: 'Re: Lunch? (edited)', pushedAt: null });
      const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${draftId}`);
      expect(detail.status).toBe(200);
      expect(detail.body.body.text).toContain('Make it one.');

      fake.discardDraft(listed!.draftId);
      await syncNow();
      await runDraftsJob();
      expect(await draftRows()).toHaveLength(0);
    });

    it('adopts a draft made in Gmail', async () => {
      const other = createGmailAdapter(
        {
          credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_ACCESS_TOKEN) },
          fetch: fake.fetch,
        },
        { scopes: MODIFY, sleep: () => Promise.resolve() },
      );
      const parts = {
        kind: 'new' as const,
        rfcMessageId: '<from-phone@example.test>',
        from: { email: fake.address },
        replyTo: [],
        to: [{ email: 'bob@example.com' }],
        cc: [],
        bcc: [],
        subject: 'Written on my phone',
        html: '<p>Hi Bob</p>',
        text: 'Hi Bob',
        inReplyTo: null,
        references: [],
        parent: null,
        attachments: [],
      };
      await other.saveDraft!(buildOutgoingMessage(parts));
      await syncNow();
      await runDraftsJob();
      const rows = await draftRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        createdBy: 'provider',
        subject: 'Written on my phone',
        rfcMessageId: '<from-phone@example.test>',
        providerDraftId: fake.draftList()[0]!.draftId,
      });
      const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${rows[0]!.id}`);
      expect(detail.body.body.text).toContain('Hi Bob');
      await syncNow();
      await runDraftsJob();
      expect(await draftRows()).toHaveLength(1);
    });

    it('a lost create receipt leaves exactly one Gmail draft', async () => {
      // The first sync stores the grant's capabilities (`draftSync: provider`), as linking does.
      await syncNow();
      fake.injectFault({
        status: 0,
        after: true,
        match: (request) => request.upload === true && request.path === 'drafts',
      });
      const detail = (await command('mail.draft.create', {
        id: newId('drf'),
        kind: 'new',
        to: [{ email: 'carol@example.com' }],
      })) as DraftDetail;
      await command(
        'mail.draft.save',
        { id: detail.draft.id, patch: { subject: 'Once' }, push: 'now' },
        detail.draft.revision,
      );
      await runDraftsJob();
      expect(fake.draftList()).toHaveLength(1);
      // Sync stores the orphan before the retry: it is linked, never adopted.
      await syncNow();
      await handle.db
        .update(drafts)
        .set({ pushedAt: new Date(Date.now() - 60_000), updatedAt: new Date(Date.now() - 60_000) })
        .where(eq(drafts.id, detail.draft.id));
      await runDraftsJob();
      expect(fake.draftList()).toHaveLength(1);
      const rows = await draftRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        providerDraftId: fake.draftList()[0]!.draftId,
        providerSync: 'synced',
      });
    });
  });
}
