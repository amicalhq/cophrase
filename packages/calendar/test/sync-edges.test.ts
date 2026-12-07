// SPDX-License-Identifier: AGPL-3.0-only

// Sync edge cases from review: a sweep candidate the provider answers under another id is
// stamped by row id (the sweep ends and keeps it), and a run out of time stops re-checking
// pending deletes without marking the unchecked rows.
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type { ProviderEvent } from '@cophrase/mail-providers/calendar';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { calendars, events } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar sync edges (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    afterEach(async () => {
      await h.close();
    });

    describe('Google', () => {
      let mailbox: MailboxFixture;
      beforeEach(async () => {
        h = await createHarness(handle);
        mailbox = await h.addMailbox('gmail');
      });

      it('stamps a sweep candidate answered under another provider id, so the sweep ends', async () => {
        const real = h.google.addEvent(h.google.address, {
          summary: 'Real',
          start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000), timeZone: 'UTC' },
        });
        await h.syncUntilIdle(mailbox);
        const [cal] = await handle.db
          .select()
          .from(calendars)
          .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.isPrimary, true)));
        const [realRow] = await handle.db
          .select()
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, real)));
        // A stored row the listing never returns, which the provider answers as another event.
        await handle.db.insert(events).values({
          id: newId('cev'),
          organizationId: mailbox.organizationId,
          mailboxId: mailbox.id,
          calendarId: cal!.id,
          kind: 'single',
          providerEventId: 'ghost',
          summary: 'Ghost',
          startAt: new Date(FIXED_NOW),
          endAt: new Date(FIXED_NOW + 3_600_000),
          revision: 1,
        });
        // A round; the re-check of 'ghost' answers with the real event (another provider id).
        h.google.expireSyncTokens();
        h.hooks.mapEvent = (event) => event ?? answerFor(realRow!.providerEventId!);
        await h.syncUntilIdle(mailbox);
        h.hooks.mapEvent = undefined;
        const ghost = await handle.db
          .select()
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, 'ghost')));
        expect(ghost).toHaveLength(1);
        expect(ghost[0]!.syncRound).toBe(
          (await handle.db.select().from(calendars).where(eq(calendars.id, cal!.id)))[0]!.syncRound,
        );
      });

      /** A minimal live provider event for the mapped answer. */
      function answerFor(providerId: string): ProviderEvent {
        return {
          providerId,
          kind: 'single',
          eventType: 'default',
          icalUid: null,
          status: 'confirmed',
          summary: 'Real',
          location: null,
          description: null,
          start: { instant: iso(FIXED_NOW + DAY), zone: 'UTC' },
          end: { instant: iso(FIXED_NOW + DAY + 3_600_000), zone: 'UTC' },
          recurrence: null,
          seriesProviderId: null,
          originalStart: null,
          organizer: null,
          attendees: [],
          selfResponse: null,
          conference: null,
          reminders: { useDefault: true, overrides: [] },
          visibility: 'default',
          transparency: 'opaque',
          guestsCanModify: false,
          providerDraft: false,
          etag: null,
          updatedAt: null,
          clientId: null,
          transactionId: null,
        };
      }
    });

    describe('Graph', () => {
      let mailbox: MailboxFixture;
      beforeEach(async () => {
        h = await createHarness(handle);
        mailbox = await h.addMailbox('microsoft');
      });

      it('drops a calendar read-through cache when a round closes', async () => {
        h.graph.addEvent(h.graph.primaryCalendarId, {
          subject: 'Far',
          start: { dateTime: iso(FIXED_NOW + 400 * DAY).slice(0, 19), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + 400 * DAY + 3_600_000).slice(0, 19), timeZone: 'UTC' },
        });
        await h.syncUntilIdle(mailbox);
        const url = `/v1/calendar/instances?from=${iso(FIXED_NOW + 390 * DAY)}&to=${iso(FIXED_NOW + 410 * DAY)}`;
        await h.get(url);
        await h.get(url);
        const fetched = h.calendar.caches.readThrough.fetched;
        h.graph.expireDeltaTokens();
        await h.syncUntilIdle(mailbox);
        await h.get(url);
        expect(h.calendar.caches.readThrough.fetched).toBe(fetched + 1);
      });

      it('out of time, stops re-checking pending deletes and leaves those rows unmarked', async () => {
        const id = h.graph.addEvent(h.graph.primaryCalendarId, {
          subject: 'Pending',
          start: { dateTime: iso(FIXED_NOW + DAY).slice(0, 19), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000).slice(0, 19), timeZone: 'UTC' },
        });
        await h.syncUntilIdle(mailbox);
        const own = and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, id));
        await handle.db
          .update(events)
          .set({ pendingFields: ['summary'] })
          .where(own);
        h.graph.deleteEvent(h.graph.primaryCalendarId, id);
        h.hooks.afterSync = (_calendar, _cursor, result) => {
          // The run's time is up once the page with the delete arrived.
          if (result.deletes.length > 0) h.clock.now += 120_000;
        };
        const reads = h.hooks.eventReads ?? 0;
        await h.runSync(mailbox);
        h.hooks.afterSync = undefined;
        expect(h.hooks.eventReads ?? 0).toBe(reads);
        const [row] = await handle.db.select().from(events).where(own);
        expect(row).toBeDefined();
        expect(row!.providerState.removedWhilePending).toBeUndefined();
      });
    });
  });
}
