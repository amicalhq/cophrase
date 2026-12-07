// SPDX-License-Identifier: AGPL-3.0-only

// Compose seams: the compose tables and their constraints, the snapshot readers for the
// new entities, contact recording, compose job registration and costs.
import {
  Draft,
  SendAsAlias,
  Signature,
  Template,
  type SnapshotResponse,
} from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { referencedBlobs } from '@cophrase/server';
import { mailBlobReadable, mailBlobReferences } from '../src/blob-references.ts';
import { recordReceived, recordSent } from '../src/contacts/record.ts';
import { mailModule } from '../src/module.ts';
import { onSent, onSyncedSent } from '../src/hooks.ts';
import { upsertMessages, type MailboxRef } from '../src/repository.ts';
import {
  contactAddresses,
  draftAttachments,
  drafts,
  messages,
  sendAsAliases,
  signatures,
  templates,
} from '../src/schema.ts';
import { composeCost, createMailSync } from '../src/sync/index.ts';
import { DRAFTS_JOB, FOLLOW_UP_JOB, IDENTITIES_JOB, SEND_JOB } from '../src/sync/schedule.ts';
import {
  DRIVERS,
  addMailbox,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
} from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`compose seams on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle));
      gmail = await addMailbox(handle, identity, { address: 'me@example.test' });
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    const snapshot = async <T>(entity: string, scopeType: string, scopeId: string) => {
      const response = await getJson<SnapshotResponse>(
        app,
        `/v1/snapshot?entity=${entity}&scopeType=${scopeType}&scopeId=${scopeId}`,
      );
      expect(response.status).toBe(200);
      return response.body.rows.map((row) => row.data as T);
    };

    it('stores a reply draft by provider identity and serves it with its thread', async () => {
      const parent = message({ providerMessageId: 'parent-1', providerThreadId: 'thread-1' });
      const stored = await handle.db.transaction((tx) => upsertMessages(tx, gmail, [parent]));
      const [row] = await handle.db
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.id, stored.messageIds.get('parent-1')!));
      const threadId = row!.threadId;
      const draftId = newId('drf');
      const blobId = newId('blb');
      await handle.db.insert(drafts).values({
        id: draftId,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'reply',
        addresses: { to: [{ email: 'alice@example.test' }], cc: [], bcc: [] },
        subject: 'Re: Plans',
        parentMailboxId: gmail.id,
        parentProviderMessageId: 'parent-1',
        parentProviderThreadId: 'thread-1',
        quoteMailboxId: gmail.id,
        quoteProviderMessageId: 'parent-1',
        quoteProviderThreadId: 'thread-1',
        quoteMode: 'collapsed',
        rfcMessageId: '<0190f000-0000-7000-8000-000000000001@example.test>',
        revision: 1,
      });
      await handle.db.insert(draftAttachments).values({
        draftId,
        position: 0,
        organizationId: identity.organizationId,
        blobId,
        filename: 'notes.txt',
        mimeType: 'text/plain',
        size: 12,
      });

      const [draft] = await snapshot<Draft>('draft', 'user', identity.userId);
      expect(Draft.parse(draft)).toMatchObject({
        id: draftId,
        kind: 'reply',
        state: 'editing',
        threadId,
        parent: {
          mailboxId: gmail.id,
          providerMessageId: 'parent-1',
          providerThreadId: 'thread-1',
        },
        quote: { mode: 'collapsed' },
        attachments: [{ blobId, filename: 'notes.txt', inline: false, contentId: null }],
        providerSync: 'pending',
      });
    });

    it('refuses half a provider identity and a queued draft without send_at', async () => {
      const base = {
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'reply' as const,
        rfcMessageId: '<x@example.test>',
      };
      await expect(
        handle.db.insert(drafts).values({
          ...base,
          id: newId('drf'),
          parentMailboxId: gmail.id,
          parentProviderMessageId: 'only-the-message',
        }),
      ).rejects.toThrow();
      await expect(
        handle.db
          .insert(drafts)
          .values({ ...base, id: newId('drf'), kind: 'new', state: 'queued' }),
      ).rejects.toThrow();
      await expect(
        handle.db.execute(
          sql`insert into mail.drafts (id, organization_id, user_id, mailbox_id, kind, rfc_message_id)
            values ('drf_bad', ${identity.organizationId}, ${identity.userId}, ${gmail.id}, 'new', '<y@x>')`,
        ),
      ).rejects.toThrow();
    });

    it('serves signatures, private and shared templates, and send-as aliases', async () => {
      const aliasId = newId('sas');
      const signatureId = newId('sig');
      await handle.db.insert(signatures).values({
        id: signatureId,
        organizationId: identity.organizationId,
        userId: identity.userId,
        name: 'Work',
        html: '<p>— Me</p>',
        revision: 1,
      });
      await handle.db.insert(sendAsAliases).values({
        id: aliasId,
        organizationId: identity.organizationId,
        mailboxId: gmail.id,
        address: 'me@example.test',
        isPrimary: true,
        isDefault: true,
        defaultSignatureId: signatureId,
        revision: 1,
      });
      const privateId = newId('tpl');
      const sharedId = newId('tpl');
      await handle.db.insert(templates).values([
        {
          id: privateId,
          organizationId: identity.organizationId,
          userId: identity.userId,
          name: 'Thanks',
          html: '<p>Thanks {{recipient.first_name}}</p>',
          revision: 1,
        },
        {
          id: sharedId,
          organizationId: identity.organizationId,
          userId: identity.userId,
          visibility: 'organization',
          name: 'Support reply',
          revision: 1,
        },
      ]);

      expect(
        (await snapshot<Signature>('signature', 'user', identity.userId)).map(
          (s) => Signature.parse(s).id,
        ),
      ).toEqual([signatureId]);
      expect(
        (await snapshot<Template>('template', 'user', identity.userId)).map((t) => t.id),
      ).toEqual([privateId]);
      expect(
        (await snapshot<Template>('template', 'organization', identity.organizationId)).map(
          (t) => Template.parse(t).id,
        ),
      ).toEqual([sharedId]);
      const [alias] = await snapshot<SendAsAlias>('send_as_alias', 'mailbox', gmail.id);
      expect(SendAsAlias.parse(alias)).toMatchObject({
        id: aliasId,
        source: 'provider',
        verified: true,
        defaultSignatureId: signatureId,
      });
    });

    it('keeps draft provenance: created_by in the feed, the AI original only in the row', async () => {
      const id = newId('drf');
      await handle.db.insert(drafts).values({
        id,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'new',
        rfcMessageId: '<prov@example.test>',
        createdBy: 'ai',
        aiRunId: 'run_01m6k0aq2qf25rfww3vcff8xnb',
        aiOriginal: { html: '<p>Proposed</p>' },
        revision: 1,
      });
      const feed = await snapshot<Draft>('draft', 'user', identity.userId);
      const row = feed.find((draft) => draft.id === id)!;
      expect(row.createdBy).toBe('ai');
      expect(row).not.toHaveProperty('aiOriginal');
      expect(row).not.toHaveProperty('aiRunId');
      const [defaulted] = await handle.db
        .insert(drafts)
        .values({
          id: newId('drf'),
          organizationId: identity.organizationId,
          userId: identity.userId,
          mailboxId: gmail.id,
          kind: 'new',
          rfcMessageId: '<plain@example.test>',
        })
        .returning({ createdBy: drafts.createdBy });
      expect(defaulted?.createdBy).toBe('user');
      await expect(
        handle.db.execute(sql`update mail.drafts set created_by = 'robot' where id = ${id}`),
      ).rejects.toThrow();
      const checks = await handle.db.execute(
        sql`select conname from pg_constraint where conname = 'thread_states_remind_set_by_check'`,
      );
      expect((checks as { rows: unknown[] }).rows).toHaveLength(1);
    });

    it('counts a sent draft once: at send, not again when its Sent copy syncs', async () => {
      const owner = { id: gmail.id, organizationId: identity.organizationId };
      const draftId = newId('drf');
      await handle.db.insert(drafts).values({
        id: draftId,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'new',
        rfcMessageId: '<sent.once@example.test>',
        state: 'sent',
        sentAt: new Date('2026-11-03T09:00:00Z'),
        sentProviderMessageId: 'sent-once',
        sentProviderThreadId: 'sent-thread',
        revision: 2,
      });
      const to = [{ name: 'Dora', email: 'dora@example.test' }];
      await handle.db.transaction((tx) =>
        onSent(tx, {
          mailbox: owner,
          userId: identity.userId,
          draftId,
          kind: 'new',
          parent: null,
          providerMessageId: 'sent-once',
          providerThreadId: 'sent-thread',
          rfcMessageId: '<sent.once@example.test>',
          from: { email: 'me@example.test' },
          to,
          cc: [],
          bcc: [],
          subject: 'Hello',
          sentAt: new Date('2026-11-03T09:00:00Z'),
          createdBy: 'user',
          aiRunId: null,
        }),
      );
      const synced = (providerMessageId: string, rfcMessageId: string) => ({
        messageId: newId('msg'),
        threadId: null,
        providerMessageId,
        rfcMessageId,
        from: { email: 'me@example.test' },
        to,
        cc: [],
        bcc: [],
        internalDate: new Date('2026-11-03T09:00:05Z'),
        fromAuthenticated: true,
        listMail: false,
        listId: null,
        folders: ['sent' as const],
        calendarMethod: null,
        calendarPart: null,
      });
      await handle.db.transaction((tx) =>
        onSyncedSent(tx, {
          mailbox: owner,
          userId: identity.userId,
          self: 'me@example.test',
          canAuthenticate: true,
          incremental: true,
          messages: [
            // Our own send, echoed by sync: not counted again.
            synced('sent-once', '<sent.once@example.test>'),
            // Sent from another client: counted.
            synced('elsewhere', '<elsewhere@example.test>'),
          ],
        }),
      );
      // A draft still `sending` whose Sent copy syncs first, with the Message-ID rewritten by the
      // provider: matched by its provider message ID, not counted at sync.
      await handle.db.insert(drafts).values({
        id: newId('drf'),
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'new',
        rfcMessageId: '<ours.sending@example.test>',
        state: 'sending',
        sendAt: new Date('2026-11-03T09:10:00Z'),
        providerDraftId: 'r-draft-1',
        providerMessageIds: ['gmail-msg-1'],
        revision: 3,
      });
      await handle.db.transaction((tx) =>
        onSyncedSent(tx, {
          mailbox: owner,
          userId: identity.userId,
          self: 'me@example.test',
          canAuthenticate: true,
          incremental: true,
          messages: [synced('gmail-msg-1', '<rewritten@mail.gmail.test>')],
        }),
      );
      const [row] = await handle.db
        .select({ sentCount: contactAddresses.sentCount })
        .from(contactAddresses)
        .where(
          and(
            eq(contactAddresses.organizationId, identity.organizationId),
            eq(contactAddresses.address, 'dora@example.test'),
          ),
        );
      expect(row?.sentCount).toBe(2);
    });

    it('links one local draft per provider draft', async () => {
      const base = {
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'new' as const,
        rfcMessageId: '<dup@example.test>',
        providerDraftId: 'r-unique',
      };
      await handle.db.insert(drafts).values({ ...base, id: newId('drf') });
      await expect(
        handle.db.insert(drafts).values({ ...base, id: newId('drf') }),
      ).rejects.toThrow();
    });

    it('reports blobs that drafts, signatures and templates reference', async () => {
      const [inDraft, inSignature, inTemplate, loose] = [
        newId('blb'),
        newId('blb'),
        newId('blb'),
        newId('blb'),
      ];
      const draftId = newId('drf');
      await handle.db.insert(drafts).values({
        id: draftId,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'new',
        rfcMessageId: '<blobs@example.test>',
        state: 'failed',
        failureCode: 'provider',
      });
      const attachment = (blobId: string) => ({
        blobId,
        filename: 'a.png',
        mimeType: 'image/png',
        size: 1,
        inline: true,
        contentId: 'a@x',
      });
      await handle.db.insert(draftAttachments).values({
        draftId,
        position: 0,
        organizationId: identity.organizationId,
        blobId: inDraft,
        filename: 'a.bin',
        mimeType: 'application/octet-stream',
        size: 1,
      });
      await handle.db.insert(signatures).values({
        id: newId('sig'),
        organizationId: identity.organizationId,
        userId: identity.userId,
        name: 'With logo',
        attachments: [attachment(inSignature)],
      });
      await handle.db.insert(templates).values({
        id: newId('tpl'),
        organizationId: identity.organizationId,
        userId: identity.userId,
        name: 'With image',
        attachments: [attachment(inTemplate)],
      });
      const referenced = await referencedBlobs([mailModule], handle.db, identity.organizationId, [
        inDraft,
        inSignature,
        inTemplate,
        loose,
      ]);
      expect([...referenced].sort()).toEqual([inDraft, inSignature, inTemplate].sort());
      // Another organization sees none of them.
      expect((await mailBlobReferences(handle.db, newId('org'), [inDraft, inSignature])).size).toBe(
        0,
      ); // The caller reads the blobs their own rows reference; another user of the workspace none.
      const own = await mailBlobReadable(
        handle.db,
        { organizationId: identity.organizationId, userId: identity.userId },
        [inDraft, inSignature, inTemplate, loose],
      );
      expect([...own].sort()).toEqual([inDraft, inSignature, inTemplate].sort());
      const someoneElse = await mailBlobReadable(
        handle.db,
        { organizationId: identity.organizationId, userId: newId('usr') },
        [inDraft, inSignature, inTemplate],
      );
      expect(someoneElse.size).toBe(0);
    });

    it('records sent and received contacts with the latest display name', async () => {
      const owner = { organizationId: identity.organizationId, userId: identity.userId };
      const t0 = new Date('2026-11-01T10:00:00Z');
      const t1 = new Date('2026-11-02T10:00:00Z');
      await recordSent(handle.db, owner, [
        { address: 'Bob@Example.test', name: 'Bob', at: t0 },
        { address: 'bob@example.test', at: t1 },
        { address: 'not-an-address', at: t1 },
      ]);
      await recordReceived(handle.db, owner, [
        { address: 'bob@example.test', name: 'Robert', at: t1 },
      ]);
      const [row] = await handle.db
        .select()
        .from(contactAddresses)
        .where(
          and(
            eq(contactAddresses.organizationId, identity.organizationId),
            eq(contactAddresses.address, 'bob@example.test'),
          ),
        );
      expect(row).toMatchObject({
        sentCount: 2,
        receivedCount: 1,
        displayName: 'Robert',
        hiddenAt: null,
      });
      expect(row!.lastSentAt?.toISOString()).toBe(t1.toISOString());
      expect(row!.lastReceivedAt?.toISOString()).toBe(t1.toISOString());
      const all = await handle.db
        .select({ address: contactAddresses.address })
        .from(contactAddresses)
        .where(eq(contactAddresses.organizationId, identity.organizationId));
      expect(all.map((entry) => entry.address)).not.toContain('not-an-address');
    });
  });
}

describe('compose job registration and costs', () => {
  it('registers the compose job kinds', async () => {
    const sync = createMailSync({
      credentials: {
        get: () => Promise.reject(new Error('unused')),
        refresh: () => Promise.reject(new Error('unused')),
        markInvalid: () => Promise.resolve(),
      } as never,
    });
    for (const kind of [SEND_JOB, DRAFTS_JOB, FOLLOW_UP_JOB, IDENTITIES_JOB]) {
      expect(sync.jobs[kind], kind).toBeDefined();
    }
    expect(sync.jobs[SEND_JOB]?.interactive).toBe(true);
    await sync.close();
  });

  it('prices compose calls per provider', () => {
    const message = {
      attachments: [{ size: 1024 }, { size: 9 * 1024 * 1024 }],
    };
    // Gmail: drafts.update + drafts.send = 115 units = 23 tokens; drafts.create 10 = 2.
    expect(composeCost('gmail', 'send', [message, { draft: {} }])).toBe(23);
    expect(composeCost('gmail', 'saveDraft', [message])).toBe(2);
    expect(composeCost('gmail', 'saveDraft', [message, {}])).toBe(3);
    expect(composeCost('gmail', 'listIdentities', [])).toBe(1);
    // Graph: create + PATCH, one small attachment, an upload session of three ranges.
    expect(composeCost('microsoft', 'saveDraft', [message])).toBe(2 + 1 + 1 + 3);
    expect(composeCost('imap', 'send', [message])).toBe(3);
  });
});
