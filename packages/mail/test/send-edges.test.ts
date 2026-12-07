// SPDX-License-Identifier: AGPL-3.0-only

// Send pipeline edges, on PGlite and Postgres: the capability, job scheduling and scheduler
// self-heal, the job runner end to end, attachments through the blob service (and a missing
// one), IMAP's immediate `outcome_unknown`, a Graph draft edited elsewhere before the send, and
// the wait while a draft save run holds the mailbox.
import { enqueueJob, jobs, notifications, userSettings, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import {
  SmtpLoginRejectedError,
  ProviderError,
  REQUESTED_SCOPES,
  type MailAdapter,
  type SendReceipt,
} from '@cophrase/mail-providers';
import { createJobRunner } from '@cophrase/server';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMailbox } from '../src/repository.ts';
import { draftAttachments, drafts, mailboxes, sendAsAliases, signatures } from '../src/schema.ts';
import { buildDraftMessage } from '../src/send/message.ts';
import { createSendJob, resumeSends, runSend, SendLeaseLost } from '../src/send/job.ts';
import { createOutgoingSanitizer } from '@cophrase/sanitize';
import { DRAFTS_JOB, SEND_JOB } from '../src/sync/schedule.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { DRIVERS, createMailDatabase } from './helpers.ts';
import { isSendRequest, sendHarness, type SendHarness } from './send-helpers.ts';
import { ScriptedProvider } from './writeback-fake.ts';

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`send pipeline edges (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: SendHarness;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
    });
    afterEach(async () => {
      await h?.close();
      await handle?.close();
    });

    it('an Outlook reply to a thread in another account carries In-Reply-To and References', async () => {
      h = await sendHarness(handle, 'microsoft');
      // The parent lives in another of the user's mailboxes: its provider IDs mean nothing here.
      const otherMailbox = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: h.identity.organizationId,
          ownerUserId: h.identity.userId,
          provider: 'gmail',
          address: 'me@elsewhere.test',
          capabilities: {
            multiLabel: true,
            categories: false,
            folders: false,
            serverSearch: true,
            write: true,
            send: true,
            draftSync: 'provider',
          },
          authMethod: 'oauth',
          status: 'syncing',
        }),
      );
      const references = ['<root@example.test>', '<plans@example.test>'];
      const id = await h.draft({
        kind: 'reply',
        subject: 'Re: Plans',
        parentMailboxId: otherMailbox,
        parentProviderMessageId: 'gmail-message-1',
        parentProviderThreadId: 'gmail-thread-1',
        inReplyTo: '<plans@example.test>',
        references,
      });
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      await h.run();
      const row = await h.draftRow(id);
      expect(row.state).toBe('sent');
      // Never a createReply on a message ID from the other mailbox.
      expect(h.graph.requests.some((r) => /\/createReply/.test(r.url))).toBe(false);
      expect(h.graph.delivery(row.rfcMessageId)).toMatchObject({
        inReplyTo: '<plans@example.test>',
        references,
      });
      const [copy] = await h.localCopies(row.sentRfcMessageId!);
      expect(copy).toMatchObject({ inReplyTo: '<plans@example.test>' });
      expect(copy?.threadId).toBeTruthy();
    });

    it('reports scheduledSend, schedules the job at send_at and self-heals a lost one', async () => {
      h = await sendHarness(handle, 'gmail');
      const response = await h.app.inject({ method: 'GET', url: '/v1/capabilities' });
      const body = response.json<{ capabilities: Record<string, unknown> }>();
      expect(body.capabilities.scheduledSend).toEqual({
        version: 1,
        whileAppClosed: false,
      });

      const id = await h.draft();
      const at = new Date(h.clock.now + 3_600_000);
      await h.applied('mail.draft.send', { id, sendAt: at.toISOString() });
      const [job] = await handle.db.select().from(jobs).where(eq(jobs.kind, SEND_JOB));
      expect(job?.runAt).toEqual(at);

      await handle.db.delete(jobs).where(eq(jobs.kind, SEND_JOB));
      const kind = createSendJob({
        engine: h.sync.engine,
        notifier: platformNotifier,
        now: () => h.clock.now,
        moduleOptions: () => ({}),
      });
      const orphans = await kind.orphaned(handle.db, new Date(h.clock.now));
      expect(orphans).toEqual([
        {
          key: { field: 'mailboxId', value: h.mailbox.id },
          organizationId: h.identity.organizationId,
          runAt: at,
        },
      ]);
    });

    it('retries a send refused for a credential a re-link replaced', async () => {
      h = await sendHarness(handle, 'microsoft');
      await handle.db
        .update(mailboxes)
        .set({ credentialRef: 'sec_new' })
        .where(eq(mailboxes.id, h.mailbox.id));
      h.credentials.current.set(h.mailbox.id, {
        kind: 'oauth',
        accessToken: 'rejected-token',
        expiresAt: null,
        scope: REQUESTED_SCOPES.microsoft.join(' '),
        generation: 'sec_old',
      });
      await h.sync.engine.dropAdapter(h.mailbox.id);
      const id = await h.draft();
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      const run = await h.run();
      expect(run.paused).toBe(false);
      expect(run.nextAt).not.toBeNull();
      expect(await h.draftRow(id)).toMatchObject({ state: 'queued', lastErrorCode: 'network' });
      expect(h.logs.filter((log) => log.message?.includes('revoked'))).toEqual([]);
    });

    it('sends through the job runner with the module options', async () => {
      h = await sendHarness(handle, 'gmail');
      h.clock.now = Date.now();
      await handle.db.insert(userSettings).values({
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        key: 'compose',
        value: { undoSendSeconds: 0 },
      });
      const id = await h.draft();
      await h.applied('mail.draft.send', { id });
      const runner = createJobRunner({
        db: handle.db,
        jobs: { [SEND_JOB]: h.sync.jobs[SEND_JOB]! },
      });
      await runner.drain();
      expect((await h.draftRow(id)).state).toBe('sent');
      expect(h.deliveries()).toBe(1);
    });

    it('carries attachments from the blob store; a missing blob fails the draft', async () => {
      h = await sendHarness(handle, 'gmail');
      const blob = await h.blobs.put(handle.db, h.identity.organizationId, Buffer.from('notes'), {
        declaredType: 'text/plain',
        createdBy: h.identity.userId,
      });
      const id = await h.draft();
      await handle.db.insert(draftAttachments).values({
        draftId: id,
        position: 0,
        organizationId: h.identity.organizationId,
        blobId: blob.id,
        filename: 'notes.txt',
        mimeType: 'text/plain',
        size: 5,
      });
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      await h.run();
      const sent = await h.draftRow(id);
      expect(sent.state).toBe('sent');
      expect(h.gmail.rawMessage(sent.sentProviderMessageId!)).toContain('notes.txt');

      const broken = await h.draft({ subject: 'Broken' });
      await handle.db.insert(draftAttachments).values({
        draftId: broken,
        position: 0,
        organizationId: h.identity.organizationId,
        blobId: newId('blb'),
        filename: 'gone.txt',
        mimeType: 'text/plain',
        size: 5,
      });
      await h.applied('mail.draft.send', { id: broken });
      h.clock.now += 10_000;
      await h.run();
      expect(await h.draftRow(broken)).toMatchObject({ state: 'failed', failureCode: 'provider' });
      expect(h.deliveries()).toBe(1);
    });

    it('IMAP: a rejected SMTP login holds the queue, tries no further login, and keeps receiving', async () => {
      h = await sendHarness(handle, 'gmail');
      const imapId = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: h.identity.organizationId,
          ownerUserId: h.identity.userId,
          provider: 'imap',
          address: 'me@imap.test',
          capabilities: {
            multiLabel: false,
            categories: false,
            folders: true,
            serverSearch: true,
            write: true,
            send: true,
          },
          authMethod: 'password',
          status: 'ready',
        }),
      );
      let attempts = 0;
      let accept = false;
      const adapter: MailAdapter = {
        ...new ScriptedProvider('folders').adapter(),
        provider: 'imap',
        getMessages: () => Promise.resolve([]),
        send: () => {
          attempts += 1;
          return accept
            ? Promise.resolve({
                providerMessageId: 'sent-1',
                sentAt: new Date(h.clock.now),
              } as SendReceipt)
            : Promise.reject(new SmtpLoginRejectedError('SMTP server rejected the login'));
        },
      };
      const run = (token: string) =>
        runSend(
          handle.db,
          imapId,
          {
            adapterFor: () => Promise.resolve(adapter),
            notifier: platformNotifier,
            now: () => h.clock.now,
            options: () => ({ outgoing: createOutgoingSanitizer(), blobs: h.blobs }),
            random: () => 0.5,
          },
          { lease: { token } },
        );
      const queued = () =>
        h.draft({
          mailboxId: imapId,
          bodyHtml: '',
          state: 'queued',
          sendAt: new Date(h.clock.now),
        });
      const first = await queued();
      const second = await queued();
      expect(await run('smtp-1')).toMatchObject({ paused: true, nextAt: null });
      expect(attempts).toBe(1);
      for (const id of [first, second]) {
        expect(await h.draftRow(id)).toMatchObject({ state: 'queued', failureCode: null });
      }
      const mailbox = async () =>
        (await handle.db.select().from(mailboxes).where(eq(mailboxes.id, imapId)))[0]!;
      const paused = await mailbox();
      expect(paused.status).toBe('ready');
      expect(paused.capabilities).toMatchObject({ send: false, smtpLoginRejected: true });

      // No more logins: not on another run, and nothing re-queues the job.
      expect(await run('smtp-2')).toMatchObject({ paused: true, nextAt: null });
      expect(attempts).toBe(1);
      await resumeSends(handle.db, paused);
      expect(
        await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, SEND_JOB), eq(jobs.status, 'queued'))),
      ).toEqual([]);

      // The login is fixed: both go out.
      const { smtpLoginRejected: _flag, ...fixed } = paused.capabilities;
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...fixed, send: true } })
        .where(eq(mailboxes.id, imapId));
      accept = true;
      await run('smtp-3');
      expect(attempts).toBe(3);
    });

    it('IMAP: a lost SMTP outcome without a Sent copy is outcome_unknown at once', async () => {
      h = await sendHarness(handle, 'gmail');
      const imapId = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: h.identity.organizationId,
          ownerUserId: h.identity.userId,
          provider: 'imap',
          address: 'me@imap.test',
          capabilities: {
            multiLabel: false,
            categories: false,
            folders: true,
            serverSearch: true,
            write: true,
            send: true,
          },
          authMethod: 'password',
          status: 'ready',
        }),
      );
      const sends: string[] = [];
      let found: 'unknown' | SendReceipt = 'unknown';
      const adapter: MailAdapter = {
        ...new ScriptedProvider('folders').adapter(),
        provider: 'imap',
        getMessages: () => Promise.resolve([]),
        send: (message) => {
          sends.push(message.rfcMessageId);
          return Promise.reject(new ProviderError('network', 'connection dropped after DATA'));
        },
        findSent: () => Promise.resolve(found),
      };
      const run = (token: string) =>
        runSend(
          handle.db,
          imapId,
          {
            adapterFor: () => Promise.resolve(adapter),
            notifier: platformNotifier,
            now: () => h.clock.now,
            options: () => ({ outgoing: undefined, blobs: h.blobs }),
            random: () => 0.5,
          },
          { lease: { token } },
        );
      const lost = await h.draft({
        mailboxId: imapId,
        bodyHtml: '',
        state: 'queued',
        sendAt: new Date(h.clock.now),
      });
      // Without an outgoing sanitizer nothing can be built: the draft fails before any send.
      await run('a');
      expect(await h.draftRow(lost)).toMatchObject({ state: 'failed', failureCode: 'provider' });
      expect(sends).toEqual([]);

      const { createOutgoingSanitizer } = await import('@cophrase/sanitize');
      const outgoing = createOutgoingSanitizer();
      const runBuilt = (token: string) =>
        runSend(
          handle.db,
          imapId,
          {
            adapterFor: () => Promise.resolve(adapter),
            notifier: platformNotifier,
            now: () => h.clock.now,
            options: () => ({ outgoing, blobs: h.blobs }),
            random: () => 0.5,
          },
          { lease: { token } },
        );
      const unknown = await h.draft({
        mailboxId: imapId,
        state: 'queued',
        sendAt: new Date(h.clock.now),
      });
      await runBuilt('b');
      expect(sends).toHaveLength(1);
      expect((await h.draftRow(unknown)).state).toBe('sending');
      // A dropped connection may have left the server still working: the first ask waits 90 s.
      h.clock.now += 90_000;
      await runBuilt('c');
      expect(await h.draftRow(unknown)).toMatchObject({
        state: 'failed',
        failureCode: 'outcome_unknown',
      });
      expect(sends).toHaveLength(1);

      // With the Sent copy found it is sent, once. It went from an unverified identity the user
      // defined: never refused for that, and verified once the server accepted it.
      const aliasId = newId('sas');
      await handle.db.insert(sendAsAliases).values({
        id: aliasId,
        organizationId: h.identity.organizationId,
        mailboxId: imapId,
        address: 'alias@imap.test',
        source: 'user',
        verified: false,
      });
      const copy = await h.draft({
        mailboxId: imapId,
        aliasId,
        fromAddress: { email: 'alias@imap.test' },
        state: 'queued',
        sendAt: new Date(h.clock.now),
      });
      await runBuilt('d');
      found = {
        providerMessageId: 'sent-1',
        providerThreadId: 'thread-1',
        rfcMessageId: (await h.draftRow(copy)).rfcMessageId,
        sentAt: new Date(h.clock.now),
      };
      h.clock.now += 90_000;
      await runBuilt('e');
      expect((await h.draftRow(copy)).state).toBe('sent');
      expect(sends).toHaveLength(2);
      const [alias] = await handle.db
        .select()
        .from(sendAsAliases)
        .where(eq(sendAsAliases.id, aliasId));
      expect(alias).toMatchObject({ verified: true, revision: 1 });
      await handle.db.delete(mailboxes).where(eq(mailboxes.id, imapId));
    });

    it('sends from an unverified alias and appends a provider-imported signature as HTML', async () => {
      h = await sendHarness(handle, 'gmail');
      const aliasId = newId('sas');
      await handle.db.insert(sendAsAliases).values({
        id: aliasId,
        organizationId: h.identity.organizationId,
        mailboxId: h.mailbox.id,
        address: h.address,
        source: 'provider',
        verified: false,
      });
      const signatureId = newId('sig');
      await handle.db.insert(signatures).values({
        id: signatureId,
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        name: 'Imported',
        // Imported from the provider: sanitized HTML and no editor document.
        doc: null,
        html: '<p>Imported <b>signature</b></p>',
        revision: 1,
      });
      const id = await h.draft({ aliasId, signatureId });
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      await h.run();
      const row = await h.draftRow(id);
      expect(row.state).toBe('sent');
      expect(h.gmail.rawMessage(row.sentProviderMessageId!)).toContain('Imported');
      // Only IMAP identities are verified by an accepted send.
      const [alias] = await handle.db
        .select()
        .from(sendAsAliases)
        .where(eq(sendAsAliases.id, aliasId));
      expect(alias?.verified).toBe(false);
    });

    it('Graph: a provider draft edited elsewhere is kept; ours goes out as a new draft', async () => {
      h = await sendHarness(handle, 'microsoft');
      const id = await h.draft();
      const [mailbox] = await handle.db
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.id, h.mailbox.id));
      const adapter = await h.sync.engine.adapterFor(handle.db, mailbox!);
      const message = await buildDraftMessage(
        handle.db,
        {
          options: {
            outgoing: (await import('@cophrase/sanitize')).createOutgoingSanitizer(),
            blobs: h.blobs,
          },
        },
        await h.draftRow(id),
        mailbox!,
      );
      const saved = await adapter.saveDraft!(message);
      // Linked, then edited locally since (revision 2 unpushed) and elsewhere at the provider.
      await handle.db
        .update(drafts)
        .set({
          providerDraftId: saved.ref.provider === 'microsoft' ? saved.ref.id : null,
          providerRef: saved.ref,
          providerVersion: saved.version,
          pushedRevision: 1,
          revision: 2,
          subject: 'Plans (ours)',
        })
        .where(eq(drafts.id, id));
      h.graph.editDraftElsewhere(saved.ref.provider === 'microsoft' ? saved.ref.id : '', {
        subject: 'Theirs',
      });
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      await h.run();
      const row = await h.draftRow(id);
      expect(row.state).toBe('sent');
      expect(h.deliveries()).toBe(1);
      const theirs = h.graph.draftList().find((d) => d.subject === 'Theirs');
      expect(theirs).toBeDefined();
      // The provider's version is kept as a draft of its own, with the "kept as a copy" notice.
      const [copy] = await handle.db
        .select()
        .from(drafts)
        .where(and(eq(drafts.mailboxId, h.mailbox.id), eq(drafts.notice, 'provider_copy')));
      expect(copy).toMatchObject({ state: 'editing', createdBy: 'provider' });
      expect(copy?.rfcMessageId).toBe(theirs!.rfcMessageId);
      // Ours went out under a new Message-ID; the kept copy keeps the old one.
      const before = (await h.draftRow(id)).rfcMessageId;
      expect(row.sentRfcMessageId).not.toBe(theirs!.rfcMessageId);
      expect(before).not.toBe(theirs!.rfcMessageId);
      expect(row.providerDraftId).not.toBe(saved.ref.provider === 'microsoft' ? saved.ref.id : '');
    });

    for (const provider of ['gmail', 'microsoft'] as const) {
      it(`${provider}: an up-to-date send refuses a draft edited elsewhere, sending nothing`, async () => {
        h = await sendHarness(handle, provider);
        const id = await h.draft();
        const [mailbox] = await handle.db
          .select()
          .from(mailboxes)
          .where(eq(mailboxes.id, h.mailbox.id));
        const adapter = await h.sync.engine.adapterFor(handle.db, mailbox!);
        const message = await buildDraftMessage(
          handle.db,
          { options: { outgoing: createOutgoingSanitizer(), blobs: h.blobs } },
          await h.draftRow(id),
          mailbox!,
        );
        const saved = await adapter.saveDraft!(message);
        if (saved.ref.provider === 'gmail') {
          h.gmail.editDraftElsewhere(saved.ref.draftId, {
            from: { email: h.address },
            to: [{ email: 'bob@example.test' }],
            subject: 'Theirs',
            date: new Date(h.clock.now),
            text: 'Edited in the web UI',
          });
        } else if (saved.ref.provider === 'microsoft') {
          h.graph.editDraftElsewhere(saved.ref.id, { subject: 'Theirs' });
        }
        await expect(
          adapter.send!(message, { draft: saved.ref, upToDate: true }),
        ).rejects.toMatchObject({ name: 'DraftConflictError' });
        expect(h.deliveries()).toBe(0);
      });
    }

    it('checks a real job lease before the provider call and at the commit', async () => {
      h = await sendHarness(handle, 'gmail');
      const id = await h.draft();
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      const jobId = await enqueueJob(handle.db, {
        kind: SEND_JOB,
        payload: { mailboxId: h.mailbox.id },
        organizationId: h.identity.organizationId,
      });
      const lease = (token: string) =>
        handle.db
          .update(jobs)
          .set({
            status: 'running',
            leaseToken: token,
            leaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(jobs.id, jobId));
      const run = (token: string, afterAccepted?: () => Promise<void>) =>
        runSend(
          handle.db,
          h.mailbox.id,
          {
            adapterFor: (db, row) => h.sync.engine.adapterFor(db, row),
            notifier: platformNotifier,
            now: () => h.clock.now,
            options: () => ({ outgoing: createOutgoingSanitizer(), blobs: h.blobs }),
            random: () => 0.5,
            ...(afterAccepted ? { hooks: { afterAccepted } } : {}),
          },
          { lease: { jobId, token } },
        );
      // Not our lease: nothing is claimed or sent.
      await lease('someone-else');
      await expect(run('ours')).rejects.toBeInstanceOf(SendLeaseLost);
      expect((await h.draftRow(id)).state).toBe('queued');
      expect(h.deliveries()).toBe(0);

      // The lease moves to another claim while the provider holds the message: no commit.
      await lease('ours');
      await expect(run('ours', () => lease('next').then(() => undefined))).rejects.toBeInstanceOf(
        SendLeaseLost,
      );
      expect(h.deliveries()).toBe(1);
      expect((await h.draftRow(id)).state).toBe('sending');
      // The next claim recovers it after lease + grace, without a second send.
      h.clock.now += 90_000;
      await run('next');
      expect((await h.draftRow(id)).state).toBe('sent');
      expect(h.deliveries()).toBe(1);
    });

    it('resumes a paused queue at its next due send, never earlier', async () => {
      h = await sendHarness(handle, 'gmail');
      const id = await h.draft();
      const at = new Date(h.clock.now + 3 * 3_600_000);
      await h.applied('mail.draft.send', { id, sendAt: at.toISOString() });
      await handle.db.delete(jobs).where(eq(jobs.kind, SEND_JOB));
      const [mailbox] = await handle.db
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.id, h.mailbox.id));
      await resumeSends(handle.db, mailbox!);
      const [job] = await handle.db.select().from(jobs).where(eq(jobs.kind, SEND_JOB));
      expect(job?.runAt).toEqual(at);
    });

    it('fails a draft whose message keeps failing to build for unexpected reasons', async () => {
      h = await sendHarness(handle, 'gmail');
      const id = await h.draft();
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      const broken = {
        sanitize: () => {
          throw new Error('sanitizer bug');
        },
      };
      for (let i = 0; i < 3; i += 1) {
        await runSend(
          handle.db,
          h.mailbox.id,
          {
            adapterFor: (db, row) => h.sync.engine.adapterFor(db, row),
            notifier: platformNotifier,
            now: () => h.clock.now,
            options: () => ({ outgoing: broken, blobs: h.blobs }),
            random: () => 0.5,
          },
          { lease: { token: `t${i}` } },
        );
        h.clock.now += 10 * 60_000;
      }
      expect(await h.draftRow(id)).toMatchObject({ state: 'failed', failureCode: 'provider' });
      expect(h.deliveries()).toBe(0);
    });

    it('waits while a draft save run holds the mailbox', async () => {
      h = await sendHarness(handle, 'gmail');
      const id = await h.draft();
      await h.applied('mail.draft.send', { id });
      h.clock.now += 10_000;
      const jobId = await enqueueJob(handle.db, {
        kind: DRAFTS_JOB,
        payload: { mailboxId: h.mailbox.id },
        organizationId: h.identity.organizationId,
      });
      await handle.db
        .update(jobs)
        .set({
          status: 'running',
          leaseToken: 'drafts',
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .where(eq(jobs.id, jobId));
      const waited = await h.run();
      expect(waited.nextAt?.getTime()).toBe(h.clock.now + 1000);
      expect((await h.draftRow(id)).state).toBe('queued');
      expect(h.deliveries()).toBe(0);

      await handle.db.delete(jobs).where(and(eq(jobs.id, jobId)));
      await h.run();
      expect((await h.draftRow(id)).state).toBe('sent');
      // No notification on success.
      expect(await handle.db.select().from(notifications)).toHaveLength(0);
      expect(isSendRequest('x', {})).toBe(false);
    });
  });
}
