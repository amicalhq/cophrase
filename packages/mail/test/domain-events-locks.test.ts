// SPDX-License-Identifier: AGPL-3.0-only

// Lock order of the domain-event sink on Postgres: a sink that ensures a keyed job takes that
// job's advisory lock, and ingest flushes changes under the per-organization change-log lock.
// Sync ingest flushes first (stored messages, relinked labels, cleared reminders) and reaches the
// sink later; the send path can reach the sink before its last flush. Mail calls the sink holding
// the organization lock, so both orders become organization lock, then the job's lock, and sync
// and send on one mailbox never deadlock (40P01).
import { insertDomainEvents, jobs, type DatabaseHandle, ensureLocalIdentity } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChangeBuffer } from '../src/change-buffer.ts';
import type { DomainEventSink } from '../src/hooks.ts';
import { upsertMessages } from '../src/repository.ts';
import { afterMessagesStored } from '../src/senders/ingest.ts';
import { ensureMailboxJobTx } from '../src/sync/schedule.ts';
import { DRIVERS, addMailbox, createMailDatabase, message } from './helpers.ts';

const DRAIN = 'test.drain';
const ROUNDS = 40;

/** Like the ai module's sink: writes the events and ensures the mailbox's drain beside a running one. */
const drainSink: DomainEventSink = {
  async write(tx, mailbox, events) {
    await insertDomainEvents(tx, events);
    await ensureMailboxJobTx(tx, DRAIN, mailbox, { besideRunning: true });
    // Widens the window in which the other transaction asks for the lock this one holds.
    await tx.execute(sql`select pg_sleep(0.01)`);
  },
};

for (const driver of DRIVERS.filter((entry) => entry.name === 'postgres')) {
  describe.skipIf(!driver.enabled)(`domain-event sink lock order on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await createMailDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('runs sync ingest and the send path concurrently on one mailbox without a deadlock', async () => {
      const identity = await ensureLocalIdentity(handle.db);
      const mailbox = await addMailbox(handle, identity);

      for (let round = 0; round < ROUNDS; round += 1) {
        // The send path's sent copy, already settled: its transaction reaches the sink before
        // any change flush, then flushes the draft's change.
        const copy = message({
          folders: ['SENT'],
          from: { email: 'me@example.com' },
          to: [{ email: 'alice@example.com' }],
        });
        const settled = await handle.db.transaction((tx) =>
          upsertMessages(tx, mailbox, [copy], { incremental: true }),
        );
        const send = handle.db.transaction(async (tx) => {
          await afterMessagesStored(tx, mailbox, {
            messages: [copy],
            messageIds: settled.messageIds,
            insertedIds: settled.insertedIds,
            incremental: false,
            fromSend: true,
            domainEvents: drainSink,
          });
          const changes = new ChangeBuffer(mailbox.organizationId, 'system:test-send');
          changes.push({
            scopeType: 'mailbox',
            scopeId: mailbox.id,
            entity: 'draft',
            entityId: newId('drf'),
            op: 'upsert',
            revision: 1,
            data: {},
          });
          await changes.flush(tx);
        });
        // Sync ingest: stores (and flushes) new inbound mail, then reaches the sink.
        const inbound = message({});
        const sync = handle.db.transaction(async (tx) => {
          const result = await upsertMessages(tx, mailbox, [inbound], { incremental: true });
          await afterMessagesStored(tx, mailbox, {
            messages: [inbound],
            messageIds: result.messageIds,
            insertedIds: result.insertedIds,
            incremental: true,
            domainEvents: drainSink,
          });
        });
        const results = await Promise.allSettled([send, sync]);
        expect(results.filter((entry) => entry.status === 'rejected')).toEqual([]);
      }

      const drains = await handle.db
        .select()
        .from(jobs)
        .where(and(eq(jobs.kind, DRAIN), eq(jobs.status, 'queued')));
      expect(drains).toHaveLength(1);
    });
  });
}
