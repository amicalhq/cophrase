// SPDX-License-Identifier: AGPL-3.0-only

// Graph calendar sync and read model against the fake: calendarView delta over the stored window,
// series masters fetched once per round, `@removed` (deleted and moved out of the window; pending
// rows re-checked; unknown ids no-ops), expired delta recovery, the monthly window re-anchor,
// read-through outside the window without duplicates (instances and availability, partial
// offline), our own create's echo linked by
// `transactionId`/the extended property, and a secondary calendar without per-calendar delta.
import type { CalendarAvailability, CalendarInstancesResponse } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { createGraphCalendarAdapter } from '@cophrase/mail-providers/graph-calendar';
import { FAKE_GRAPH_CALENDAR_BASE_URL } from '@cophrase/mail-providers/graph-calendar/fake';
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
const wall = (ms: number) => iso(ms).slice(0, 19);
const simple = (subject: string, startMs: number, hours = 1) => ({
  subject,
  start: { dateTime: wall(startMs), timeZone: 'UTC' },
  end: { dateTime: wall(startMs + hours * 3_600_000), timeZone: 'UTC' },
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`Graph calendar sync (${driver.name})`, () => {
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
      mailbox = await h.addMailbox('microsoft');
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
    const primaryRow = async () =>
      (
        await handle.db
          .select()
          .from(calendars)
          .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.isPrimary, true)))
      )[0]!;
    const primary = () => h.graph.primaryCalendarId;

    it('stores the window, fetches each series master once per round', async () => {
      h.graph.addEvent(primary(), simple('One-off', FIXED_NOW + DAY));
      const master = h.graph.addEvent(primary(), {
        ...simple('Weekly', Date.parse('2026-11-02T09:00:00Z')),
        recurrence: {
          pattern: {
            type: 'weekly',
            interval: 1,
            daysOfWeek: ['monday'],
            firstDayOfWeek: 'monday',
          },
          range: { type: 'numbered', startDate: '2026-11-02', numberOfOccurrences: 4 },
        },
      });
      await h.syncUntilIdle(mailbox);
      const cal = await primaryRow();
      expect(cal.status).toBe('ready');
      expect(cal.windowStart?.toISOString()).toBe(
        iso(Date.parse('2026-11-04T00:00:00Z') - 180 * DAY),
      );
      expect(cal.windowEnd?.toISOString()).toBe(
        iso(Date.parse('2026-11-04T00:00:00Z') + 365 * DAY),
      );
      const stored = await rowsOf();
      const occurrences = stored.filter((r) => r.providerSeriesId === master);
      expect(occurrences).toHaveLength(4);
      const masterRow = stored.find((r) => r.providerEventId === master);
      expect(masterRow?.kind).toBe('master');
      expect(masterRow?.recurrence?.[0]).toMatch(/^RRULE:FREQ=WEEKLY/);
      expect(occurrences.every((r) => r.recurringEventId === masterRow!.id)).toBe(true);
      expect(h.hooks.seriesFetches).toBe(1);

      // A quiet incremental round fetches nothing.
      await h.runSync(mailbox);
      expect(h.hooks.seriesFetches).toBe(1);

      const window = await instances(
        Date.parse('2026-11-01T00:00:00Z'),
        Date.parse('2026-12-01T00:00:00Z'),
      );
      const weekly = window.instances.filter((i) => i.summary === 'Weekly');
      expect(weekly).toHaveLength(4);
      expect(weekly[0]!.instanceKey).toBe(`${masterRow!.id}:2026-11-02T09:00:00.000Z`);
      expect(window.partial).toBe(false);
    });

    it('deletes on @removed unless pending (re-checked), and ignores unknown ids', async () => {
      const gone = h.graph.addEvent(primary(), simple('Gone', FIXED_NOW + DAY));
      const pending = h.graph.addEvent(primary(), simple('Pending', FIXED_NOW + 2 * DAY));
      await h.syncUntilIdle(mailbox);
      await handle.db
        .update(events)
        .set({ pendingFields: ['summary'], summary: 'Local' })
        .where(own(pending));
      h.graph.deleteEvent(primary(), gone);
      h.graph.deleteEvent(primary(), pending);
      await h.syncUntilIdle(mailbox);
      expect(await rowsOf(gone)).toHaveLength(0);
      const [kept] = await rowsOf(pending);
      expect(kept?.summary).toBe('Local');
      expect(kept?.providerState.removedWhilePending).toBe(true);
      // The op settles (no field pending): the next run deletes it.
      await handle.db.update(events).set({ pendingFields: [] }).where(own(pending));
      await h.runSync(mailbox);
      expect(await rowsOf(pending)).toHaveLength(0);
    });

    it('treats @removed for an id it never stored as a no-op, and deletes a row moved out of the window', async () => {
      const kept = h.graph.addEvent(primary(), simple('Kept', FIXED_NOW + DAY));
      const moving = h.graph.addEvent(primary(), simple('Moving', FIXED_NOW + 2 * DAY));
      await h.syncUntilIdle(mailbox);
      const before = await rowsOf();
      expect(before).toHaveLength(2);
      // Graph reports ids the store never saw (an event created and deleted between rounds).
      h.hooks.afterSync = (_calendar, _cursor, result) => {
        result.deletes.push(
          { providerId: 'AAMk-never-stored-deleted', reason: 'deleted' },
          { providerId: 'AAMk-never-stored-removed', reason: 'removed' },
        );
      };
      // A row with nothing pending moved out of the window: Graph says `@removed` (changed).
      h.graph.updateEvent(primary(), moving, simple('Moving', FIXED_NOW + 500 * DAY));
      await h.syncUntilIdle(mailbox);
      h.hooks.afterSync = undefined;
      expect(await rowsOf(moving)).toHaveLength(0);
      const after = await rowsOf();
      expect(after.map((r) => r.providerEventId)).toEqual([kept]);
      expect(after[0]!.summary).toBe('Kept');
      expect(h.warnings).toEqual([]);
    });

    it('keeps a row moved out and back while pending: a live upsert clears removedWhilePending', async () => {
      const id = h.graph.addEvent(primary(), simple('Moving', FIXED_NOW + DAY));
      await h.syncUntilIdle(mailbox);
      // op1 (pending) moves it out of the window; Graph reports @removed, the re-check finds it
      // present but outside the window, so the row is marked.
      await handle.db
        .update(events)
        .set({ pendingFields: ['start', 'end'] })
        .where(own(id));
      const far = FIXED_NOW + 500 * DAY;
      h.graph.updateEvent(primary(), id, simple('Moving', far));
      await h.syncUntilIdle(mailbox);
      expect((await rowsOf(id))[0]?.providerState.removedWhilePending).toBe(true);
      // op2 moves it back; write-back settles (nothing pending); the next delta upserts it.
      h.graph.updateEvent(primary(), id, simple('Moving', FIXED_NOW + 2 * DAY));
      await handle.db.update(events).set({ pendingFields: [] }).where(own(id));
      await h.runSync(mailbox);
      const [row] = await rowsOf(id);
      expect(row).toBeDefined();
      expect(row!.providerState.removedWhilePending).toBeUndefined();
      expect(row!.startAt?.toISOString()).toBe(iso(FIXED_NOW + 2 * DAY));
      // And it survives later runs.
      await h.runSync(mailbox);
      expect(await rowsOf(id)).toHaveLength(1);
    });

    it('recovers from an expired delta link through a round, keeping pending rows', async () => {
      const ids = Array.from({ length: 4 }, (_, i) =>
        h.graph.addEvent(primary(), simple(`E${i}`, FIXED_NOW + (i + 1) * DAY)),
      );
      await h.syncUntilIdle(mailbox);
      const before = (await primaryRow()).syncRound;
      await handle.db
        .update(events)
        .set({ pendingFields: ['location'] })
        .where(own(ids[1]!));
      h.graph.deleteEvent(primary(), ids[0]!);
      h.graph.deleteEvent(primary(), ids[1]!);
      h.graph.expireDeltaTokens();
      await h.syncUntilIdle(mailbox);
      const after = await primaryRow();
      expect(after.syncRound).toBe(before + 1);
      expect(after.roundStartedAt).toBeNull();
      expect(await rowsOf(ids[0])).toHaveLength(0);
      expect(await rowsOf(ids[1])).toHaveLength(1);
      expect(await rowsOf(ids[2])).toHaveLength(1);
    });

    it('re-anchors the window monthly and sweeps rows that left it', async () => {
      const early = h.graph.addEvent(primary(), simple('Early', FIXED_NOW - 170 * DAY));
      await h.syncUntilIdle(mailbox);
      expect(await rowsOf(early)).toHaveLength(1);
      const round = (await primaryRow()).syncRound;
      h.clock.now += 40 * DAY;
      await h.syncUntilIdle(mailbox);
      const cal = await primaryRow();
      expect(cal.syncRound).toBe(round + 1);
      const today = Date.UTC(2026, 11, 14);
      expect(cal.windowStart?.toISOString()).toBe(iso(today - 180 * DAY));
      // 170 days before the old now is outside the new window.
      expect(await rowsOf(early)).toHaveLength(0);
    });

    it('reads outside the window from the provider, never twice, and is partial offline', async () => {
      const inside = h.graph.addEvent(primary(), simple('Inside', FIXED_NOW + 10 * DAY));
      h.graph.addEvent(primary(), simple('Far', FIXED_NOW + 400 * DAY));
      await h.syncUntilIdle(mailbox);
      expect(await rowsOf(inside)).toHaveLength(1);
      const from = FIXED_NOW + 5 * DAY;
      const to = FIXED_NOW + 404 * DAY;
      const read = await instances(from, to);
      expect(read.instances.map((i) => [i.summary, i.readThrough])).toEqual([
        ['Inside', false],
        ['Far', true],
      ]);
      expect(read.partial).toBe(false);
      // A second read is served from the session cache.
      const fetched = h.calendar.caches.readThrough.fetched;
      await instances(from, to);
      expect(h.calendar.caches.readThrough.fetched).toBe(fetched);
      // Offline: the stored part only, partial.
      h.calendar.caches.readThrough.clear();
      h.graph.injectFault({ status: 0, times: 20 });
      const offline = await instances(from, to);
      expect(offline.instances.map((i) => i.summary)).toEqual(['Inside']);
      expect(offline.partial).toBe(true);
    });

    it('answers availability beyond the window from the provider, partial offline, without cancelled events', async () => {
      h.graph.addEvent(primary(), simple('Inside', FIXED_NOW + 10 * DAY));
      const cancelled = h.graph.addEvent(primary(), simple('Called off', FIXED_NOW + 11 * DAY));
      h.graph.updateEvent(primary(), cancelled, { isCancelled: true });
      h.graph.addEvent(primary(), simple('Far', FIXED_NOW + 400 * DAY));
      await h.syncUntilIdle(mailbox);
      const from = FIXED_NOW + 5 * DAY;
      const to = FIXED_NOW + 404 * DAY;
      const availability = async () => {
        const response = await h.get<CalendarAvailability>(
          `/v1/calendar/availability?from=${iso(from)}&to=${iso(to)}`,
        );
        expect(response.status).toBe(200);
        return response.body;
      };
      const online = await availability();
      expect(online.busy.map((b) => b.start)).toEqual([
        iso(FIXED_NOW + 10 * DAY),
        iso(FIXED_NOW + 400 * DAY),
      ]);
      expect(online.busy.every((b) => b.status === 'busy')).toBe(true);
      expect(online.partial).toBe(false);
      // Offline: the stored part only, and it says so.
      h.calendar.caches.readThrough.clear();
      h.graph.injectFault({ status: 0, times: 20 });
      const offline = await availability();
      expect(offline.busy.map((b) => b.start)).toEqual([iso(FIXED_NOW + 10 * DAY)]);
      expect(offline.partial).toBe(true);
    });

    it("links our own create's echo to its local row", async () => {
      await h.syncUntilIdle(mailbox);
      const cal = await primaryRow();
      const id = newId('cev');
      await handle.db.insert(events).values({
        id,
        organizationId: mailbox.organizationId,
        mailboxId: mailbox.id,
        calendarId: cal.id,
        kind: 'single',
        clientId: id,
        summary: 'Mine',
        startAt: new Date(FIXED_NOW + DAY),
        endAt: new Date(FIXED_NOW + DAY + 3_600_000),
        pendingFields: ['summary', 'start', 'end'],
        revision: 1,
      });
      const adapter = createGraphCalendarAdapter(
        {
          credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('t') },
          fetch: h.graph.fetch,
        },
        { baseUrl: FAKE_GRAPH_CALENDAR_BASE_URL, address: h.graph.address, now: () => h.clock.now },
      );
      const inserted = await adapter.insert(
        primary(),
        {
          summary: 'Mine',
          start: { instant: iso(FIXED_NOW + DAY), zone: 'UTC' },
          end: { instant: iso(FIXED_NOW + DAY + 3_600_000), zone: 'UTC' },
        },
        { clientId: id, sendUpdates: 'all' },
      );
      await h.syncUntilIdle(mailbox);
      const linked = await rowsOf(inserted.event.providerId);
      expect(linked.map((r) => r.id)).toEqual([id]);
      expect((await rowsOf()).filter((r) => r.summary === 'Mine')).toHaveLength(1);
    });

    it('polls a secondary calendar without per-calendar delta and sweeps after each listing', async () => {
      await h.close();
      h = await createHarness(handle, { graph: { perCalendarDelta: false } });
      mailbox = await h.addMailbox('microsoft');
      const work = h.graph.addCalendar({ name: 'Work' });
      const a = h.graph.addEvent(work, simple('A', FIXED_NOW + DAY));
      h.graph.addEvent(work, simple('B', FIXED_NOW + 2 * DAY));
      await h.syncUntilIdle(mailbox);
      const [workRow] = await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.providerCalendarId, work)));
      expect(workRow?.syncCursor?.startsWith('poll:')).toBe(true);
      expect(await rowsOf(a)).toHaveLength(1);
      h.graph.deleteEvent(work, a);
      // Not due yet: nothing changes.
      await h.runSync(mailbox);
      expect(await rowsOf(a)).toHaveLength(1);
      h.clock.now += 11 * 60_000;
      await h.syncUntilIdle(mailbox);
      expect(await rowsOf(a)).toHaveLength(0);
      expect((await rowsOf()).map((r) => r.summary)).toContain('B');
    });
  });
}
