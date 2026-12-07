// SPDX-License-Identifier: AGPL-3.0-only

// Google Calendar sync and read model against the fake: calendar list, all-time listing with
// masters, exceptions and cancelled occurrences, incremental changes, 410 recovery through a
// sync round (nothing deleted before it completes, pending rows kept), our own create's echo,
// local expansion with overlay, unexpandable series read from the provider, `workingLocation`
// hidden by default, a calendar leaving the list, and `freeBusyReader` busy blocks.
import type { CalendarInstancesResponse } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import {
  createGoogleCalendarAdapter,
  googleEventIdForClientId,
} from '@cophrase/mail-providers/google-calendar';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountStates, calendars, events } from '../src/schema.ts';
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
  describe.skipIf(!driver.enabled)(`Google Calendar sync (${driver.name})`, () => {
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

    const own = (providerId: string) =>
      and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, providerId));
    const rowsOf = (providerId?: string) =>
      handle.db
        .select()
        .from(events)
        .where(
          and(
            eq(events.mailboxId, mailbox.id),
            providerId ? eq(events.providerEventId, providerId) : undefined,
          ),
        );
    const instances = async (from: number, to: number) => {
      const response = await h.get<CalendarInstancesResponse>(
        `/v1/calendar/instances?from=${iso(from)}&to=${iso(to)}`,
      );
      expect(response.status).toBe(200);
      return response.body;
    };
    const primary = () => h.google.address;
    const weekly = (summary: string, startMs: number) =>
      h.google.addEvent(primary(), {
        summary,
        start: { dateTime: iso(startMs), timeZone: 'UTC' },
        end: { dateTime: iso(startMs + 3_600_000), timeZone: 'UTC' },
        recurrence: ['RRULE:FREQ=WEEKLY'],
      });

    it('syncs the calendar list, masters, exceptions and cancelled occurrences', async () => {
      const secondary = h.google.addCalendar({ name: 'Team', accessRole: 'writer' });
      const single = h.google.addEvent(primary(), {
        summary: 'Lunch',
        start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000), timeZone: 'UTC' },
      });
      const seriesStart = Date.parse('2026-10-05T09:00:00Z');
      const master = weekly('Standup', seriesStart);
      h.google.editOccurrence(primary(), master, Date.parse('2026-11-02T09:00:00Z'), {
        summary: 'Standup (moved)',
        start: { dateTime: '2026-11-02T11:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-11-02T12:00:00Z', timeZone: 'UTC' },
      });
      h.google.cancelOccurrence(primary(), master, Date.parse('2026-11-09T09:00:00Z'));
      h.google.addEvent(secondary, {
        summary: 'Office',
        eventType: 'workingLocation',
        start: { date: '2026-11-05' },
        end: { date: '2026-11-06' },
      });

      await h.syncUntilIdle(mailbox);

      const cals = await handle.db
        .select()
        .from(calendars)
        .where(eq(calendars.mailboxId, mailbox.id));
      expect(cals.map((c) => c.name).sort()).toEqual([primary(), 'Team'].sort());
      expect(cals.every((c) => c.status === 'ready' && c.syncCursor !== null)).toBe(true);
      const stored = await rowsOf();
      expect(stored.find((r) => r.providerEventId === single)?.kind).toBe('single');
      const masterRow = stored.find((r) => r.providerEventId === master)!;
      expect(masterRow.kind).toBe('master');
      expect(masterRow.recurrence).toEqual(['RRULE:FREQ=WEEKLY']);
      expect(masterRow.timeZone).toBe('UTC');
      const members = stored.filter((r) => r.providerSeriesId === master);
      expect(members.map((r) => r.kind).sort()).toEqual(['cancelled', 'exception']);
      expect(members.every((r) => r.recurringEventId === masterRow.id)).toBe(true);

      const window = await instances(
        Date.parse('2026-11-01T00:00:00Z'),
        Date.parse('2026-11-22T00:00:00Z'),
      );
      const standups = window.instances.filter((i) => i.summary.startsWith('Standup'));
      // Nov 2 (moved exception), Nov 9 cancelled, Nov 16.
      expect(
        standups.map((i) => [i.summary, 'instant' in i.start ? i.start.instant : null]),
      ).toEqual([
        ['Standup (moved)', '2026-11-02T11:00:00.000Z'],
        ['Standup', '2026-11-16T09:00:00.000Z'],
      ]);
      expect(standups[1]!.instanceKey).toBe(`${masterRow.id}:2026-11-16T09:00:00.000Z`);
      expect(standups[0]!.instanceKey).toBe(`${masterRow.id}:2026-11-02T09:00:00.000Z`);
      // workingLocation is hidden by default.
      expect(window.instances.some((i) => i.eventType === 'workingLocation')).toBe(false);
      expect(window.partial).toBe(false);
    });

    it('applies incremental changes and deletes', async () => {
      const keep = h.google.addEvent(primary(), {
        summary: 'Keep',
        start: { dateTime: iso(FIXED_NOW), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + 3_600_000), timeZone: 'UTC' },
      });
      const drop = h.google.addEvent(primary(), {
        summary: 'Drop',
        start: { dateTime: iso(FIXED_NOW), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + 3_600_000), timeZone: 'UTC' },
      });
      await h.syncUntilIdle(mailbox);
      const [before] = await rowsOf(keep);
      h.google.updateEvent(primary(), keep, { summary: 'Kept' });
      h.google.deleteEvent(primary(), drop);
      await h.syncUntilIdle(mailbox);
      const [after] = await rowsOf(keep);
      expect(after?.summary).toBe('Kept');
      expect(after!.revision).toBeGreaterThan(before!.revision);
      expect(await rowsOf(drop)).toHaveLength(0);
    });

    it('recovers from 410 through a round: nothing deleted before it ends, pending rows kept', async () => {
      const ids = Array.from({ length: 5 }, (_, i) =>
        h.google.addEvent(primary(), {
          summary: `E${i}`,
          start: { dateTime: iso(FIXED_NOW + i * 3_600_000), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + (i + 1) * 3_600_000), timeZone: 'UTC' },
        }),
      );
      await h.syncUntilIdle(mailbox);
      const [goneId, pendingId] = [ids[0]!, ids[1]!];
      // A command made a field pending (as write-back does) and the provider then lost both.
      await handle.db
        .update(events)
        .set({ pendingFields: ['summary'], summary: 'Local edit' })
        .where(own(pendingId));
      h.google.deleteEvent(primary(), goneId);
      h.google.deleteEvent(primary(), pendingId);
      h.google.expireSyncTokens();
      // The round's listing spans pages; during it nothing may be deleted.
      let pagesSeen = 0;
      h.hooks.afterSync = async (_calendar, cursor) => {
        if (cursor === null || cursor.startsWith('page:')) {
          pagesSeen += 1;
          expect(await rowsOf(goneId)).toHaveLength(1);
        }
      };
      await h.syncUntilIdle(mailbox);
      h.hooks.afterSync = undefined;
      expect(pagesSeen).toBeGreaterThan(0);
      expect(await rowsOf(goneId)).toHaveLength(0);
      const [kept] = await rowsOf(pendingId);
      expect(kept?.summary).toBe('Local edit');
      expect((await rowsOf()).length).toBe(4);
    });

    it('links the echo of our own create to its local row (never twice)', async () => {
      await h.syncUntilIdle(mailbox);
      const [cal] = await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.isPrimary, true)));
      const id = newId('cev');
      const providerEventId = googleEventIdForClientId(id)!;
      // The write-back command's local row: provider id chosen at command time, fields pending.
      await handle.db.insert(events).values({
        id,
        organizationId: mailbox.organizationId,
        mailboxId: mailbox.id,
        calendarId: cal!.id,
        kind: 'single',
        providerEventId,
        summary: 'Mine',
        startAt: new Date(FIXED_NOW + DAY),
        endAt: new Date(FIXED_NOW + DAY + 3_600_000),
        pendingFields: ['summary', 'start', 'end'],
        revision: 1,
      });
      const adapter = createGoogleCalendarAdapter({
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('t') },
        fetch: h.google.fetch,
      });
      await adapter.insert(
        primary(),
        {
          summary: 'Mine (provider)',
          start: { instant: iso(FIXED_NOW + DAY), zone: 'UTC' },
          end: { instant: iso(FIXED_NOW + DAY + 3_600_000), zone: 'UTC' },
        },
        { clientId: id, providerEventId, sendUpdates: 'none' },
      );
      await h.syncUntilIdle(mailbox);
      const linked = await rowsOf(providerEventId);
      expect(linked).toHaveLength(1);
      expect(linked[0]!.id).toBe(id);
      // Pending fields keep the local values.
      expect(linked[0]!.summary).toBe('Mine');
    });

    it('lays members at the window edge over cached series, and follows revision and pending fields', async () => {
      // Daily 22:00–04:00 (UTC): the Nov 9 occurrence overlaps a window starting Nov 10.
      const master = h.google.addEvent(primary(), {
        summary: 'Night shift',
        start: { dateTime: '2026-11-01T22:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-11-02T04:00:00Z', timeZone: 'UTC' },
        recurrence: ['RRULE:FREQ=DAILY'],
      });
      h.google.cancelOccurrence(primary(), master, Date.parse('2026-11-09T22:00:00Z'));
      // Moved out of the window, and moved into it from far outside.
      h.google.editOccurrence(primary(), master, Date.parse('2026-11-10T22:00:00Z'), {
        start: { dateTime: '2026-11-20T10:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-11-20T11:00:00Z', timeZone: 'UTC' },
      });
      h.google.editOccurrence(primary(), master, Date.parse('2026-11-25T22:00:00Z'), {
        summary: 'Night shift (early)',
        start: { dateTime: '2026-11-11T12:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-11-11T13:00:00Z', timeZone: 'UTC' },
      });
      await h.syncUntilIdle(mailbox);
      const [masterRow] = await rowsOf(master);
      const from = Date.parse('2026-11-10T00:00:00Z');
      const to = Date.parse('2026-11-13T00:00:00Z');
      const shown = (body: CalendarInstancesResponse) =>
        body.instances.map((i) => [
          i.summary,
          'instant' in i.start ? i.start.instant : null,
          i.instanceKey,
        ]);
      const expected = (summary: string) => [
        [
          'Night shift (early)',
          '2026-11-11T12:00:00.000Z',
          `${masterRow!.id}:2026-11-25T22:00:00.000Z`,
        ],
        [summary, '2026-11-11T22:00:00.000Z', `${masterRow!.id}:2026-11-11T22:00:00.000Z`],
        [summary, '2026-11-12T22:00:00.000Z', `${masterRow!.id}:2026-11-12T22:00:00.000Z`],
      ];
      const first = await instances(from, to);
      expect(shown(first)).toEqual(expected('Night shift'));
      const computed = h.calendar.caches.expansions.computed;
      // A second read is served from the series cache with the same answer.
      expect(shown(await instances(from, to))).toEqual(expected('Night shift'));
      expect(h.calendar.caches.expansions.computed).toBe(computed);

      // A provider change bumps the master's revision: the cached series is not reused.
      h.google.updateEvent(primary(), master, { summary: 'Late shift' });
      await h.syncUntilIdle(mailbox);
      expect(shown(await instances(from, to))).toEqual(expected('Late shift'));

      // Pending fields are recomputed from the ops without a revision change.
      await handle.db
        .update(events)
        .set({ pendingFields: ['summary'] })
        .where(own(master));
      const pending = await instances(from, to);
      const occurrences = pending.instances.filter((i) => i.eventId === masterRow!.id);
      expect(occurrences.map((i) => i.pendingFields)).toEqual([['summary'], ['summary']]);
    });

    it('reads an unexpandable series from the provider, and marks it partial offline', async () => {
      const master = weekly('Odd', Date.parse('2026-10-05T09:00:00Z'));
      await h.syncUntilIdle(mailbox);
      // A rule local expansion refuses (ical.js rejects it).
      await handle.db
        .update(events)
        .set({ recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=XX'], revision: sql`${events.revision} + 1` })
        .where(own(master));
      const from = Date.parse('2026-11-01T00:00:00Z');
      const to = Date.parse('2026-11-15T00:00:00Z');
      const online = await instances(from, to);
      const odd = online.instances.filter((i) => i.summary === 'Odd');
      expect(odd).toHaveLength(2);
      expect(odd.every((i) => i.readThrough && !i.seriesEditable)).toBe(true);
      expect(online.partial).toBe(false);

      h.calendar.caches.readThrough.clear();
      h.google.injectFault({ status: 0, times: 10 });
      const offline = await instances(from, to);
      expect(offline.partial).toBe(true);
    });

    it('purges a calendar that leaves the list and shows busy-only freeBusyReader calendars', async () => {
      const team = h.google.addCalendar({ name: 'Team' });
      const busy = h.google.addCalendar({ name: 'Boss', accessRole: 'freeBusyReader' });
      h.google.addEvent(team, {
        summary: 'Team sync',
        start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000), timeZone: 'UTC' },
      });
      h.google.addEvent(busy, {
        summary: 'Secret',
        start: { dateTime: iso(FIXED_NOW + 2 * DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + 2 * DAY + 3_600_000), timeZone: 'UTC' },
      });
      await h.syncUntilIdle(mailbox);
      const window = await instances(FIXED_NOW, FIXED_NOW + 7 * DAY);
      const block = window.instances.find((i) => i.busyOnly);
      expect(block?.summary).toBe('');
      expect(block?.canEdit).toBe(false);

      h.hooks.hidden.add(team);
      h.clock.now += 31 * 60_000; // The list refresh is due.
      await h.syncUntilIdle(mailbox);
      const left = await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.providerCalendarId, team)));
      expect(left).toHaveLength(0);
      expect((await rowsOf()).some((r) => r.summary === 'Team sync')).toBe(false);
    });

    it('refuses an empty calendar list while calendars are stored, and lists again next run', async () => {
      h.google.addEvent(primary(), {
        summary: 'Stays',
        start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000), timeZone: 'UTC' },
      });
      await h.syncUntilIdle(mailbox);
      const [state] = await handle.db
        .select()
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id));
      h.hooks.hidden.add(primary());
      h.clock.now += 31 * 60_000;
      await h.runSync(mailbox);
      const cals = await handle.db
        .select()
        .from(calendars)
        .where(eq(calendars.mailboxId, mailbox.id));
      expect(cals.map((c) => c.removedAt)).toEqual([null]);
      expect((await rowsOf()).map((r) => r.summary)).toEqual(['Stays']);
      expect(h.warnings.some((w) => w.message?.includes('empty calendar list'))).toBe(true);
      const [after] = await handle.db
        .select()
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id));
      expect(after?.listSyncedAt?.getTime()).toBe(state?.listSyncedAt?.getTime());
    });
  });
}
