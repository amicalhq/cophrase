// SPDX-License-Identifier: AGPL-3.0-only

// Blob collection with the mail module: blobs a draft references (in every state, including a
// queued send inside its undo window and a scheduled send), a signature or a template are never
// collected; unreferenced ones are, and only in their own organization.
import { blobs as blobsTable, type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  BlobService,
  FilesystemBlobStore,
  collectBlobs,
  createPlatformModule,
  type BlobRecord,
  type ServerModule,
} from '@cophrase/server';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mailModule } from '../src/module.ts';
import type { MailboxRef } from '../src/repository.ts';
import { draftAttachments, drafts, signatures, templates } from '../src/schema.ts';
import {
  DRIVERS,
  addMailbox,
  createMailApp,
  createMailDatabase,
  otherIdentity,
} from './helpers.ts';

const DAY = 24 * 3_600_000;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`blob collection with drafts on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    let root: string;
    let service: BlobService;
    let modules: ServerModule[];

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'cophrase-mail-blobs-'));
      service = new BlobService({ store: new FilesystemBlobStore({ root }) });
      modules = [createPlatformModule({ blobs: service }), mailModule];
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle));
      gmail = await addMailbox(handle, identity, { address: 'me@example.test' });
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
      await rm(root, { recursive: true, force: true });
    });

    const put = (text: string, organizationId: Id<'org'> = identity.organizationId) =>
      service.put(handle.db, organizationId, Buffer.from(text), { declaredType: 'text/plain' });

    async function draftWith(
      blob: BlobRecord,
      state: 'editing' | 'queued' | 'sending' | 'sent' | 'failed',
      extra: { scheduled?: boolean } = {},
    ) {
      const id = newId('drf');
      await handle.db.insert(drafts).values({
        id,
        organizationId: identity.organizationId,
        userId: identity.userId,
        mailboxId: gmail.id,
        kind: 'new',
        rfcMessageId: `<${id}@example.test>`,
        state,
        scheduled: extra.scheduled ?? false,
        ...(state === 'queued' || state === 'sending'
          ? { sendAt: new Date(Date.now() + (extra.scheduled ? 7 * DAY : 10_000)) }
          : {}),
        ...(state === 'failed' ? { failureCode: 'provider' } : {}),
      });
      await handle.db.insert(draftAttachments).values({
        draftId: id,
        position: 0,
        organizationId: identity.organizationId,
        blobId: blob.id,
        filename: 'file.txt',
        mimeType: 'text/plain',
        size: blob.size,
      });
      return id;
    }

    it('keeps every blob a draft, signature or template references', async () => {
      const queued = await put('queued send');
      const scheduled = await put('scheduled send');
      const sending = await put('sending');
      const editing = await put('editing');
      const failed = await put('failed');
      const sent = await put('sent');
      const inSignature = await put('signature logo');
      const inTemplate = await put('template image');
      const loose = await put('loose');
      const otherOrg = await otherIdentity(handle);
      const elsewhere = await put('elsewhere', otherOrg.organizationId);

      await draftWith(queued, 'queued');
      await draftWith(scheduled, 'queued', { scheduled: true });
      await draftWith(sending, 'sending');
      await draftWith(editing, 'editing');
      await draftWith(failed, 'failed');
      await draftWith(sent, 'sent');
      const attachment = (blob: BlobRecord) => ({
        blobId: blob.id,
        filename: 'a.png',
        mimeType: 'image/png',
        size: blob.size,
        inline: true,
        contentId: 'a@x',
      });
      await handle.db.insert(signatures).values({
        id: newId('sig'),
        organizationId: identity.organizationId,
        userId: identity.userId,
        name: 'Logo',
        attachments: [attachment(inSignature)],
      });
      await handle.db.insert(templates).values({
        id: newId('tpl'),
        organizationId: identity.organizationId,
        userId: identity.userId,
        name: 'Image',
        attachments: [attachment(inTemplate)],
      });
      // A draft in another organization referencing `loose`'s id must not protect it.
      await handle.db.insert(draftAttachments).values({
        draftId: await draftWith(editing, 'editing'),
        position: 1,
        organizationId: otherOrg.organizationId,
        blobId: loose.id,
        filename: 'x',
        mimeType: 'text/plain',
        size: 1,
      });

      const result = await collectBlobs(handle.db, service, modules, { now: Date.now() + 2 * DAY });
      expect(result).toMatchObject({ removedBlobs: 2, keptBlobs: 8 });
      const left = new Set((await handle.db.select().from(blobsTable)).map((row) => row.id));
      for (const blob of [
        queued,
        scheduled,
        sending,
        editing,
        failed,
        sent,
        inSignature,
        inTemplate,
      ]) {
        expect(left.has(blob.id)).toBe(true);
        expect(await service.store.head(blob.storageKey)).not.toBeNull();
      }
      for (const blob of [loose, elsewhere]) {
        expect(left.has(blob.id)).toBe(false);
        expect(await service.store.head(blob.storageKey)).toBeNull();
      }
    });
  });
}
