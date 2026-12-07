// SPDX-License-Identifier: AGPL-3.0-only

// Identities, signatures and templates: the send-as alias commands (IMAP identities, provider
// aliases' default signature), the identity refresh job (Gmail send-as with imported
// signatures, Graph and IMAP primaries, vanished aliases, failures and scheduling), signature
// and template commands with owned-blob images, and template filling.
import {
  COMPOSE_COMMANDS,
  MAIL_COMMANDS,
  type CommandResponse,
  type SendAsAlias,
  type Signature,
  type Template,
} from '@cophrase/contracts';
import {
  enqueueJob,
  jobs,
  readChanges,
  type DatabaseHandle,
  type LocalIdentity,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ProviderError, type MailAdapter, type ProviderIdentity } from '@cophrase/mail-providers';
import { createSanitizer } from '@cophrase/sanitize';
import { loadServerConfig } from '@cophrase/config';
import {
  BlobService,
  FilesystemBlobStore,
  createServer,
  localServerIdentity,
} from '@cophrase/server';
import { createMailModule } from '../src/module.ts';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordReceived } from '../src/contacts/record.ts';
import { sanitizerFrom } from '../src/options.ts';
import type { MailboxRef } from '../src/repository.ts';
import {
  drafts,
  mailboxPreferences,
  mailboxes,
  sendAsAliases,
  signatures,
  templates,
} from '../src/schema.ts';
import { createMailSync } from '../src/sync/index.ts';
import { IDENTITIES_JOB } from '../src/sync/schedule.ts';
import { fillTemplate, fillTemplateDoc } from '../src/templates/fill.ts';
import {
  DRIVERS,
  addMailbox,
  colleagueIdentity,
  createMailApp,
  createMailDatabase,
  latestCursor,
  otherIdentity,
} from './helpers.ts';
import { FakeCredentials } from './sync-helpers.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const quiet = { info() {}, warn() {}, error() {} };

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`identities, signatures and templates on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let root: string;
    let service: BlobService;
    let sync: ReturnType<typeof createMailSync>;
    const credentials = new FakeCredentials();
    /** What each mailbox's provider lists (or throws). */
    const listed = new Map<Id<'mbx'>, ProviderIdentity[] | Error | 'none'>();
    let gmail: MailboxRef;
    let imap: MailboxRef;
    let outlook: MailboxRef;

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'cophrase-identities-'));
      service = new BlobService({ store: new FilesystemBlobStore({ root }) });
      handle = await createMailDatabase(driver);
      sync = createMailSync({
        credentials,
        createAdapter: (mailbox) => {
          const entry = listed.get(mailbox.id);
          const adapter = {
            provider: mailbox.provider,
            capabilities: { multiLabel: false, categories: false, folders: true },
            close: () => Promise.resolve(),
            ...(entry === 'none'
              ? {}
              : {
                  listIdentities: () => {
                    const now = listed.get(mailbox.id);
                    return now instanceof Error
                      ? Promise.reject(now)
                      : Promise.resolve(now === 'none' ? [] : (now ?? []));
                  },
                }),
          };
          return adapter as unknown as MailAdapter;
        },
      });
      ({ app, identity } = await createMailApp(handle, {
        sync,
        blobs: service,
        sanitize: sanitizerFrom(createSanitizer({ policyVersion: '1' })),
      }));
      sync.attach(handle.db);
      gmail = await addMailbox(handle, identity, { address: 'me@example.test' });
      imap = await addMailbox(handle, identity, { provider: 'imap', address: 'me@imap.test' });
      outlook = await addMailbox(handle, identity, {
        provider: 'microsoft',
        address: 'me@outlook.test',
      });
      for (const mailbox of [gmail, imap, outlook]) credentials.setOAuth(mailbox.id, 'token');
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
      await rm(root, { recursive: true, force: true });
    });

    async function command(type: string, payload: object): Promise<CommandResponse> {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      });
      return response.json<CommandResponse>();
    }
    const applied = async <T>(type: string, payload: object): Promise<T> => {
      const response = await command(type, payload);
      expect(response).toMatchObject({ status: 'applied' });
      return (response as { result: T }).result;
    };
    const rejected = async (type: string, payload: object) => {
      const response = await command(type, payload);
      expect(response.status).toBe('rejected');
      return (response as { error: { code: string; message: string } }).error;
    };

    async function runRefresh(mailboxId: Id<'mbx'>, payload: object = {}) {
      await handle.db.delete(jobs).where(eq(jobs.kind, IDENTITIES_JOB));
      const id = await enqueueJob(handle.db, {
        kind: IDENTITIES_JOB,
        payload: { mailboxId, ...payload },
        organizationId: identity.organizationId,
      });
      const [job] = await handle.db.select().from(jobs).where(eq(jobs.id, id));
      const notified: string[] = [];
      const definition = sync.jobs[IDENTITIES_JOB];
      if (!definition) throw new Error('identities job missing');
      await definition.handle({
        db: handle.db,
        job: job!,
        signal: new AbortController().signal,
        log: quiet,
        notifyChanges: (_org, seq) => void notified.push(seq),
        modules: [],
        runCommand: () => Promise.reject(new Error('no command runner in this test')),
        publish: () => {},
        deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
        now: Date.now,
      });
      const next = await handle.db
        .select()
        .from(jobs)
        .where(and(eq(jobs.kind, IDENTITIES_JOB), eq(jobs.status, 'queued')));
      return { notified, next: next.filter((row) => row.id !== id) };
    }

    const aliasesOf = (mailboxId: Id<'mbx'>) =>
      handle.db
        .select()
        .from(sendAsAliases)
        .where(eq(sendAsAliases.mailboxId, mailboxId))
        .orderBy(sql`lower(${sendAsAliases.address})`);

    async function draft(values: Partial<typeof drafts.$inferInsert> = {}) {
      const id = newId('drf');
      await handle.db.insert(drafts).values({
        id,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: values.mailboxId ?? imap.id,
        kind: 'new',
        rfcMessageId: `<${id}@example.test>`,
        revision: 1,
        ...values,
      });
      return id;
    }
    const draftRow = async (id: Id<'drf'>) =>
      (await handle.db.select().from(drafts).where(eq(drafts.id, id)))[0]!;

    async function pngBlob() {
      const blob = await service.put(handle.db, identity.organizationId, Buffer.from(PNG), {
        declaredType: 'image/png',
        createdBy: identity.userId,
      });
      return blob.id;
    }

    describe('identity refresh', () => {
      beforeEach(() => credentials.invalid.clear());

      it('imports Gmail send-as aliases with sanitized read-only signatures', async () => {
        listed.set(gmail.id, [
          {
            address: 'me@example.test',
            displayName: 'Me',
            replyTo: null,
            isPrimary: true,
            isDefault: true,
            verified: true,
            signatureHtml: '<p>Me<script>alert(1)</script><img src=x onerror=alert(1)></p>',
          },
          {
            address: 'Support@Example.test',
            displayName: 'Support',
            replyTo: 'help@example.test',
            isPrimary: false,
            isDefault: false,
            verified: true,
          },
        ]);
        const cursor = await latestCursor(handle, identity.organizationId);
        const { notified, next } = await runRefresh(gmail.id);
        const rows = await aliasesOf(gmail.id);
        expect(rows.map((row) => [row.address, row.source, row.isPrimary, row.verified])).toEqual([
          ['me@example.test', 'provider', true, true],
          ['Support@Example.test', 'provider', false, true],
        ]);
        const [primary] = rows;
        const [imported] = await handle.db
          .select()
          .from(signatures)
          .where(eq(signatures.aliasId, primary!.id));
        expect(imported).toMatchObject({ source: 'provider', userId: identity.userId });
        expect(imported!.html).toContain('Me');
        expect(imported!.html).not.toMatch(/script|onerror/i);
        expect(primary!.defaultSignatureId).toBe(imported!.id);
        expect(notified.length).toBe(1);
        const changes = await readChanges(
          handle.db,
          identity.organizationId,
          cursor,
          [
            { type: 'mailbox', id: gmail.id },
            { type: 'user', id: identity.userId },
          ],
          1000,
        );
        expect(changes.status).toBe('ok');
        const entities = (changes as { changes: { entity: string }[] }).changes.map(
          (c) => c.entity,
        );
        expect(entities.filter((e) => e === 'send_as_alias').length).toBeGreaterThanOrEqual(2);
        expect(entities).toContain('signature');
        // The next refresh a day later.
        expect(next).toHaveLength(1);
        expect(next[0]!.payload).toEqual({ mailboxId: gmail.id });
        expect(next[0]!.runAt.getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
      });

      it('is idempotent and updates what changed', async () => {
        const before = await aliasesOf(gmail.id);
        const { notified } = await runRefresh(gmail.id);
        expect(notified).toEqual([]);
        expect((await aliasesOf(gmail.id)).map((r) => r.revision)).toEqual(
          before.map((r) => r.revision),
        );
        listed.set(gmail.id, [
          ...(listed.get(gmail.id) as ProviderIdentity[]).map((entry) =>
            entry.isPrimary ? { ...entry, signatureHtml: '<p>New signature</p>' } : entry,
          ),
        ]);
        await runRefresh(gmail.id);
        const [imported] = await handle.db
          .select()
          .from(signatures)
          .where(eq(signatures.aliasId, before[0]!.id));
        expect(imported!.revision).toBe(2);
        expect(imported!.html).toContain('<p>New signature</p>');
      });

      it('removes a vanished alias, detaching drafts and the mailbox default', async () => {
        const support = (await aliasesOf(gmail.id)).find((row) =>
          row.address.startsWith('Support'),
        )!;
        await applied(MAIL_COMMANDS.updatePreference, {
          mailboxId: gmail.id,
          defaultSendAsAliasId: support.id,
        });
        const editing = await draft({ mailboxId: gmail.id, aliasId: support.id });
        listed.set(gmail.id, [(listed.get(gmail.id) as ProviderIdentity[])[0]!]);
        await runRefresh(gmail.id);
        expect((await aliasesOf(gmail.id)).map((row) => row.address)).toEqual(['me@example.test']);
        expect(await draftRow(editing)).toMatchObject({ aliasId: null, revision: 2 });
        const [preference] = await handle.db
          .select()
          .from(mailboxPreferences)
          .where(eq(mailboxPreferences.mailboxId, gmail.id));
        expect(preference!.defaultSendAsAliasId).toBeNull();
      });

      it('keeps a vanished alias unverified while a queued send uses it', async () => {
        listed.set(gmail.id, [
          ...(listed.get(gmail.id) as ProviderIdentity[]),
          {
            address: 'sales@example.test',
            displayName: null,
            replyTo: null,
            isPrimary: false,
            isDefault: false,
            verified: true,
          },
        ]);
        await runRefresh(gmail.id);
        const sales = (await aliasesOf(gmail.id)).find((row) => row.address.startsWith('sales'))!;
        await applied(MAIL_COMMANDS.updatePreference, {
          mailboxId: gmail.id,
          defaultSendAsAliasId: sales.id,
        });
        const queued = await draft({
          mailboxId: gmail.id,
          aliasId: sales.id,
          state: 'queued',
          sendAt: new Date(Date.now() + 10_000),
        });
        listed.set(gmail.id, [(listed.get(gmail.id) as ProviderIdentity[])[0]!]);
        await runRefresh(gmail.id);
        const kept = (await aliasesOf(gmail.id)).find((row) => row.id === sales.id);
        expect(kept).toMatchObject({ verified: false });
        expect(await draftRow(queued)).toMatchObject({ aliasId: sales.id });
        // A kept alias stops being the default for new mail.
        const [preference] = await handle.db
          .select()
          .from(mailboxPreferences)
          .where(eq(mailboxPreferences.mailboxId, gmail.id));
        expect(preference!.defaultSendAsAliasId).toBeNull();
        await handle.db.delete(drafts).where(eq(drafts.id, queued));
        await runRefresh(gmail.id);
        expect((await aliasesOf(gmail.id)).map((row) => row.address)).toEqual(['me@example.test']);
      });

      it('treats a list without the mailbox address as incomplete: adds it, removes nothing', async () => {
        const full = listed.get(gmail.id) as ProviderIdentity[];
        listed.set(gmail.id, [
          ...full,
          {
            address: 'extra@example.test',
            displayName: null,
            replyTo: null,
            isPrimary: false,
            isDefault: false,
            verified: true,
          },
        ]);
        await runRefresh(gmail.id);
        const before = (await aliasesOf(gmail.id)).map((row) => row.address);
        expect(before).toEqual(['extra@example.test', 'me@example.test']);
        const signaturesBefore = await handle.db
          .select({ id: signatures.id })
          .from(signatures)
          .where(eq(signatures.source, 'provider'));
        for (const partial of [
          [],
          [
            full.find((entry) => !entry.isPrimary) ?? {
              ...full[0]!,
              address: 'other@example.test',
              isPrimary: false,
            },
          ],
        ]) {
          listed.set(gmail.id, partial);
          await runRefresh(gmail.id);
          const after = await aliasesOf(gmail.id);
          expect(after.map((row) => row.address)).toEqual(
            expect.arrayContaining(['extra@example.test', 'me@example.test']),
          );
          expect(after.find((row) => row.address === 'me@example.test')).toMatchObject({
            isPrimary: true,
          });
          expect(
            await handle.db
              .select({ id: signatures.id })
              .from(signatures)
              .where(eq(signatures.source, 'provider')),
          ).toEqual(signaturesBefore);
        }
        // A complete list again removes what is gone.
        listed.set(gmail.id, full);
        await runRefresh(gmail.id);
        expect((await aliasesOf(gmail.id)).map((row) => row.address)).toEqual(['me@example.test']);
      });

      it('lists the IMAP mailbox address and leaves user identities alone', async () => {
        listed.set(imap.id, 'none');
        await runRefresh(imap.id);
        await applied(COMPOSE_COMMANDS.createAlias, {
          id: newId('sas'),
          mailboxId: imap.id,
          address: 'alias@imap.test',
          displayName: 'Alias',
        });
        await runRefresh(imap.id);
        expect(
          (await aliasesOf(imap.id)).map((row) => [row.address, row.source, row.isPrimary]),
        ).toEqual([
          ['alias@imap.test', 'user', false],
          ['me@imap.test', 'provider', true],
        ]);
      });

      it('lists only the Outlook primary address', async () => {
        listed.set(outlook.id, [
          {
            address: 'me@outlook.test',
            displayName: 'Me',
            replyTo: null,
            isPrimary: true,
            isDefault: true,
            verified: true,
          },
        ]);
        await runRefresh(outlook.id);
        expect((await aliasesOf(outlook.id)).map((row) => row.address)).toEqual([
          'me@outlook.test',
        ]);
      });

      it('rethrows transient errors and waits after a credential failure', async () => {
        listed.set(outlook.id, new ProviderError('network', 'down'));
        await expect(runRefresh(outlook.id)).rejects.toThrow('down');
        listed.set(outlook.id, new ProviderError('auth_revoked', 'revoked'));
        await sync.engine.dropAdapter(outlook.id);
        const { next } = await runRefresh(outlook.id);
        expect(next).toHaveLength(1);
        const wait = next[0]!.runAt.getTime() - Date.now();
        expect(wait).toBeGreaterThan(50 * 60_000);
        expect(wait).toBeLessThan(2 * 3_600_000);
        // A mailbox being removed or needing reconnection is skipped without a successor.
        await handle.db
          .update(mailboxes)
          .set({ status: 'reconnect_required' })
          .where(eq(mailboxes.id, outlook.id));
        expect((await runRefresh(outlook.id)).next).toEqual([]);
        await handle.db
          .update(mailboxes)
          .set({ status: 'ready' })
          .where(eq(mailboxes.id, outlook.id));
        await sync.engine.dropAdapter(outlook.id);
      });

      it('reports active mailboxes without a job as orphaned', async () => {
        await handle.db.delete(jobs).where(eq(jobs.kind, IDENTITIES_JOB));
        expect(sync.jobs[IDENTITIES_JOB]).toBeDefined();
        const { composeJobs } = await import('../src/compose.ts');
        const identities = composeJobs({
          engine: sync.engine,
          notifier: { notify: () => Promise.resolve() } as never,
          now: Date.now,
          moduleOptions: () => ({}),
        }).find((entry) => entry.kind === IDENTITIES_JOB)!;
        const orphans = await identities.orphaned(handle.db, new Date());
        expect(orphans.map((orphan) => orphan.key.value).sort()).toEqual(
          [gmail.id, imap.id, outlook.id].sort(),
        );
      });
    });

    describe('send-as alias commands', () => {
      it('creates, updates and deletes IMAP identities', async () => {
        const id = newId('sas');
        const created = await applied<SendAsAlias>(COMPOSE_COMMANDS.createAlias, {
          id,
          mailboxId: imap.id,
          address: 'work@imap.test',
          displayName: 'Work',
          replyTo: 'replies@imap.test',
        });
        expect(created).toMatchObject({ source: 'user', verified: false, isPrimary: false });
        expect(
          (
            await rejected(COMPOSE_COMMANDS.createAlias, {
              id: newId('sas'),
              mailboxId: imap.id,
              address: 'WORK@imap.test',
            })
          ).code,
        ).toBe('conflict');
        expect(
          (
            await rejected(COMPOSE_COMMANDS.createAlias, {
              id: newId('sas'),
              mailboxId: imap.id,
              address: 'me@imap.test',
            })
          ).code,
        ).toBe('conflict');
        const updated = await applied<SendAsAlias>(COMPOSE_COMMANDS.updateAlias, {
          id,
          displayName: 'Work desk',
          replyTo: null,
        });
        expect(updated).toMatchObject({ displayName: 'Work desk', replyTo: null, revision: 2 });

        const editing = await draft({ aliasId: id });
        await applied(MAIL_COMMANDS.updatePreference, {
          mailboxId: imap.id,
          defaultSendAsAliasId: id,
        });
        await applied(COMPOSE_COMMANDS.deleteAlias, { id });
        expect(await aliasesOf(imap.id)).not.toContainEqual(expect.objectContaining({ id }));
        expect(await draftRow(editing)).toMatchObject({ aliasId: null, revision: 2 });
      });

      it('refuses identities for provider mailboxes and changes to provider aliases', async () => {
        expect(
          (
            await rejected(COMPOSE_COMMANDS.createAlias, {
              id: newId('sas'),
              mailboxId: gmail.id,
              address: 'new@example.test',
            })
          ).code,
        ).toBe('bad_request');
        const [primary] = await aliasesOf(gmail.id);
        expect(
          (await rejected(COMPOSE_COMMANDS.updateAlias, { id: primary!.id, displayName: 'X' }))
            .code,
        ).toBe('bad_request');
        expect((await rejected(COMPOSE_COMMANDS.deleteAlias, { id: primary!.id })).code).toBe(
          'bad_request',
        );
      });

      it('sets a default signature, only one of the caller’s', async () => {
        const [primary] = await aliasesOf(gmail.id);
        const signatureId = newId('sig');
        await applied(COMPOSE_COMMANDS.createSignature, {
          id: signatureId,
          name: 'Work',
          body: { doc: null, html: '<p>Work</p>', text: 'Work' },
        });
        expect(
          await applied<SendAsAlias>(COMPOSE_COMMANDS.updateAlias, {
            id: primary!.id,
            defaultSignatureId: signatureId,
          }),
        ).toMatchObject({ defaultSignatureId: signatureId });
        const other = await otherIdentity(handle);
        const foreign = newId('sig');
        await handle.db.insert(signatures).values({
          id: foreign,
          organizationId: other.organizationId,
          userId: other.userId,
          name: 'Theirs',
        });
        expect(
          (
            await rejected(COMPOSE_COMMANDS.updateAlias, {
              id: primary!.id,
              defaultSignatureId: foreign,
            })
          ).code,
        ).toBe('not_found');
      });

      it('refuses to delete an identity a queued send uses', async () => {
        const id = newId('sas');
        await applied(COMPOSE_COMMANDS.createAlias, {
          id,
          mailboxId: imap.id,
          address: 'busy@imap.test',
        });
        const queued = await draft({
          aliasId: id,
          state: 'queued',
          sendAt: new Date(Date.now() + 10_000),
        });
        expect((await rejected(COMPOSE_COMMANDS.deleteAlias, { id })).code).toBe('conflict');
        await handle.db.delete(drafts).where(eq(drafts.id, queued));
        await applied(COMPOSE_COMMANDS.deleteAlias, { id });
      });

      it('does not touch another organization’s mailbox', async () => {
        const other = await otherIdentity(handle);
        const theirs = await addMailbox(handle, other, { provider: 'imap', address: 'x@y.test' });
        expect(
          (
            await rejected(COMPOSE_COMMANDS.createAlias, {
              id: newId('sas'),
              mailboxId: theirs.id,
              address: 'z@y.test',
            })
          ).code,
        ).toBe('not_found');
      });
    });

    describe('signatures', () => {
      it('stores inline images as owned blobs with their sniffed type', async () => {
        const blobId = await pngBlob();
        const signature = await applied<Signature>(COMPOSE_COMMANDS.createSignature, {
          id: newId('sig'),
          name: 'Logo',
          body: {
            doc: { type: 'doc' },
            html: `<p>Ana</p><img src="cophrase://mail/blobs/${blobId}">`,
            text: 'Ana',
          },
          attachments: [
            {
              blobId,
              filename: 'logo.png',
              mimeType: 'application/octet-stream',
              size: 1,
              inline: true,
              contentId: null,
            },
          ],
        });
        expect(signature.attachments).toEqual([
          {
            blobId,
            filename: 'logo.png',
            mimeType: 'image/png',
            size: PNG.byteLength,
            inline: true,
            contentId: `${blobId}.0@inline`,
          },
        ]);
      });

      it('refuses missing blobs, non-image inline parts and regular attachments', async () => {
        const base = { name: 'X', body: { doc: null, html: '<p>X</p>', text: 'X' } };
        const missing = await rejected(COMPOSE_COMMANDS.createSignature, {
          ...base,
          id: newId('sig'),
          attachments: [
            {
              blobId: newId('blb'),
              filename: 'a.png',
              mimeType: 'image/png',
              size: 1,
              inline: true,
              contentId: 'a@x',
            },
          ],
        });
        expect(missing.code).toBe('not_found');
        const text = await service.put(handle.db, identity.organizationId, Buffer.from('hello'), {
          declaredType: 'text/plain',
          createdBy: identity.userId,
        });
        const notImage = await rejected(COMPOSE_COMMANDS.createSignature, {
          ...base,
          id: newId('sig'),
          attachments: [
            {
              blobId: text.id,
              filename: 'a.png',
              mimeType: 'image/png',
              size: 5,
              inline: true,
              contentId: 'a@x',
            },
          ],
        });
        expect(notImage.code).toBe('bad_request');
        const regular = await rejected(COMPOSE_COMMANDS.createSignature, {
          ...base,
          id: newId('sig'),
          attachments: [
            {
              blobId: text.id,
              filename: 'a.txt',
              mimeType: 'text/plain',
              size: 5,
              inline: false,
              contentId: null,
            },
          ],
        });
        expect(regular.code).toBe('bad_request');
      });

      it('keeps imported signatures read-only', async () => {
        const [imported] = await handle.db
          .select()
          .from(signatures)
          .where(eq(signatures.source, 'provider'));
        expect(
          (await rejected(COMPOSE_COMMANDS.updateSignature, { id: imported!.id, name: 'Mine' }))
            .code,
        ).toBe('bad_request');
        expect((await rejected(COMPOSE_COMMANDS.deleteSignature, { id: imported!.id })).code).toBe(
          'bad_request',
        );
      });

      it('updates and deletes, detaching aliases and drafts; refuses while sending', async () => {
        const id = newId('sig');
        await applied(COMPOSE_COMMANDS.createSignature, {
          id,
          name: 'Short',
          body: { doc: null, html: '<p>A</p>', text: 'A' },
        });
        expect(
          await applied<Signature>(COMPOSE_COMMANDS.updateSignature, {
            id,
            name: 'Shorter',
            body: { doc: null, html: '<p>B</p>', text: 'B' },
          }),
        ).toMatchObject({ name: 'Shorter', html: '<p>B</p>', revision: 2 });
        const [primary] = await aliasesOf(gmail.id);
        await applied(COMPOSE_COMMANDS.updateAlias, { id: primary!.id, defaultSignatureId: id });
        const editing = await draft({ signatureId: id });
        const sending = await draft({ signatureId: id, state: 'sending', sendAt: new Date() });
        expect((await rejected(COMPOSE_COMMANDS.deleteSignature, { id })).code).toBe('conflict');
        await handle.db.delete(drafts).where(eq(drafts.id, sending));
        await applied(COMPOSE_COMMANDS.deleteSignature, { id });
        expect(await draftRow(editing)).toMatchObject({ signatureId: null, revision: 2 });
        const [after] = await handle.db
          .select()
          .from(sendAsAliases)
          .where(eq(sendAsAliases.id, primary!.id));
        expect(after!.defaultSignatureId).toBeNull();
        expect(after!.revision).toBeGreaterThan(primary!.revision);
      });
    });

    describe('templates', () => {
      it('creates, updates and deletes private templates', async () => {
        const id = newId('tpl');
        const created = await applied<Template>(COMPOSE_COMMANDS.createTemplate, {
          id,
          name: 'Thanks',
          subject: 'Thanks, {{recipient.first_name}}',
          body: {
            doc: null,
            html: '<p>Hi {{ recipient.first_name }}, thanks! {{sender.first_name}}</p>',
            text: 'Hi',
          },
        });
        expect(created).toMatchObject({ visibility: 'private', revision: 1 });
        expect(
          await applied<Template>(COMPOSE_COMMANDS.updateTemplate, { id, name: 'Thank you' }),
        ).toMatchObject({ name: 'Thank you', revision: 2 });
        await applied(COMPOSE_COMMANDS.deleteTemplate, { id });
        expect(await handle.db.select().from(templates).where(eq(templates.id, id))).toEqual([]);
      });

      it('refuses unknown variables, and sharing unless the host allows it', async () => {
        const unknown = await rejected(COMPOSE_COMMANDS.createTemplate, {
          id: newId('tpl'),
          name: 'Typo',
          body: { doc: null, html: '<p>Hi {{recipient.firstname}}</p>', text: '' },
        });
        expect(unknown).toMatchObject({ code: 'bad_request' });
        const shared = await rejected(COMPOSE_COMMANDS.createTemplate, {
          id: newId('tpl'),
          name: 'Everyone',
          visibility: 'organization',
          body: { doc: null, html: '<p>Hi</p>', text: '' },
        });
        expect(shared).toMatchObject({
          code: 'bad_request',
          message: 'Sharing templates is not available here',
        });
      });

      it('shares where the host allows it: moves scopes above the delete, only the author edits', async () => {
        const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
        const remote = await createServer({
          config: serverConfig,
          db: handle.db,
          modules: [createMailModule({ blobs: service, templateSharing: true })],
          deployment: 'remote',
          localIdentityPolicy: { allowed: true },
          serverIdentity: localServerIdentity('remote', { allowed: true }, identity),
        });
        try {
          const send = async (type: string, payload: object) =>
            (
              await remote.inject({
                method: 'POST',
                url: '/v1/commands',
                payload: { id: newId('cmd'), type, payload },
              })
            ).json<CommandResponse>();
          const reported = await remote.inject({ method: 'GET', url: '/v1/capabilities' });
          expect(
            reported.json<{ capabilities: Record<string, unknown> }>().capabilities,
          ).toMatchObject({ templateSharing: { version: 1 } });
          const id = newId('tpl');
          const cursor = await latestCursor(handle, identity.organizationId);
          expect(
            await send(COMPOSE_COMMANDS.createTemplate, {
              id,
              name: 'Support',
              visibility: 'organization',
              body: { doc: null, html: '<p>Hi</p>', text: 'Hi' },
            }),
          ).toMatchObject({ status: 'applied', result: { visibility: 'organization' } });
          await send(COMPOSE_COMMANDS.updateTemplate, { id, visibility: 'private' });
          const changes = await readChanges(
            handle.db,
            identity.organizationId,
            cursor,
            [
              { type: 'organization', id: identity.organizationId },
              { type: 'user', id: identity.userId },
            ],
            100,
          );
          expect(
            (changes as { changes: { scopeType: string; op: string; revision: number }[] }).changes
              .filter((change) => (change as unknown as { entityId: string }).entityId === id)
              .map((change) => [change.scopeType, change.op, change.revision]),
          ).toEqual([
            ['organization', 'upsert', 1],
            ['organization', 'delete', 2],
            ['user', 'upsert', 3],
          ]);
          await send(COMPOSE_COMMANDS.updateTemplate, { id, visibility: 'organization' });
          const colleague = await colleagueIdentity(handle, identity.organizationId);
          await handle.db
            .update(templates)
            .set({ userId: colleague.userId })
            .where(eq(templates.id, id));
          expect(
            await send(COMPOSE_COMMANDS.updateTemplate, { id, name: 'Mine now' }),
          ).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
          // Shared templates are usable by every member.
          expect(
            await fillTemplate(handle.db, identity, id, { recipient: null, sender: null }),
          ).toMatchObject({ html: '<p>Hi</p>' });
        } finally {
          await remote.close();
        }
      });

      it('fills variables escaped, from the last display name seen', async () => {
        const id = newId('tpl');
        await applied(COMPOSE_COMMANDS.createTemplate, {
          id,
          name: 'Hello',
          subject: 'Hello {{recipient.name}}',
          body: {
            doc: {
              type: 'doc',
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'Hi {{recipient.first_name}}, ' }],
                },
              ],
            },
            html: '<p>Hi {{recipient.name}}: {{recipient.first_name}}</p><p>{{sender.first_name}}</p>',
            text: '',
          },
        });
        // Variables inside attributes are refused at save, in the HTML and in the editor doc.
        for (const body of [
          { doc: null, html: '<a href="https://x.test/{{recipient.name}}">x</a>', text: '' },
          {
            doc: {
              type: 'doc',
              content: [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: 'x',
                      marks: [{ type: 'link', attrs: { href: 'mailto:{{recipient.name}}' } }],
                    },
                  ],
                },
              ],
            },
            html: '<p>x</p>',
            text: 'x',
          },
        ]) {
          expect(
            await rejected(COMPOSE_COMMANDS.createTemplate, { id: newId('tpl'), name: 'A', body }),
          ).toMatchObject({ code: 'bad_request' });
        }
        await handle.db.transaction((tx) =>
          recordReceived(tx, identity, [
            { address: 'eve@example.test', name: '<b>Eve</b> "Evil"\r\nBcc: x', at: new Date() },
          ]),
        );
        const filled = await fillTemplate(handle.db, identity, id, {
          recipient: { email: 'Eve@example.test', name: 'Header Name' },
          sender: { name: null },
        });
        expect(filled!.subject).toBe('Hello <b>Eve</b> "Evil" Bcc: x');
        expect(filled!.html).toBe(
          '<p>Hi &lt;b&gt;Eve&lt;/b&gt; &quot;Evil&quot; Bcc: x: &lt;b&gt;Eve&lt;/b&gt;</p><p>{{sender.first_name}}</p>',
        );
        expect(filled!.unresolved).toEqual(['sender.first_name']);
        expect(
          (filled!.doc as { content: { content: { text: string }[] }[] }).content[0]!.content[0]!
            .text,
        ).toBe('Hi <b>Eve</b>, ');
        expect(fillTemplateDoc({ type: 'text', text: '{{unknown.var}} x' }, {}).unresolved).toEqual(
          ['unknown.var'],
        );
        // Attribute variables in a doc stay as written and count as unresolved.
        const linked = fillTemplateDoc(
          {
            type: 'text',
            text: '{{recipient.name}}',
            marks: [{ type: 'link', attrs: { href: 'mailto:{{recipient.name}}' } }],
          },
          { 'recipient.name': 'Ada' },
        );
        expect(linked.doc).toEqual({
          type: 'text',
          text: 'Ada',
          marks: [{ type: 'link', attrs: { href: 'mailto:{{recipient.name}}' } }],
        });
        expect(linked.unresolved).toEqual(['recipient.name']);
        const other = await otherIdentity(handle);
        expect(
          await fillTemplate(handle.db, other, id, { recipient: null, sender: null }),
        ).toBeNull();
      });
    });
  });
}
