// SPDX-License-Identifier: AGPL-3.0-only

// Shared calendar adapter conformance suite. Each calendar adapter runs it against its fake through
// a scenario driver that changes provider state behind the adapter's back. Events are placed from
// Monday 2026-12-07 for a few months, so a windowed provider's `window` must cover December 2026
// through March 2027.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { CalendarAccessRole, EventResponse } from '@cophrase/contracts';
import { ProviderError } from '../adapter.ts';
import type {
  CalendarAdapter,
  CalendarProviderCapabilities,
  CalendarSyncResult,
  ProviderCalendar,
  ProviderEvent,
  ProviderEventInput,
  ProviderEventPatch,
  ProviderEventTime,
  SyncWindow,
} from './adapter.ts';

/** An event as another client (or another person) would create it. */
export interface ScenarioEvent extends ProviderEventInput {
  /** Organizer address; the account itself when omitted. */
  organizer?: string;
  /** Attendees with their responses (the account included when it is invited). */
  invitees?: Array<{ email: string; response?: EventResponse }>;
}

/** Manipulates provider state behind the adapter's back. */
export interface CalendarScenarioDriver {
  /** Empties the account, leaving only the primary calendar. */
  reset(): Promise<void>;
  primaryCalendarId(): Promise<string>;
  addCalendar(input: { name: string; accessRole?: CalendarAccessRole }): Promise<string>;
  /** Returns the event's provider id. */
  addEvent(calendarId: string, event: ScenarioEvent): Promise<string>;
  updateEvent(calendarId: string, providerId: string, patch: ProviderEventPatch): Promise<void>;
  deleteEvent(calendarId: string, providerId: string): Promise<void>;
  /** Edits one occurrence of a series (creating an exception); returns the exception's id. */
  editOccurrence(
    calendarId: string,
    masterId: string,
    originalStart: ProviderEventTime,
    patch: ProviderEventPatch,
  ): Promise<string>;
  /** Cancels one occurrence of a series. */
  cancelOccurrence(
    calendarId: string,
    masterId: string,
    originalStart: ProviderEventTime,
  ): Promise<void>;
  /** Makes every outstanding sync cursor invalid (Google 410, an expired Graph delta link). */
  expireCursors(): Promise<void>;
  /** The next `count` requests are throttled (429) with this Retry-After. */
  throttleNext(count: number, retryAfterMs: number): Promise<void>;
  /** The next write is applied by the provider but its response is lost (a network error). */
  loseNextResponse(): Promise<void>;
  /** Pending conference creations complete (Google Meet `pending` → `success`). */
  completeConferences(): Promise<void>;
  /** The provider's own view of an event, read behind the adapter's back. Null when gone. */
  inspect(calendarId: string, providerId: string): Promise<ProviderEvent | null>;
  /** Every `sendUpdates` the provider was asked for, in order (Google; Graph records `all`). */
  sentUpdates(): Promise<Array<'all' | 'none'>>;
}

export interface CalendarConformanceSetup {
  adapter: CalendarAdapter;
  driver: CalendarScenarioDriver;
  teardown(): Promise<void>;
}

export interface CalendarConformanceOptions {
  /** The account's own address. */
  address: string;
  /** Graph's stored window; omitted for providers that list all time. */
  window?: SyncWindow;
  /** What the primary calendar allows (compared with `adapter.capabilities`). */
  capabilities: CalendarProviderCapabilities;
  /** The adapter creates, renames and deletes calendars (`createCalendar` and the rest). */
  manageCalendars?: boolean;
}

const DAY = 24 * 60 * 60 * 1000;
const WEEK = 7 * DAY;
/** A Monday, 10:00 UTC. */
const BASE = Date.UTC(2026, 11, 7, 10, 0, 0);

function at(ms: number, zone: string | null = 'UTC'): ProviderEventTime {
  return { instant: new Date(ms).toISOString(), zone };
}

