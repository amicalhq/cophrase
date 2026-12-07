// SPDX-License-Identifier: AGPL-3.0-only

// The ai module's domain-event sink, on PGlite and Postgres: events land in public.domain_events
// in the caller's transaction, and the mailbox's drain job `ai.pipeline` is ensured once, with a
// successor queued beside a running drain (so an event committed mid-drain is not stranded).
import { domainEvents, jobs, type DatabaseHandle } from '@cophrase/db';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import mailModule, { type MailDomainEvent } from '@cophrase/mail';
import { moduleMigrations } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AI_PIPELINE_JOB, aiDomainEventSink, createAiModule } from '../src/index.ts';

const DRIVERS = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: testPostgresUrl() !== undefined, create: createTestPostgres },
] satisfies Array<{
  name: string;
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}>;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai domain-event sink (${driver.name})`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await driver.create({ modules: moduleMigrations([mailModule]) });
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('writes events and ensures one drain per mailbox, beside a running one', async () => {
      const mailbox = { id: newId('mbx'), organizationId: newId('org') };
      const event = (): MailDomainEvent => ({
        organizationId: mailbox.organizationId,
        type: 'mail.received',
        key: `mailbox:${mailbox.id}`,
        subject: { messageId: newId('msg'), threadId: newId('thr') },
        occurredAt: new Date(),
      });
      const drains = () => handle.db.select().from(jobs).where(eq(jobs.kind, AI_PIPELINE_JOB));

      await handle.db.transaction((tx) => aiDomainEventSink.write(tx, mailbox, [event(), event()]));
      await handle.db.transaction((tx) => aiDomainEventSink.write(tx, mailbox, [event()]));
      const written = await handle.db
        .select()
        .from(domainEvents)
        .where(eq(domainEvents.key, `mailbox:${mailbox.id}`));
      expect(written.map((row) => row.state)).toEqual(['pending', 'pending', 'pending']);
      expect(await drains()).toHaveLength(1);
      expect((await drains())[0]).toMatchObject({
        status: 'queued',
        payload: { mailboxId: mailbox.id },
        organizationId: mailbox.organizationId,
      });

      // A drain is running: the next event queues a successor beside it.
      await handle.db.update(jobs).set({ status: 'running' }).where(eq(jobs.kind, AI_PIPELINE_JOB));
      await handle.db.transaction((tx) => aiDomainEventSink.write(tx, mailbox, [event()]));
      expect((await drains()).map((job) => job.status).sort()).toEqual(['queued', 'running']);

      // A failed ingest transaction leaves neither events nor jobs.
      await expect(
        handle.db.transaction(async (tx) => {
          await aiDomainEventSink.write(tx, { ...mailbox, id: newId('mbx') }, [event()]);
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      expect(await handle.db.select().from(domainEvents)).toHaveLength(4);
    });

    it('is what the composition hands to mail', () => {
      expect(createAiModule().domainEvents).toBe(aiDomainEventSink);
    });
  });
}
