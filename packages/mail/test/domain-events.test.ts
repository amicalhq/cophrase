// SPDX-License-Identifier: AGPL-3.0-only

// Domain events for new mail, through the real sync engine and send pipeline against the Gmail
// fake, on PGlite and Postgres: listings (first sync's backfill, a reconcile) write none; incremental inbound mail
// writes one `mail.received` per message (not for spam); mail sent from here writes exactly one
// `mail.sent`, also after a later sync sees its copy; a server without a sink writes none.
import {
  domainEvents,
  insertDomainEvents,
  type DatabaseHandle,
  ensureLocalIdentity,
} from '@cophrase/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DomainEventSink, MailDomainEvent } from '../src/hooks.ts';
import { upsertMessages } from '../src/repository.ts';
import { messages } from '../src/schema.ts';
import { afterMessagesStored } from '../src/senders/ingest.ts';
import { DRIVERS, addMailbox, createMailDatabase, message } from './helpers.ts';
import { ALICE, sendHarness, type SendHarness } from './send-helpers.ts';

function recordingSink(): DomainEventSink & { batches: MailDomainEvent[][] } {
  const batches: MailDomainEvent[][] = [];
  return {
    batches,
    async write(tx, _mailbox, events) {
      batches.push([...events]);
      await insertDomainEvents(tx, events);
    },
  };
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`mail domain events on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let h: SendHarness;
    let sink: ReturnType<typeof recordingSink>;

    beforeEach(async () => {
      handle = await createMailDatabase(driver);
      sink = recordingSink();
      h = await sendHarness(handle, 'gmail', { domainEvents: sink });
    });
    afterEach(async () => {
      await h?.close();
      await handle?.close();
    });

    const events = async () =>
      (await handle.db.select().from(domainEvents).orderBy(domainEvents.id)).map((row) => ({
        type: row.type,
        key: row.key,
        subject: row.subject as { messageId: string; threadId: string | null },
      }));

    it('writes none for the first sync, one per new inbound message, and one per sent message', async () => {
      for (let i = 0; i < 3; i += 1) {
        h.gmail.insertMessage({
          from: { email: 'alice@example.test' },
          to: [{ email: h.address }],
          subject: `Old ${i}`,
          date: new Date(h.clock.now - (i + 1) * 3_600_000),
          text: 'old',
        });
      }
      // Mail found by a listing (the history cursor expired: a reconcile, like a first sync's
      // backfill) is not new mail.
      h.gmail.expireHistory();
      await h.syncNow();
      expect(await handle.db.select().from(messages)).toHaveLength(3);
      expect(await events()).toEqual([]);

      // New mail from the incremental feed: one event; spam none.
      h.gmail.insertMessage({
        from: { email: 'bob@example.test' },
        to: [{ email: h.address }],
        subject: 'New',
        date: new Date(h.clock.now),
        text: 'new',
      });
      h.gmail.insertMessage(
        {
          from: { email: 'spam@example.test' },
          to: [{ email: h.address }],
          subject: 'Spam',
          date: new Date(h.clock.now),
          text: 'spam',
        },
        { labelIds: ['SPAM'] },
      );
      await h.syncNow();
      const received = await events();
      expect(received).toHaveLength(1);
      const [newRow] = await handle.db.select().from(messages).where(eq(messages.subject, 'New'));
      expect(received[0]).toEqual({
        type: 'mail.received',
        key: `mailbox:${h.mailbox.id}`,
        subject: { messageId: newRow!.id, threadId: newRow!.threadId },
      });

      // Sent from here: exactly one `mail.sent`, from the send path's own copy.
      const draft = await h.draft({ addresses: { to: [ALICE], cc: [], bcc: [] } });
      await h.applied('mail.draft.send', { id: draft });
      h.clock.now += 10_000;
      await h.run();
      expect(h.deliveries()).toBe(1);
      const sent = (await events()).filter((event) => event.type === 'mail.sent');
      expect(sent).toHaveLength(1);
      const sentRow = await h.draftRow(draft);
      const [copy] = await handle.db
        .select()
        .from(messages)
        .where(eq(messages.providerMessageId, sentRow.sentProviderMessageId!));
      expect(sent[0]!.subject.messageId).toBe(copy!.id);
      // A later incremental sync sees the copy as existing: still one.
      await h.syncNow();
      expect((await events()).filter((event) => event.type === 'mail.sent')).toHaveLength(1);
      expect((await events()).filter((event) => event.type === 'mail.received')).toHaveLength(1);
    });
  });

  describe.skipIf(!driver.enabled)(`ingest without a sink on ${driver.name}`, () => {
    it('writes no events (a server composed without a consumer)', async () => {
      const handle = await createMailDatabase(driver);
      try {
        const identity = await ensureLocalIdentity(handle.db);
        const mailbox = await addMailbox(handle, identity);
        const batch = [message({})];
        await handle.db.transaction(async (tx) => {
          const result = await upsertMessages(tx, mailbox, batch, { incremental: true });
          await afterMessagesStored(tx, mailbox, {
            messages: batch,
            messageIds: result.messageIds,
            insertedIds: result.insertedIds,
            incremental: true,
          });
        });
        expect(await handle.db.select().from(domainEvents)).toEqual([]);
        // The same batch with a sink, but from a backfill: none either.
        const sink = recordingSink();
        const later = [message({})];
        await handle.db.transaction(async (tx) => {
          const result = await upsertMessages(tx, mailbox, later);
          await afterMessagesStored(tx, mailbox, {
            messages: later,
            messageIds: result.messageIds,
            insertedIds: result.insertedIds,
            incremental: false,
            domainEvents: sink,
          });
        });
        expect(sink.batches).toEqual([]);
        expect(await handle.db.select().from(domainEvents)).toEqual([]);
      } finally {
        await handle.close();
      }
    });
  });
}
