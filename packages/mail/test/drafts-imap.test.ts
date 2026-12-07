// SPDX-License-Identifier: AGPL-3.0-only

// IMAP drafts and sending end to end on Greenmail: the drafts job pushes through the real IMAP
// adapter (APPEND, then the previous UID's removal), sync links the Drafts copy by Message-ID
// without churn, a draft made elsewhere is adopted, and the send job submits over SMTP, stores
// one Sent copy, verifies the user identity it was sent from, and the Drafts copy is deleted.
import { CommandResponse, type Draft, type DraftDetail } from '@cophrase/contracts';
import { jobs, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { buildRawMessage } from '@cophrase/mail-providers';
import {
  createImapAdapter,
  type ImapComposeHooks,
  type ImapMailAdapter,
} from '@cophrase/mail-providers/imap';
import {
  GreenmailDriver,
  greenmailEnabled,
  startGreenmail,
  type Greenmail,
} from '@cophrase/mail-providers/imap/testing';
import { startScriptedSmtpServer } from '@cophrase/mail-providers/imap/testing/smtp-server';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import { BlobService, FilesystemBlobStore } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDrafts } from '../src/drafts/job.ts';
import type { PushContext } from '../src/drafts/provider-save.ts';
import { draftsPayload } from '../src/drafts/rows.ts';
import { onDraftMessage } from '../src/hooks.ts';
import { sanitizerFrom, type MailModuleOptions } from '../src/options.ts';
import {
  deleteMessages,
  upsertFolders,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import { drafts, mailboxes, sendAsAliases } from '../src/schema.ts';
import { runSend } from '../src/send/job.ts';
import { platformNotifier } from '../src/writeback/notify.ts';
import { loadMailbox } from '../src/sync/engine.ts';
import { DRAFTS_JOB } from '../src/sync/schedule.ts';
import { DRIVERS, addMailbox, createMailApp, createMailDatabase, getJson } from './helpers.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

describe.runIf(greenmailEnabled())('IMAP drafts on Greenmail', () => {
  let server: Greenmail;

  beforeAll(async () => {
    server = await startGreenmail();
  });
  afterAll(async () => {
    await server?.stop();
  });

  for (const driver of DRIVERS) {
    describe.skipIf(!driver.enabled)(driver.name, () => {
      let handle: DatabaseHandle;
      let app: FastifyInstance;
      let identity: LocalIdentity;
      let mailbox: MailboxRef;
      let adapter: ImapMailAdapter;
      let greenmail: GreenmailDriver;
      let options: MailModuleOptions;
      let root: string;
      let clock = Date.UTC(2026, 10, 4, 12);
      const extra: ImapMailAdapter[] = [];

      /** An IMAP adapter on Greenmail; SMTP goes to `smtpPort()` (read at every send). */
      function makeAdapter(
        settings: { smtpPort?: () => number; composeHooks?: ImapComposeHooks } = {},
      ): ImapMailAdapter {
        const port = settings.smtpPort ?? (() => server.smtpPort);
        const created = createImapAdapter(
          {
            credentials: {
              kind: 'password',
              username: server.user,
              getPassword: () => Promise.resolve(server.password),
              imap: { host: server.host, port: server.imapPort, security: 'tls' },
            },
          },
          {
            // Greenmail's self-signed test certificates (IMAP and SMTP).
            tls: { rejectUnauthorized: false },
            smtp: {
              credentials: () =>
                Promise.resolve({
                  server: { host: server.host, port: port(), security: 'tls' as const },
                  username: server.user,
                  password: server.password,
                }),
            },
            smtpTransport: {
              tls: { rejectUnauthorized: false },
              extraPorts: [server.smtpPort, 1, port()],
              connectionTimeout: 5_000,
            },
            ...(settings.composeHooks ? { composeHooks: settings.composeHooks } : {}),
          },
        );
        extra.push(created);
        return created;
      }

      beforeEach(async () => {
        greenmail = new GreenmailDriver(server);
        await greenmail.reset();
        handle = await createMailDatabase(driver);
        root = await mkdtemp(join(tmpdir(), 'cophrase-drafts-imap-'));
        options = {
          sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
          outgoing: createOutgoingSanitizer(),
          blobs: new BlobService({ store: new FilesystemBlobStore({ root }) }),
          fetchBody: ({ providerMessageId }) => adapter.getBody(providerMessageId),
          fetchBlob: ({ providerMessageId, attachment }) =>
            adapter.getAttachment(providerMessageId, attachment),
          blobUrl: (path) => `cophrase://${path.replace(/^\/v1\//, '')}`,
          now: () => new Date(clock),
        };
        ({ app, identity } = await createMailApp(handle, options));
        mailbox = await addMailbox(handle, identity, { provider: 'imap', address: server.user });
        await handle.db
          .update(mailboxes)
          .set({
            capabilities: sql`${mailboxes.capabilities} || '{"draftSync":"provider"}'::jsonb`,
          })
          .where(eq(mailboxes.id, mailbox.id));
        adapter = makeAdapter();
        const folders = await adapter.listFolders();
        await handle.db.transaction((tx) => upsertFolders(tx, mailbox, folders));
      });
      afterEach(async () => {
        await Promise.all(extra.splice(0).map((a) => a.close()));
        await greenmail.close();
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
        };
        expect(parsed.status).toBe('applied');
        return parsed.result;
      }

      const row = async (id: Id<'drf'>) =>
        (await handle.db.select().from(drafts).where(eq(drafts.id, id)))[0]!;

      async function pc(): Promise<PushContext> {
        return {
          db: handle.db,
          mailbox: (await loadMailbox(handle.db, mailbox.id))!,
          adapter,
          options,
          now: () => clock,
        };
      }

      async function runJob(extra: Record<string, unknown> = {}) {
        const queued = await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, DRAFTS_JOB), eq(jobs.status, 'queued')));
        await handle.db.delete(jobs).where(eq(jobs.kind, DRAFTS_JOB));
        const merged: Record<string, unknown> = { mailboxId: mailbox.id, ...extra };
        for (const job of queued) {
          const payload = job.payload as Record<string, unknown>;
          if (Array.isArray(payload.verify))
            merged.verify = [
              ...((merged.verify as string[]) ?? []),
              ...(payload.verify as string[]),
            ];
          if (payload.reconcile) merged.reconcile = true;
        }
        return runDrafts(await pc(), draftsPayload(merged));
      }

      async function queuedHints() {
        const [job] = await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, DRAFTS_JOB), eq(jobs.status, 'queued')));
        return job?.payload as { verify?: string[]; reconcile?: boolean } | undefined;
      }

      /** One sync of the Drafts folder: what the adapter lists is stored and handed to linking. */
      async function syncDrafts(removed: string[] = []) {
        const listed = (await adapter.listMessages({ limit: 50 }, 'Drafts')).messages;
        await handle.db.transaction(async (tx) => {
          if (removed.length > 0) await deleteMessages(tx, mailbox, removed);
          const result = await upsertMessages(tx, mailbox, listed);
          await onDraftMessage(tx, {
            mailbox,
            stored: listed,
            messageIds: result.messageIds,
            removed,
          });
        });
        return listed;
      }

      async function newDraft(subject: string): Promise<{ id: Id<'drf'>; revision: number }> {
        const detail = (await command('mail.draft.create', {
          id: newId('drf'),
          kind: 'new',
          to: [{ email: 'alice@example.com' }],
        })) as DraftDetail;
        const saved = (await command(
          'mail.draft.save',
          { id: detail.draft.id, patch: { subject } },
          detail.draft.revision,
        )) as Draft;
        return { id: detail.draft.id, revision: saved.revision };
      }

      it('pushes, replaces and links an IMAP draft with one copy in Drafts', async () => {
        const draft = await newDraft('First');
        clock += 10_000;
        expect((await runJob()).pushed).toBe(1);
        const first = await row(draft.id);
        expect(first).toMatchObject({
          providerSync: 'synced',
          providerDraftId: first.rfcMessageId,
        });
        expect(first.providerRef).toMatchObject({ provider: 'imap', folder: 'Drafts' });
        expect(await greenmail.drafts()).toEqual([
          { subject: 'First', rfcMessageId: first.rfcMessageId },
        ]);

        // Sync sees our own copy: linked, nothing to verify or adopt.
        const listed = await syncDrafts();
        expect(listed.map((m) => m.providerMessageId)).toEqual([`${first.rfcMessageId}#draft`]);
        expect(await queuedHints()).toBeUndefined();

        await command(
          'mail.draft.save',
          { id: draft.id, patch: { subject: 'Second' } },
          draft.revision,
        );
        // Pushes are at most every 30 s while editing.
        clock += 30_000;
        expect((await runJob()).pushed).toBe(1);
        const second = await row(draft.id);
        expect(second.providerVersion).not.toBe(first.providerVersion);
        expect(await greenmail.drafts()).toEqual([
          { subject: 'Second', rfcMessageId: first.rfcMessageId },
        ]);
        // The new version under the same identity, at the UID the row already holds.
        await syncDrafts();
        expect(await queuedHints()).toBeUndefined();
        expect(await handle.db.select().from(drafts)).toHaveLength(1);
      });

      it('adopts a draft made in another client', async () => {
        // Another client saves its draft with `\Draft`, as clients do.
        await (
          await greenmail.admin()
        ).append(
          'Drafts',
          buildRawMessage({
            from: { email: server.user },
            to: [{ email: 'carol@example.com' }],
            subject: 'Written elsewhere',
            date: new Date(clock),
            text: 'Hello from another client',
            messageId: '<elsewhere.1@example.test>',
          }),
          ['\\Draft', '\\Seen'],
          new Date(clock),
        );
        await syncDrafts();
        expect(await queuedHints()).toMatchObject({ reconcile: true });
        const result = await runJob();
        expect(result.reconcile.adopted).toBe(1);
        const [adopted] = await handle.db.select().from(drafts);
        expect(adopted).toMatchObject({
          subject: 'Written elsewhere',
          createdBy: 'provider',
          providerDraftId: '<elsewhere.1@example.test>',
        });
        // Linked now: the next sync of the same copy hints nothing.
        await syncDrafts();
        expect(await queuedHints()).toBeUndefined();
      });

      /** Another client saves a draft with an inline image and a file; returns its UID. */
      async function appendElsewhere(messageId: string, subject: string, text: string) {
        const appended = await (
          await greenmail.admin()
        ).append(
          'Drafts',
          buildRawMessage({
            from: { email: server.user },
            to: [{ email: 'carol@example.com' }],
            subject,
            date: new Date(clock),
            text,
            html: `<p>${text}</p><img src="cid:logo@example.test">`,
            messageId,
            attachments: [
              {
                filename: 'logo.png',
                mimeType: 'image/png',
                content: new TextEncoder().encode(`image for ${subject}`),
                contentId: 'logo@example.test',
              },
              {
                filename: `${subject}.pdf`,
                mimeType: 'application/pdf',
                content: new TextEncoder().encode(`file for ${subject}`),
              },
            ],
          }),
          ['\\Draft', '\\Seen'],
          new Date(clock),
        );
        return (appended as { uid: number }).uid;
      }

      it('opens, edits and saves a draft made in another client, with its files', async () => {
        const messageId = '<elsewhere.files@example.test>';
        await appendElsewhere(messageId, 'Written elsewhere', 'Hello with files');
        await syncDrafts();
        expect((await runJob()).reconcile.adopted).toBe(1);
        const [adopted] = await handle.db.select().from(drafts);
        const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${adopted!.id}`);
        expect(detail.status).toBe(200);
        expect(detail.body.body.text).toContain('Hello with files');
        expect(detail.body.body.html).toContain('cid:logo@example.test');
        expect(detail.body.draft.attachments.map((file) => file.filename).sort()).toEqual([
          'Written elsewhere.pdf',
          'logo.png',
        ]);
        await command(
          'mail.draft.save',
          { id: adopted!.id, patch: { subject: 'Edited here' }, push: 'now' },
          detail.body.draft.revision,
        );
        clock += 10_000;
        expect((await runJob({ now: [adopted!.id] })).pushed).toBe(1);
        const [copy, ...others] = await syncDrafts();
        expect(others).toEqual([]);
        expect(copy).toMatchObject({ subject: 'Edited here', rfcMessageId: messageId });
        expect(copy!.attachments.map((file) => file.filename).sort()).toEqual([
          'Written elsewhere.pdf',
          'logo.png',
        ]);
      });

      it('opens the new version of a draft replaced in another client', async () => {
        const messageId = '<elsewhere.replaced@example.test>';
        const first = await appendElsewhere(messageId, 'First', 'First body');
        await syncDrafts();
        await runJob();
        const [adopted] = await handle.db.select().from(drafts);
        const opened = await getJson<DraftDetail>(app, `/v1/mail/drafts/${adopted!.id}`);
        expect(opened.body.body.text).toContain('First body');
        for (const round of ['Second', 'Third']) {
          clock += 10_000;
          const previous = Number((await row(adopted!.id)).providerVersion ?? first);
          await appendElsewhere(messageId, round, `${round} body`);
          await greenmail.expungeUid('Drafts', previous);
          await syncDrafts();
          await runJob();
          const detail = await getJson<DraftDetail>(app, `/v1/mail/drafts/${adopted!.id}`);
          expect(detail.status).toBe(200);
          expect(detail.body.draft.subject).toBe(round);
          expect(detail.body.body.text).toContain(`${round} body`);
          expect(detail.body.draft.attachments.map((file) => file.filename).sort()).toEqual([
            `${round}.pdf`,
            'logo.png',
          ]);
        }
      });

      it('sends over SMTP: one Sent copy, the identity verified, the Drafts copy deleted', async () => {
        // A user-defined IMAP identity, unverified until the SMTP server accepts a send from it.
        const aliasId = newId('sas');
        await handle.db.insert(sendAsAliases).values({
          id: aliasId,
          organizationId: identity.organizationId,
          mailboxId: mailbox.id,
          address: server.user,
          displayName: 'Me',
          source: 'user',
          verified: false,
        });
        const detail = (await command('mail.draft.create', {
          id: newId('drf'),
          kind: 'new',
          mailboxId: mailbox.id,
          aliasId,
          to: [{ email: 'bob@example.test' }],
        })) as DraftDetail;
        const saved = (await command(
          'mail.draft.save',
          { id: detail.draft.id, patch: { subject: 'Over SMTP' } },
          detail.draft.revision,
        )) as Draft;
        clock += 10_000;
        expect((await runJob()).pushed).toBe(1);
        const pushed = await row(detail.draft.id);
        expect(await greenmail.drafts()).toHaveLength(1);

        expect(saved.revision).toBeGreaterThan(detail.draft.revision);
        await command('mail.draft.send', { id: detail.draft.id });
        clock += 60_000; // past the undo window
        await runSend(
          handle.db,
          mailbox.id,
          {
            random: () => 0.5,
            adapterFor: () => Promise.resolve(adapter),
            notifier: platformNotifier,
            now: () => clock,
            options: () => options,
          },
          { lease: { token: 'lease-send' } },
        );
        const sent = await row(detail.draft.id);
        expect(sent).toMatchObject({
          state: 'sent',
          sentRfcMessageId: pushed.rfcMessageId,
          providerSync: 'pending',
        });
        expect(await greenmail.sentCopies(pushed.rfcMessageId)).toEqual([
          expect.objectContaining({ seen: true }),
        ]);
        expect(await greenmail.delivered(pushed.rfcMessageId)).toMatchObject({
          to: ['bob@example.test'],
          bccHeader: false,
        });
        const [alias] = await handle.db
          .select()
          .from(sendAsAliases)
          .where(eq(sendAsAliases.id, aliasId));
        expect(alias!.verified).toBe(true);

        // The send queued the drafts job: it deletes the Drafts copy.
        await runJob();
        expect(await greenmail.drafts()).toEqual([]);
        expect(await row(detail.draft.id)).toMatchObject({ state: 'sent', providerSync: 'synced' });
      });

      /** One run of the send job with `using` as the mailbox's adapter (a runner, a restart). */
      function sendRun(using: ImapMailAdapter, token: string) {
        return runSend(
          handle.db,
          mailbox.id,
          {
            random: () => 0.5,
            adapterFor: () => Promise.resolve(using),
            notifier: platformNotifier,
            now: () => clock,
            options: () => options,
          },
          { lease: { token } },
        );
      }

      /** A new draft to bob, queued with `mail.draft.send` and past its undo window. */
      async function queuedDraft(subject: string): Promise<Id<'drf'>> {
        const draft = await newDraft(subject);
        await command('mail.draft.send', { id: draft.id });
        clock += 60_000;
        return draft.id;
      }

      it('requeues a send that never reached the server and sends it after a restart', async () => {
        const id = await queuedDraft('Offline first');
        // No connection: the adapter's error proves nothing left.
        await sendRun(makeAdapter({ smtpPort: () => 1 }), 'lease-offline');
        const requeued = await row(id);
        expect(requeued).toMatchObject({
          state: 'queued',
          sendStartedAt: null,
          lastErrorCode: 'network',
          failureCode: null,
        });
        expect(requeued.retryAt!.getTime()).toBeGreaterThan(clock);
        // A fresh adapter (sync dropped the old one) sends it once the backoff passed.
        clock = requeued.retryAt!.getTime() + 1;
        await sendRun(makeAdapter(), 'lease-online');
        const sent = await row(id);
        expect(sent.state).toBe('sent');
        expect(await greenmail.receivedCopies('alice@example.com', sent.rfcMessageId)).toBe(1);
        expect(await greenmail.sentCopies(sent.rfcMessageId)).toHaveLength(1);
      });

      it('remembers a server that saves Sent copies itself (smtpSavesSent) and appends none', async () => {
        const scripted = await startScriptedSmtpServer({
          mode: 'tls',
          username: server.user,
          password: server.password,
          // This server stores the Sent copy itself, as some providers do.
          onAccepted: async (accepted) => {
            await greenmail.appendRaw(accepted.data, 'Sent');
          },
        });
        try {
          const id = await queuedDraft('Saved by the server');
          await sendRun(makeAdapter({ smtpPort: () => scripted.port }), 'lease-saves');
          const sent = await row(id);
          expect(sent.state).toBe('sent');
          expect(await greenmail.sentCopies(sent.rfcMessageId)).toHaveLength(1);
          const [config] = await handle.db
            .select({ providerConfig: mailboxes.providerConfig })
            .from(mailboxes)
            .where(eq(mailboxes.id, mailbox.id));
          expect(config!.providerConfig.smtpSavesSent).toBe(true);
        } finally {
          await scripted.close();
        }
      });

      it('never sends again after a runner died between SMTP acceptance and the Sent copy', async () => {
        const id = await queuedDraft('Crash after accept');
        // Runner A first fails offline (requeued), keeping its adapter.
        let port = 1;
        const runnerA = makeAdapter({ smtpPort: () => port });
        await sendRun(runnerA, 'lease-a');
        expect((await row(id)).state).toBe('queued');
        port = server.smtpPort;
        // Runner B's send is accepted by the server, then B dies before the Sent copy.
        const runnerB = makeAdapter({
          composeHooks: {
            afterSmtpAccepted: () => {
              throw new Error('runner died');
            },
          },
        });
        clock = (await row(id)).retryAt!.getTime() + 1;
        await sendRun(runnerB, 'lease-b');
        const sending = await row(id);
        expect(sending.state).toBe('sending');
        expect(await greenmail.sentCopies(sending.rfcMessageId)).toEqual([]);
        // Runner A recovers: no Sent copy, nothing proves "not sent", so it is never sent again.
        clock = sending.retryAt!.getTime() + 1;
        await sendRun(runnerA, 'lease-a2');
        expect(await row(id)).toMatchObject({ state: 'failed', failureCode: 'outcome_unknown' });
        expect(await greenmail.receivedCopies('alice@example.com', sending.rfcMessageId)).toBe(1);
      });
    });
  }
});
