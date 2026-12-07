// SPDX-License-Identifier: AGPL-3.0-only

// Reconciler edge cases: a provider version strictly older than the stored one (a page fetched
// before write-back stored its post-write re-read) only counts as seen; an equal one applies.
import type { DatabaseHandle } from '@cophrase/db';
import type { ProviderEvent } from '@cophrase/mail-providers/calendar';
import { createGoogleCalendarAdapter } from '@cophrase/mail-providers/google-calendar';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyProviderBatch, newChangeBuffer } from '../src/reconcile.ts';
import { calendars, events } from '../src/schema.ts';
import { holdAccount } from '../src/sync/account.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const iso = (ms: number) => new Date(ms).toISOString();

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`reconciler (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: MailboxFixture;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      h = await createHarness(handle);
      mailbox = await h.addMailbox('gmail');
    });
    afterEach(async () => {
      await h.close();
    });

    it('ignores a provider version older than the stored one, applies an equal one', async () => {
      const id = h.google.addEvent(h.google.address, {
        summary: 'Original',
        start: { dateTime: iso(FIXED_NOW), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + 3_600_000), timeZone: 'UTC' },
      });
      await h.syncUntilIdle(mailbox);
      const [cal] = await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.isPrimary, true)));
      const own = and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, id));
      const adapter = createGoogleCalendarAdapter({
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('t') },
        fetch: h.google.fetch,
      });
      const fetched = (await adapter.getEvent({
        calendarProviderId: cal!.providerCalendarId,
        providerId: id,
      }))!;
      // Write-back settled with a newer re-read.
      const settledAt = new Date(FIXED_NOW + 60_000);
      await handle.db
        .update(events)
        .set({ summary: 'Settled', providerUpdatedAt: settledAt })
        .where(own);
      const apply = (event: ProviderEvent, round: number) =>
        handle.db.transaction(async (tx) => {
          await holdAccount(tx, mailbox.id);
          const [locked] = await tx
            .select()
            .from(calendars)
            .where(eq(calendars.id, cal!.id))
            .for('update');
          await applyProviderBatch(tx, locked!, [event], [], {
            syncRound: round,
            changes: newChangeBuffer(mailbox.organizationId),
          });
        });
      const round = cal!.syncRound + 5;
      await apply(
        { ...fetched, summary: 'Stale page', updatedAt: iso(settledAt.getTime() - 1000) },
        round,
      );
      const [afterStale] = await handle.db.select().from(events).where(own);
      expect(afterStale?.summary).toBe('Settled');
      expect(afterStale?.syncRound).toBe(round);
      await apply(
        { ...fetched, summary: 'Same version', updatedAt: iso(settledAt.getTime()) },
        round,
      );
      const [afterEqual] = await handle.db.select().from(events).where(own);
      expect(afterEqual?.summary).toBe('Same version');
    });
  });
}
