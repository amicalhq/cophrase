// SPDX-License-Identifier: AGPL-3.0-only

// Calendar replies (iMIP) through the send pipeline: `queueCalendarReply` queues a reply draft
// with its `text/calendar` part; the send job sends it as is (no provider draft saved first),
// once, with the part as `method=REPLY`, in the invitation's thread; the draft is never edited
// (save and unsend refuse it); Outlook mailboxes are refused (Graph's send refuses iMIP parts).
import type { CommandContext } from '@cophrase/server';
import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '@cophrase/db';
import { queueCalendarReply } from '../src/send/imip.ts';
import { upsertMessages } from '../src/repository.ts';
import { drafts, messages } from '../src/schema.ts';
import { DRIVERS, createMailDatabase, message } from './helpers.ts';
import { sendHarness, type SendHarness } from './send-helpers.ts';

const REPLY = [
  'BEGIN:VCALENDAR',
  'PRODID:-//CoPhrase//Calendar//EN',
  'VERSION:2.0',
  'METHOD:REPLY',
  'BEGIN:VEVENT',
  'UID:uid-1@example.com',
  'SEQUENCE:2',
  'DTSTAMP:20261104T120000Z',
  'ORGANIZER:mailto:olga@example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED:mailto:me@cophrase.test',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar replies (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: SendHarness;

    afterEach(async () => {
      await h?.close();
      await handle?.close();
    });

    /** The invitation at the provider (Gmail) or only locally (Outlook is refused before sending). */
    async function invitation(harness: SendHarness) {
      const input = {
        from: { name: 'Olga', email: 'olga@example.com' },
        to: [{ email: harness.address }],
        subject: 'Invitation: Planning',
        date: new Date(harness.clock.now - 60_000),
        text: 'You are invited',
        messageId: `<inv-${newId('msg').slice(4, 14)}@example.com>`,
      };
      if (harness.provider === 'gmail') {
        harness.gmail.insertMessage(input);
        await harness.syncNow();
      } else {
        await handle.db.transaction((tx) =>
          upsertMessages(tx, harness.mailbox, [
            message({ rfcMessageId: input.messageId, from: input.from, to: input.to }),
          ]),
        );
      }
      const [row] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.rfcMessageId, input.messageId));
      return row!;
    }

    function queue(harness: SendHarness, parentMessageId: (typeof messages.$inferSelect)['id']) {
      const recorded: unknown[] = [];
      const ctx = {
        userId: harness.identity.userId,
        organizationId: harness.identity.organizationId,
        recordChange: (change: unknown) => recorded.push(change),
      } as unknown as CommandContext;
      return handle.db.transaction((tx) =>
        queueCalendarReply(
          tx,
          ctx,
          {
            parentMessageId,
            to: { email: 'olga@example.com', name: 'Olga' },
            subject: 'Accepted: Planning',
            text: 'Me has accepted "Planning".',
            icalEvent: { method: 'REPLY', content: REPLY },
          },
          harness.clock.now,
        ),
      );
    }

    describe('Gmail', () => {
      beforeEach(async () => {
        handle = await createMailDatabase(driver);
        h = await sendHarness(handle, 'gmail');
      });

      it('sends the reply once with its text/calendar part, without a provider draft', async () => {
        const parent = await invitation(h);
        const queued = await queue(h, parent.id);
        expect(queued.change).toMatchObject({ entity: 'draft', entityId: queued.draftId });
        const row = await h.draftRow(queued.draftId);
        expect(row).toMatchObject({
          state: 'queued',
          kind: 'reply',
          providerSync: 'local_only',
          addresses: { to: [{ email: 'olga@example.com', name: 'Olga' }], cc: [], bcc: [] },
          inReplyTo: parent.rfcMessageId,
          parentProviderMessageId: parent.providerMessageId,
          icalEvent: { method: 'REPLY', content: REPLY },
        });
        await h.run();
        expect(h.deliveries()).toBe(1);
        expect(h.draftsCreated()).toBe(0);
        const sent = await h.draftRow(queued.draftId);
        expect(sent.state).toBe('sent');
        const raw = h.gmail.rawMessage(sent.sentProviderMessageId!);
        expect(raw).toMatch(/Content-Type: text\/calendar; charset=utf-8; method=REPLY/i);
        expect(raw).toContain(`In-Reply-To: ${parent.rfcMessageId}`);
        expect(raw).toContain('To: Olga <olga@example.com>');
        expect(h.gmail.delivery(sent.rfcMessageId)?.to).toEqual(['olga@example.com']);
        // A second run sends nothing more.
        await h.run();
        expect(h.deliveries()).toBe(1);
      });

      it('puts names and the subject on one line, so the reply is never refused for them', async () => {
        const parent = await invitation(h);
        const recorded: unknown[] = [];
        const ctx = {
          userId: h.identity.userId,
          organizationId: h.identity.organizationId,
          recordChange: (change: unknown) => recorded.push(change),
        } as unknown as CommandContext;
        const queued = await handle.db.transaction((tx) =>
          queueCalendarReply(
            tx,
            ctx,
            {
              parentMessageId: parent.id,
              to: { email: 'olga@example.com', name: 'Olga\r\nBcc: victim@example.com\tX' },
              subject: 'Accepted:\nPlanning',
              text: 'ok',
              icalEvent: { method: 'REPLY', content: REPLY },
            },
            h.clock.now,
          ),
        );
        const row = await h.draftRow(queued.draftId);
        expect(row.addresses.to).toEqual([
          { email: 'olga@example.com', name: 'Olga Bcc: victim@example.com X' },
        ]);
        expect(row.subject).toBe('Accepted: Planning');
        await h.run();
        expect((await h.draftRow(queued.draftId)).state).toBe('sent');
        expect(h.gmail.delivery(row.rfcMessageId)?.to).toEqual(['olga@example.com']);
      });

      it('fails a reply the MIME builder refuses at once, and it can be discarded', async () => {
        const parent = await invitation(h);
        const recorded: unknown[] = [];
        const ctx = {
          userId: h.identity.userId,
          organizationId: h.identity.organizationId,
          recordChange: (change: unknown) => recorded.push(change),
        } as unknown as CommandContext;
        // The part's METHOD does not match the part (the builder refuses it).
        const queued = await handle.db.transaction((tx) =>
          queueCalendarReply(
            tx,
            ctx,
            {
              parentMessageId: parent.id,
              to: { email: 'olga@example.com', name: 'Olga' },
              subject: 'Accepted: Planning',
              text: 'ok',
              icalEvent: {
                method: 'REPLY',
                content: REPLY.replace('METHOD:REPLY', 'METHOD:CANCEL'),
              },
            },
            h.clock.now,
          ),
        );
        await h.run();
        expect(await h.draftRow(queued.draftId)).toMatchObject({
          state: 'failed',
          failureCode: 'provider',
        });
        expect(h.deliveries()).toBe(0);
        const discarded = await h.command('mail.draft.discard', { id: queued.draftId });
        expect(discarded.status).toBe('applied');
        expect(await handle.db.select().from(drafts).where(eq(drafts.id, queued.draftId))).toEqual(
          [],
        );
      });

      it('never edits or unsends a calendar reply', async () => {
        const parent = await invitation(h);
        const queued = await queue(h, parent.id);
        const unsend = await h.command('mail.draft.unsend', { id: queued.draftId });
        expect(unsend).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
        await handle.db
          .update(drafts)
          .set({ state: 'editing' })
          .where(eq(drafts.id, queued.draftId));
        const save = await h.command('mail.draft.save', {
          id: queued.draftId,
          patch: { subject: 'Changed' },
        });
        expect(save.status).toBe('rejected');
        expect((await h.draftRow(queued.draftId)).subject).toBe('Accepted: Planning');
      });
    });

    describe('Outlook', () => {
      beforeEach(async () => {
        handle = await createMailDatabase(driver);
        h = await sendHarness(handle, 'microsoft');
      });

      it('refuses to queue a calendar reply (Graph send refuses iMIP parts)', async () => {
        const parent = await invitation(h);
        await expect(queue(h, parent.id)).rejects.toMatchObject({ code: 'capability_unavailable' });
        const rows = await handle.db
          .select()
          .from(drafts)
          .where(eq(drafts.mailboxId, h.mailbox.id));
        expect(rows).toEqual([]);
      });
    });
  });
}