function instantOf(time: ProviderEventTime): number {
  return 'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

function untilStamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/** A weekly series on Mondays, in both provider forms. */
function weekly(
  startMs: number,
  end: { count: number } | { untilMs: number },
): NonNullable<ProviderEventInput['recurrence']> {
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  return 'count' in end
    ? {
        lines: [`RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=${end.count}`],
        graph: {
          pattern: {
            type: 'weekly',
            interval: 1,
            daysOfWeek: ['monday'],
            firstDayOfWeek: 'monday',
          },
          range: { type: 'numbered', startDate, numberOfOccurrences: end.count },
        },
      }
    : {
        lines: [`RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=${untilStamp(end.untilMs)}`],
        graph: {
          pattern: {
            type: 'weekly',
            interval: 1,
            daysOfWeek: ['monday'],
            firstDayOfWeek: 'monday',
          },
          range: {
            type: 'endDate',
            startDate,
            endDate: new Date(end.untilMs).toISOString().slice(0, 10),
          },
        },
      };
}

function event(
  summary: string,
  startMs: number,
  extra: Partial<ScenarioEvent> = {},
): ScenarioEvent {
  return { summary, start: at(startMs), end: at(startMs + 60 * 60 * 1000), ...extra };
}

/** Pages through one sync round. */
async function drain(
  adapter: CalendarAdapter,
  calendar: ProviderCalendar,
  cursor: string | null,
  window?: SyncWindow,
): Promise<CalendarSyncResult> {
  const all: CalendarSyncResult = { upserts: [], deletes: [], cursor: '', more: false };
  let next = cursor;
  for (let page = 0; page < 100; page += 1) {
    const result = await adapter.sync(calendar, next, window);
    all.upserts.push(...result.upserts);
    all.deletes.push(...result.deletes);
    all.cursor = result.cursor;
    if (!result.more) return all;
    next = result.cursor;
  }
  throw new Error('sync did not finish within 100 pages');
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

export function runCalendarConformance(
  name: string,
  setup: () => Promise<CalendarConformanceSetup>,
  options: CalendarConformanceOptions,
): void {
  const windowed = options.capabilities.windowed;

  describe(`${name} calendar adapter conformance`, () => {
    let ctx: CalendarConformanceSetup;

    beforeEach(async () => {
      await ctx?.teardown();
      ctx = await setup();
      await ctx.driver.reset();
    });
    afterAll(async () => {
      await ctx?.teardown();
    });

    const primary = async (): Promise<ProviderCalendar> => {
      const id = await ctx.driver.primaryCalendarId();
      const found = (await ctx.adapter.listCalendars()).find((c) => c.providerId === id);
      expect(found, 'primary calendar').toBeDefined();
      return found!;
    };
    const ref = (calendar: ProviderCalendar, providerId: string) => ({
      calendarProviderId: calendar.providerId,
      providerId,
    });
    const syncAll = (calendar: ProviderCalendar, cursor: string | null) =>
      drain(ctx.adapter, calendar, cursor, options.window);

    it('lists calendars with the primary flagged and access roles', async () => {
      const shared = await ctx.driver.addCalendar({ name: 'Team', accessRole: 'reader' });
      const calendars = await ctx.adapter.listCalendars();
      const main = calendars.find((c) => c.isPrimary);
      expect(main?.providerId).toBe(await ctx.driver.primaryCalendarId());
      expect(main?.accessRole).toBe('owner');
      expect(calendars.find((c) => c.providerId === shared)).toMatchObject({
        name: 'Team',
        isPrimary: false,
        accessRole: 'reader',
      });
      expect(ctx.adapter.capabilities(main!)).toEqual(options.capabilities);
    });

    it.runIf(options.manageCalendars)('creates, renames and deletes a calendar', async () => {
      const { adapter } = ctx;
      const { providerId } = await adapter.createCalendar!('Projects');
      const listed = (await adapter.listCalendars()).find((c) => c.providerId === providerId);
      expect(listed).toMatchObject({ name: 'Projects', isPrimary: false, accessRole: 'owner' });

      await adapter.renameCalendar!(providerId, 'Side projects');
      const renamed = (await adapter.listCalendars()).find((c) => c.providerId === providerId);
      expect(renamed?.name).toBe('Side projects');

      expect(await adapter.deleteCalendar!(providerId)).toEqual({ status: 'deleted' });
      expect((await adapter.listCalendars()).map((c) => c.providerId)).not.toContain(providerId);
      expect(await adapter.deleteCalendar!(providerId)).toEqual({ status: 'gone' });
      expect((await rejection(adapter.renameCalendar!(providerId, 'Again'))).code).toBe(
        'not_found',
      );

      // The primary calendar is never deleted.
      const main = await primary();
      expect((await rejection(adapter.deleteCalendar!(main.providerId))).code).toBe(
        'invalid_request',
      );
      expect((await adapter.listCalendars()).map((c) => c.providerId)).toContain(main.providerId);
    });

    it.runIf(!options.manageCalendars)('reports calendar management off', () => {
      expect(Reflect.get(ctx.adapter, 'createCalendar')).toBeUndefined();
      expect(Reflect.get(ctx.adapter, 'deleteCalendar')).toBeUndefined();
    });

    it('syncs in full, then incrementally', async () => {
      const calendar = await primary();
      const keep = await ctx.driver.addEvent(calendar.providerId, event('Keep', BASE));
      const change = await ctx.driver.addEvent(calendar.providerId, event('Change', BASE + DAY));
      const drop = await ctx.driver.addEvent(calendar.providerId, event('Drop', BASE + 2 * DAY));
      const allDay = await ctx.driver.addEvent(calendar.providerId, {
        summary: 'Offsite',
        start: { date: '2026-12-10' },
        end: { date: '2026-12-12' },
      });

      const full = await syncAll(calendar, null);
      const byId = new Map(full.upserts.map((e) => [e.providerId, e]));
      expect([...byId.keys()].sort()).toEqual([keep, change, drop, allDay].sort());
      expect(byId.get(keep)).toMatchObject({
        kind: 'single',
        summary: 'Keep',
        status: 'confirmed',
      });
      expect(instantOf(byId.get(keep)!.start)).toBe(BASE);
      // All-day dates never shift with a zone.
      expect(byId.get(allDay)!.start).toEqual({ date: '2026-12-10' });
      expect(byId.get(allDay)!.end).toEqual({ date: '2026-12-12' });
      expect(full.deletes).toEqual([]);

      const quiet = await syncAll(calendar, full.cursor);
      expect(quiet.upserts).toEqual([]);
      expect(quiet.deletes).toEqual([]);

      await ctx.driver.updateEvent(calendar.providerId, change, { summary: 'Changed' });
      await ctx.driver.deleteEvent(calendar.providerId, drop);
      const added = await ctx.driver.addEvent(calendar.providerId, event('Added', BASE + 3 * DAY));
      const delta = await syncAll(calendar, quiet.cursor);
      expect(delta.upserts.map((e) => [e.providerId, e.summary]).sort()).toEqual(
        [
          [added, 'Added'],
          [change, 'Changed'],
        ].sort(),
      );
      expect(delta.deletes).toEqual([{ providerId: drop, reason: 'deleted' }]);
    });

    it('syncs a series with an exception and a cancelled occurrence', async () => {
      const calendar = await primary();
      const master = await ctx.driver.addEvent(calendar.providerId, {
        ...event('Standup', BASE),
        recurrence: weekly(BASE, { count: 4 }),
      });
      const exception = await ctx.driver.editOccurrence(
        calendar.providerId,
        master,
        at(BASE + WEEK),
        {
          summary: 'Standup (moved)',
          start: at(BASE + WEEK + 2 * 3600_000),
          end: at(BASE + WEEK + 3 * 3600_000),
        },
      );
      await ctx.driver.cancelOccurrence(calendar.providerId, master, at(BASE + 2 * WEEK));

      const full = await syncAll(calendar, null);
      const moved = full.upserts.find((e) => e.providerId === exception);
      expect(moved).toMatchObject({ kind: 'exception', summary: 'Standup (moved)' });
      expect(instantOf(moved!.originalStart!)).toBe(BASE + WEEK);
      expect(moved!.seriesProviderId).toBe(master);

      const kinds = full.upserts.map((e) => e.kind);
      // Graph stores provider-expanded occurrences in its window; Google stores the master and
      // its cancelled occurrences, expanded locally.
      expect(kinds.includes('master')).toBe(!windowed);
      expect(kinds.includes('occurrence')).toBe(windowed);
      const starts = full.upserts
        .filter((e) => e.kind !== 'master' && e.kind !== 'cancelled')
        .map((e) => instantOf(e.originalStart ?? e.start));
      expect(starts.includes(BASE + 2 * WEEK)).toBe(false);

      const series = await ctx.adapter.getSeries(ref(calendar, master));
      expect(series?.master.recurrence).not.toBeNull();
      expect(series?.master.kind).toBe('master');
    });

    it('fails an expired cursor and recovers with a new full listing', async () => {
      const calendar = await primary();
      const id = await ctx.driver.addEvent(calendar.providerId, event('Survivor', BASE));
      const full = await syncAll(calendar, null);
      await ctx.driver.expireCursors();
      const error = await rejection(ctx.adapter.sync(calendar, full.cursor, options.window));
      expect(error.code).toBe('cursor_expired');
      const again = await syncAll(calendar, null);
      expect(again.upserts.map((e) => e.providerId)).toContain(id);
    });

    it.skipIf(!windowed)('reports events that left the window as removed', async () => {
      const calendar = await primary();
      const moving = await ctx.driver.addEvent(calendar.providerId, event('Moving', BASE));
      const full = await syncAll(calendar, null);
      const outside = options.window!.end.getTime() + 30 * DAY;
      await ctx.driver.updateEvent(calendar.providerId, moving, {
        start: at(outside),
        end: at(outside + 3600_000),
      });
      const delta = await syncAll(calendar, full.cursor);
      expect(delta.deletes).toEqual([{ providerId: moving, reason: 'removed' }]);
      expect(delta.upserts.map((e) => e.providerId)).not.toContain(moving);
    });

    it('creates exactly once when a response is lost and the create is retried', async () => {
      const calendar = await primary();
      const clientId = 'cev_01jc8x9w4qf3t7r2m5k6n8p0vd';
      const insert = () =>
        ctx.adapter.insert(calendar.providerId, event('Created here', BASE), {
          clientId,
          providerEventId: 'cophrasetestevent0000000001',
          sendUpdates: 'none',
        });
      await ctx.driver.loseNextResponse();
      await rejection(insert());
      const retried = await insert();
      expect(retried.created).toBe(false);
      expect(retried.event.summary).toBe('Created here');
      const found = await ctx.adapter.findByClientId(calendar.providerId, clientId);
      expect(found?.providerId).toBe(retried.event.providerId);
      const full = await syncAll(calendar, null);
      expect(full.upserts.filter((e) => e.summary === 'Created here')).toHaveLength(1);
    });

    it('patches only the given fields and refuses a stale version', async () => {
      const calendar = await primary();
      const id = await ctx.driver.addEvent(calendar.providerId, event('Review', BASE));
      const before = await ctx.adapter.getEvent(ref(calendar, id));
      expect(before?.etag).toBeTruthy();
      await ctx.driver.updateEvent(calendar.providerId, id, { location: 'Room 4' });

      const stale = await ctx.adapter.patch(
        ref(calendar, id),
        { summary: 'Review (stale)' },
        { ifMatch: before!.etag!, sendUpdates: 'none' },
      );
      expect(stale).toEqual({ status: 'precondition_failed' });

      const current = await ctx.adapter.getEvent(ref(calendar, id));
      const patched = await ctx.adapter.patch(
        ref(calendar, id),
        { summary: 'Review (moved)' },
        { ifMatch: current!.etag!, sendUpdates: 'none' },
      );
      expect(patched.status).toBe('ok');
      const truth = await ctx.driver.inspect(calendar.providerId, id);
      expect(truth).toMatchObject({ summary: 'Review (moved)', location: 'Room 4' });
    });

    it('deletes, and deleting again is a no-op', async () => {
      const calendar = await primary();
      const id = await ctx.driver.addEvent(calendar.providerId, event('Gone soon', BASE));
      const options = { sendUpdates: 'none' as const };
      expect(await ctx.adapter.delete(ref(calendar, id), options)).toEqual({ status: 'deleted' });
      expect(await ctx.adapter.delete(ref(calendar, id), options)).toEqual({ status: 'gone' });
      expect(await ctx.adapter.getEvent(ref(calendar, id))).toBeNull();
      expect(await ctx.driver.inspect(calendar.providerId, id)).toBeNull();
    });

    it('edits and deletes single occurrences', async () => {
      const calendar = await primary();
      const master = await ctx.driver.addEvent(calendar.providerId, {
        ...event('Weekly', BASE),
        recurrence: weekly(BASE, { count: 4 }),
      });
      const second = await ctx.adapter.resolveInstance(ref(calendar, master), at(BASE + WEEK));
      expect(second).not.toBeNull();
      const edited = await ctx.adapter.patch(
        ref(calendar, second!.providerId),
        { summary: 'Weekly (special)' },
        { sendUpdates: 'none' },
      );
      expect(edited.status).toBe('ok');

      const third = await ctx.adapter.resolveInstance(ref(calendar, master), at(BASE + 2 * WEEK));
      expect(third).not.toBeNull();
      expect(
        await ctx.adapter.delete(ref(calendar, third!.providerId), { sendUpdates: 'none' }),
      ).toEqual({ status: 'deleted' });

      const instances = await ctx.adapter.instancesInRange(
        calendar,
        new Date(BASE - DAY),
        new Date(BASE + 5 * WEEK),
      );
      const live = instances.filter((e) => e.status !== 'cancelled');
      expect(live.map((e) => instantOf(e.start)).sort()).toEqual(
        [BASE, BASE + WEEK, BASE + 3 * WEEK].sort(),
      );
      expect(live.find((e) => instantOf(e.start) === BASE + WEEK)?.summary).toBe(
        'Weekly (special)',
      );
    });

    it('splits a series: a new series from the split point, the old one truncated', async () => {
      const calendar = await primary();
      const master = await ctx.driver.addEvent(calendar.providerId, {
        ...event('Sync', BASE),
        recurrence: weekly(BASE, { count: 6 }),
      });
      await ctx.driver.editOccurrence(calendar.providerId, master, at(BASE + 4 * WEEK), {
        summary: 'Sync (after split)',
      });
      const split = BASE + 3 * WEEK;

      // Step 1: the new series from the split point (idempotent create).
      const created = await ctx.adapter.insert(
        calendar.providerId,
        { ...event('Sync v2', split), recurrence: weekly(split, { count: 3 }) },
        {
          clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0ve',
          providerEventId: 'cophrasetestevent0000000002',
          sendUpdates: 'none',
        },
      );
      expect(created.created).toBe(true);
      // Step 2: truncate the old series before the split, dropping its later exceptions.
      const old = await ctx.adapter.getEvent(ref(calendar, master));
      const truncated = await ctx.adapter.patch(
        ref(calendar, master),
        { recurrence: weekly(BASE, { untilMs: split - DAY }) },
        { ifMatch: old!.etag!, sendUpdates: 'none' },
      );
      expect(truncated.status).toBe('ok');

      const instances = (
        await ctx.adapter.instancesInRange(
          calendar,
          new Date(BASE - DAY),
          new Date(BASE + 8 * WEEK),
        )
      ).filter((e) => e.status !== 'cancelled');
      expect(instances.filter((e) => e.summary === 'Sync').map((e) => instantOf(e.start))).toEqual([
        BASE,
        BASE + WEEK,
        BASE + 2 * WEEK,
      ]);
      expect(instances.filter((e) => e.summary === 'Sync v2')).toHaveLength(3);
      expect(instances.some((e) => e.summary === 'Sync (after split)')).toBe(false);
    });

    it('answers an invitation, leaving every other attendee unchanged', async () => {
      const calendar = await primary();
      const id = await ctx.driver.addEvent(calendar.providerId, {
        ...event('Kickoff', BASE),
        organizer: 'organizer@example.com',
        invitees: [
          { email: options.address, response: 'needsAction' },
          { email: 'second@example.com', response: 'accepted' },
          { email: 'third@example.com', response: 'tentative' },
        ],
      });
      const answered = await ctx.adapter.respond(ref(calendar, id), 'declined', {
        comment: 'Away that week',
        sendResponse: true,
      });
      expect(answered.selfResponse).toBe('declined');
      const truth = await ctx.driver.inspect(calendar.providerId, id);
      const responses = Object.fromEntries(
        (truth?.attendees ?? []).map((a) => [a.email.toLowerCase(), a.response]),
      );
      expect(responses).toMatchObject({
        [options.address.toLowerCase()]: 'declined',
        'second@example.com': 'accepted',
        'third@example.com': 'tentative',
      });
    });

    it.skipIf(options.capabilities.conference === null)('creates a conference link', async () => {
      const calendar = await primary();
      const created = await ctx.adapter.insert(calendar.providerId, event('Call', BASE), {
        clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vf',
        providerEventId: 'cophrasetestevent0000000003',
        sendUpdates: 'none',
        conference: options.capabilities.conference!,
        conferenceRequestId: 'ceo_01jc8x9w4qf3t7r2m5k6n8p0vg',
      });
      expect(created.event.conference?.provider).toBe(options.capabilities.conference);
      await ctx.driver.completeConferences();
      const settled = await ctx.adapter.getEvent(ref(calendar, created.event.providerId));
      expect(settled?.conference?.pending).toBe(false);
      expect(settled?.conference?.joinUrl).toMatch(/^https:\/\//);
    });

    it('records whether attendees were emailed', async () => {
      const calendar = await primary();
      await ctx.adapter.insert(
        calendar.providerId,
        { ...event('Meeting', BASE), attendees: [{ email: 'guest@example.com' }] },
        {
          clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vh',
          providerEventId: 'cophrasetestevent0000000004',
          sendUpdates: 'none',
        },
      );
      const sent = await ctx.driver.sentUpdates();
      expect(sent.at(-1)).toBe(options.capabilities.sendUpdatesChoice ? 'none' : 'all');
    });

    it('reports throttling with Retry-After and then recovers', async () => {
      await ctx.driver.throttleNext(1, 2000);
      const error = await rejection(ctx.adapter.listCalendars());
      expect(error.code).toBe('rate_limited');
      expect(error.retryAfterMs).toBe(2000);
      expect((await ctx.adapter.listCalendars()).length).toBeGreaterThan(0);
    });
  });
}
