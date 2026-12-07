// SPDX-License-Identifier: AGPL-3.0-only

// Outlook inline images end to end: Graph leaves them out of `hasAttachments`, so metadata sync
// never lists them. They reach the attachment rows when a body referencing them is fetched
// (prefetch or open). Covers both, the CID route, adopted drafts, forwards, later syncs that must
// not delete them, and attachment lists that fail or are refused.
import type { DraftDetail } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDrafts } from '../src/drafts/job.ts';
import { draftsPayload } from '../src/drafts/rows.ts';
import { encodePathSegment } from '../src/module.ts';
import { attachments, drafts, messages } from '../src/schema.ts';
import { loadMailbox } from '../src/sync/engine.ts';
import { DRIVERS, createMailDatabase, getJson } from './helpers.ts';
import { mailboxRow, mailboxSyncState } from './sync-helpers.ts';
import { ALICE, sendHarness, type SendHarness } from './send-helpers.ts';

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const logo = { filename: 'logo.png', mimeType: 'image/png', content: PNG, contentId: 'logo@x' };
const report = {
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  content: new Uint8Array([37, 80, 68, 70]),
};
const WITH_IMAGE = '<p>Hi <img src="cid:logo@x"></p>';
const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe.runIf(driver.enabled)(`Outlook inline images (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: SendHarness;
    let count = 0;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      h = await sendHarness(handle, 'microsoft');
    });
    afterEach(async () => {
      await h.close();
      await handle.close();
    });

    const mail = (extra: Record<string, unknown> = {}) => {
      count += 1;
      return {
        from: ALICE,
        to: [{ email: h.address }],
        subject: `Message ${count}`,
        date: new Date(h.clock.now - 60_000),
        text: 'Hello',
        html: '<p>Hello</p>',
        messageId: `<inline-${count}-${h.clock.now}@example.test>`,
        ...extra,
      };
    };

    const stored = async (providerMessageId: string) => {
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, providerMessageId));
      return row;
    };

    const parts = (messageId: Id<'msg'>) =>
      handle.db.select().from(attachments).where(eq(attachments.messageId, messageId));

    const cidImage = (messageId: Id<'msg'>, contentId = 'logo@x') =>
      h.app.inject({
        method: 'GET',
        url: `/v1/mail/blobs/messages/${messageId}/cid/${encodePathSegment(contentId)}`,
      });

    const attachmentLists = () =>
      h.graph.requests.filter((request) => /\/attachments(\?|$)/.test(request.url)).length;

    it('stores an inline-only message and serves its image through the CID route', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo] }));
      await h.syncNow();
      const row = (await stored(id))!;
      expect(await parts(row.id)).toMatchObject([
        { filename: 'logo.png', contentId: 'logo@x', inline: true },
      ]);
      // An inline image is not a paperclip.
      expect(row.hasAttachments).toBe(false);
      const image = await cidImage(row.id);
      expect(image.statusCode).toBe(200);
      expect(image.headers['content-type']).toContain('image/png');
      expect(Array.from(image.rawPayload)).toEqual(Array.from(PNG));
    });

    it('stores both parts of a message with a file and an inline image', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo, report] }));
      await h.syncNow();
      const row = (await stored(id))!;
      expect(row.hasAttachments).toBe(true);
      const rows = await parts(row.id);
      expect(rows.map((part) => [part.filename, part.inline]).sort()).toEqual([
        ['logo.png', true],
        ['report.pdf', false],
      ]);
      expect((await cidImage(row.id)).statusCode).toBe(200);
    });

    it('lists attachments only for messages that have some or reference some', async () => {
      await Promise.all([h.graph.addMessage(mail()), h.graph.addMessage(mail())]);
      await h.graph.addMessage(mail({ text: 'plain', html: undefined }));
      await h.syncNow();
      expect(attachmentLists()).toBe(0);
      await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo] }));
      await h.syncNow();
      expect(attachmentLists()).toBe(1);
    });

    it('finds inline parts when a body older than prefetch is opened', async () => {
      const old = new Date(h.clock.now - 45 * DAY);
      const id = await h.graph.addMessage(
        mail({ date: old, html: WITH_IMAGE, attachments: [logo] }),
      );
      await h.syncNow();
      const row = (await stored(id))!;
      expect(await parts(row.id)).toEqual([]);
      const opened = await h.app.inject({
        method: 'GET',
        url: `/v1/mail/messages/${row.id}/body`,
      });
      expect(opened.statusCode).toBe(200);
      expect(await parts(row.id)).toMatchObject([{ contentId: 'logo@x', inline: true }]);
    });

    it('serves a CID image of a message whose body nobody opened yet', async () => {
      const old = new Date(h.clock.now - 45 * DAY);
      const id = await h.graph.addMessage(
        mail({ date: old, html: WITH_IMAGE, attachments: [logo] }),
      );
      await h.syncNow();
      const image = await cidImage((await stored(id))!.id);
      expect(image.statusCode).toBe(200);
      expect(Array.from(image.rawPayload)).toEqual(Array.from(PNG));
    });

    it('lists again after a failed list, when the image is asked for', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo] }));
      h.graph.failAttachmentLists(500);
      await h.syncNow();
      const row = (await stored(id))!;
      expect(await parts(row.id)).toEqual([]);
      expect((await cidImage(row.id)).statusCode).toBe(404);
      h.graph.failAttachmentLists(null);
      expect((await cidImage(row.id)).statusCode).toBe(200);
    });

    it('keeps inline parts found from the body through later metadata syncs', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo] }));
      await h.syncNow();
      const row = (await stored(id))!;
      expect(await parts(row.id)).toHaveLength(1);
      h.graph.setFlags(id, { starred: true });
      h.clock.now += 120_000;
      await h.syncNow();
      expect((await stored(id))!.starred).toBe(true);
      expect(await parts(row.id)).toHaveLength(1);
      expect((await cidImage(row.id)).statusCode).toBe(200);
    });

    it('reads every page of a long attachment list', async () => {
      const images = Array.from({ length: 12 }, (_, i) => ({
        ...logo,
        filename: `image-${i}.png`,
        contentId: `image-${i}@x`,
      }));
      const html = images.map((image) => `<img src="cid:${image.contentId}">`).join('');
      const id = await h.graph.addMessage(mail({ html, attachments: images }));
      await h.syncNow();
      const row = (await stored(id))!;
      expect(await parts(row.id)).toHaveLength(12);
      expect((await cidImage(row.id, 'image-11@x')).statusCode).toBe(200);
    });

    it('does not record a transient list failure as no attachments', async () => {
      const id = await h.graph.addMessage(mail({ attachments: [report] }));
      h.graph.failAttachmentLists(500);
      await h.sync.engine.syncMailbox(handle.db, h.mailbox.id).catch(() => undefined);
      // The batch failed, so the message waits for a run that can read its attachments.
      expect(await stored(id)).toBeUndefined();
      h.graph.failAttachmentLists(null);
      await h.syncNow();
      expect(await parts((await stored(id))!.id)).toHaveLength(1);
    });

    it('keeps stored attachments when a later list fails', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo, report] }));
      await h.syncNow();
      const row = (await stored(id))!;
      h.graph.setFlags(id, { starred: true });
      h.clock.now += 120_000;
      h.graph.failAttachmentLists(500);
      await h.sync.engine.syncMailbox(handle.db, h.mailbox.id).catch(() => undefined);
      expect(await parts(row.id)).toHaveLength(2);
      h.graph.failAttachmentLists(null);
      await h.syncNow();
      expect(await parts(row.id)).toHaveLength(2);
    });

    it('stores a message whose list is refused, without blocking the page', async () => {
      const refused = await h.graph.addMessage(mail({ attachments: [report] }));
      const fine = await h.graph.addMessage(mail({ attachments: [report] }));
      h.graph.failAttachmentLists(403, [refused]);
      await h.syncNow();
      const row = (await stored(refused))!;
      // Its paperclip stays: Graph said it has attachments.
      expect(row.hasAttachments).toBe(true);
      expect(await parts(row.id)).toEqual([]);
      expect(await parts((await stored(fine))!.id)).toHaveLength(1);
      expect((await mailboxRow(handle, h.mailbox.id))?.status).not.toBe('error');
      expect((await mailboxSyncState(handle.db, h.mailbox))?.errorCode).toBeNull();
    });

    it('never deletes stored attachments because a list is refused', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo, report] }));
      await h.syncNow();
      const row = (await stored(id))!;
      h.graph.setFlags(id, { starred: true });
      h.clock.now += 120_000;
      h.graph.failAttachmentLists(403, [id]);
      await h.syncNow();
      expect((await stored(id))!.starred).toBe(true);
      expect((await stored(id))!.hasAttachments).toBe(true);
      expect(await parts(row.id)).toHaveLength(2);
    });

    it('adopts a draft made elsewhere with its inline image', async () => {
      const key = await h.graph.addMessage(
        mail({ from: { email: h.address }, to: [ALICE], html: WITH_IMAGE, attachments: [logo] }),
        h.graph.wellKnownId('drafts'),
        { isDraft: true },
      );
      await h.syncNow();
      const mailbox = (await loadMailbox(handle.db, h.mailbox.id))!;
      await runDrafts(
        {
          db: handle.db,
          mailbox,
          adapter: await h.sync.engine.adapterFor(handle.db, mailbox),
          options: {
            blobs: h.blobs,
            fetchBlob: h.sync.fetchBlob,
            fetchBody: h.sync.fetchBody,
            fetchAttachments: h.sync.fetchAttachments,
          },
          now: () => h.clock.now,
        },
        draftsPayload({ mailboxId: h.mailbox.id, reconcile: true }),
      );
      const [draft] = await handle.db
        .select()
        .from(drafts)
        .where(and(eq(drafts.mailboxId, h.mailbox.id), eq(drafts.providerDraftId, key)));
      const detail = await getJson<DraftDetail>(h.app, `/v1/mail/drafts/${draft!.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.draft.attachments).toMatchObject([
        { filename: 'logo.png', inline: true, contentId: 'logo@x' },
      ]);
    });

    it('forwards an image Graph lists with a size unlike its bytes', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo] }));
      await h.syncNow();
      const parent = (await stored(id))!;
      await handle.db
        .update(attachments)
        .set({ size: PNG.byteLength + 200 })
        .where(eq(attachments.messageId, parent.id));
      const draftId = newId('drf');
      await h.applied('mail.draft.create', {
        id: draftId,
        kind: 'forward',
        parentMessageId: parent.id,
      });
      await handle.db
        .update(drafts)
        .set({ addresses: { to: [ALICE], cc: [], bcc: [] } })
        .where(eq(drafts.id, draftId));
      await h.applied('mail.draft.send', { id: draftId });
      h.clock.now += 10_000;
      await h.run();
      expect(await h.draftRow(draftId)).toMatchObject({ state: 'sent', failureCode: null });
    });

    it('forwards an inline-only message with its image', async () => {
      const id = await h.graph.addMessage(mail({ html: WITH_IMAGE, attachments: [logo] }));
      await h.syncNow();
      const draftId = newId('drf');
      await h.applied('mail.draft.create', {
        id: draftId,
        kind: 'forward',
        parentMessageId: (await stored(id))!.id,
      });
      await handle.db
        .update(drafts)
        .set({ addresses: { to: [ALICE], cc: [], bcc: [] } })
        .where(eq(drafts.id, draftId));
      await h.applied('mail.draft.send', { id: draftId });
      h.clock.now += 10_000;
      await h.run();
      const sent = await h.draftRow(draftId);
      expect(sent.state).toBe('sent');
      const copy = (await stored(sent.sentProviderMessageId!))!;
      // The sent copy has the image: reading it finds the part, as for any Outlook message.
      expect((await cidImage(copy.id)).statusCode).toBe(200);
      expect(await parts(copy.id)).toMatchObject([{ inline: true, contentId: 'logo@x' }]);
    });
  });
}
