// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import type { ProviderCalendar, ProviderEventTime } from '../calendar/adapter.ts';
import { isCalendarScopeError } from '../calendar/errors.ts';
import { RequestGate } from '../gate.ts';
import { createGraphAdapter } from '../graph/adapter.ts';
import { GraphFake, FAKE_GRAPH_TOKEN } from '../graph/fake.ts';
import {
  createGraphCalendarAdapter,
  graphSyncWindow,
  startedListingRound,
  wasRemovedOnDecline,
  type GraphCalendarAdapter,
  type GraphCalendarAdapterOptions,
} from './adapter.ts';
import {
  FAKE_GRAPH_CALENDAR_TOKEN,
  FAKE_WINDOWS_ZONES,
  GraphCalendarFake,
  GraphConcurrencyMeter,
  graphAttendees,
  type GraphCalendarFakeOptions,
} from './fake.ts';
import { CLIENT_ID_PROPERTY_ID, toGraphFields } from './mapping.ts';

const address = 'user@cophrase.test';
const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Monday 2026-12-07 10:00 UTC. */
const BASE = Date.UTC(2026, 11, 7, 10);
const window = { start: new Date(Date.UTC(2026, 9, 1)), end: new Date(Date.UTC(2027, 5, 1)) };
const CEV = 'cev_01jc8x9w4qf3t7r2m5k6n8p0vd';
const resolveZone = (name: string) => FAKE_WINDOWS_ZONES[name] ?? null;

function at(ms: number, zone: string | null = 'UTC'): ProviderEventTime {
  return { instant: new Date(ms).toISOString(), zone };
}

function harness(
  fakeOptions: GraphCalendarFakeOptions = {},
  options: GraphCalendarAdapterOptions = {},
): { fake: GraphCalendarFake; adapter: GraphCalendarAdapter; sleeps: number[] } {
  const fake = new GraphCalendarFake({ address, ...fakeOptions });
  const sleeps: number[] = [];
  const adapter = createGraphCalendarAdapter(
    {
      credentials: {
        kind: 'oauth',
        getAccessToken: () => Promise.resolve(fake.accessToken ?? FAKE_GRAPH_CALENDAR_TOKEN),
      },
      fetch: fake.fetch,
    },
    {
      baseUrl: fake.baseUrl,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      resolveZone,
      ...options,
    },
  );
  return { fake, adapter, sleeps };
}

async function calendarById(adapter: GraphCalendarAdapter, id: string): Promise<ProviderCalendar> {
  const found = (await adapter.listCalendars()).find((c) => c.providerId === id);
  expect(found).toBeDefined();
  return found!;
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

function simple(summary: string, startMs: number, zone = 'UTC') {
  return toGraphFields({ summary, start: at(startMs, zone), end: at(startMs + 3_600_000, zone) });
}

describe('Graph calendar adapter: requests', () => {
  it('sends the immutable-id and UTC preferences on every request, and a page size on listings', async () => {
    const { fake, adapter } = harness({}, { pageSize: 50 });
    fake.addEvent(fake.primaryCalendarId, simple('One', BASE));
    const primary = await calendarById(adapter, fake.primaryCalendarId);
    await adapter.sync(primary, null, window);
    expect(fake.requests.length).toBeGreaterThan(0);
    for (const request of fake.requests) {
      expect(request.prefer).toContain('IdType="ImmutableId"');
      expect(request.prefer).toContain('outlook.timezone="UTC"');
    }
    const delta = fake.requests.find((r) => r.path === '/me/calendarView/delta')!;
    expect(delta.prefer).toContain('odata.maxpagesize=50');
    expect(delta.query.get('startDateTime')).toBe(window.start.toISOString());
  });

  it('defaults the window to 180 days back and 365 ahead', () => {
    const { start, end } = graphSyncWindow(new Date(Date.UTC(2026, 10, 4, 15)));
    expect(start.toISOString()).toBe(new Date(Date.UTC(2026, 10, 4) - 180 * DAY).toISOString());
    expect(end.toISOString()).toBe(new Date(Date.UTC(2026, 10, 4) + 365 * DAY).toISOString());
  });
});

describe('Graph calendar adapter: calendars', () => {
  it('owns a personal account calendar whose owner address is not the account address', async () => {
    const { fake, adapter } = harness({ ownerAddress: 'outlook_1A2B3C@outlook.test' });
    const own = fake.addCalendar({ name: 'Birthdays' });
    const calendars = await adapter.listCalendars();
    expect(calendars.map((c) => [c.isPrimary, c.accessRole, c.unavailable])).toEqual([
      [true, 'owner', undefined],
      [false, 'owner', undefined],
    ]);
    expect(calendars[1]?.providerId).toBe(own);
    // No probe of the account's own calendars, and no /me read just to list them.
    expect(fake.requests.map((r) => r.path)).toEqual(['/me/calendars']);
  });

  it('maps calendars, Teams and a shared calendar that refuses its events', async () => {
    const { fake, adapter } = harness();
    const work = fake.addCalendar({ name: 'Work', teams: true, hexColor: '#1f77b4' });
    const shared = fake.addCalendar({
      name: 'Boss',
      owner: 'boss@example.com',
      canEdit: false,
      refuseEvents: true,
    });
    const writable = fake.addCalendar({ name: 'Team', owner: 'team@example.com', canEdit: true });
    const calendars = await adapter.listCalendars();
    const byId = new Map(calendars.map((c) => [c.providerId, c]));
    expect(byId.get(fake.primaryCalendarId)).toMatchObject({
      isPrimary: true,
      accessRole: 'owner',
      color: null,
    });
    expect(byId.get(work)).toMatchObject({
      accessRole: 'owner',
      conferenceTypes: ['teams'],
      color: '#1f77b4',
    });
    expect(byId.get(shared)).toMatchObject({ accessRole: 'reader', unavailable: true });
    expect(byId.get(writable)).toMatchObject({ accessRole: 'writer' });
    expect(byId.get(writable)?.unavailable).toBeUndefined();
    const error = await failure(adapter.sync(byId.get(shared)!, null, window));
    expect(error.code).toBe('invalid_request');
  });

  it('reports a grant without calendar access as a calendar scope refusal', async () => {
    const { fake, adapter } = harness();
    fake.injectFault({ status: 403, code: 'ErrorAccessDenied', match: 'GET /me/calendars' });
    const error = await failure(adapter.listCalendars());
    expect(error.code).toBe('auth_revoked');
    expect(isCalendarScopeError(error)).toBe(true);
  });
});

describe('Graph calendar adapter: sync', () => {
  it('keeps delta for secondary calendars when per-calendar delta is served', async () => {
    const { fake, adapter } = harness({ perCalendarDelta: true });
    const work = fake.addCalendar({ name: 'Work' });
    const id = fake.addEvent(work, simple('Planning', BASE));
    const calendar = await calendarById(adapter, work);
    const full = await adapter.sync(calendar, null, window);
    expect(full.cursor.startsWith('delta:')).toBe(true);
    expect(full.upserts.map((e) => e.providerId)).toEqual([id]);
    expect(fake.requests.some((r) => r.path === `/me/calendars/${work}/calendarView/delta`)).toBe(
      true,
    );
    fake.deleteEvent(work, id);
    const delta = await adapter.sync(calendar, full.cursor, window);
    expect(delta.deletes).toEqual([{ providerId: id, reason: 'deleted' }]);
  });

  it('polls secondary calendars every 10 minutes when per-calendar delta is refused', async () => {
    let now = BASE;
    const { fake, adapter } = harness({ perCalendarDelta: false, pageSize: 1 }, { now: () => now });
    const work = fake.addCalendar({ name: 'Work' });
    const a = fake.addEvent(work, simple('A', BASE));
    const b = fake.addEvent(work, simple('B', BASE + DAY));
    const calendar = await calendarById(adapter, work);

    const first = await adapter.sync(calendar, null, window);
    expect(first.more).toBe(true);
    expect(first.cursor.startsWith('pollnext:')).toBe(true);
    const second = await adapter.sync(calendar, first.cursor, window);
    expect(second.more).toBe(false);
    expect([...first.upserts, ...second.upserts].map((e) => e.providerId).sort()).toEqual(
      [a, b].sort(),
    );
    expect(second.cursor).toBe(`poll:${BASE + 10 * 60_000}`);

    // Before it is due: nothing to do, no request.
    const requests = fake.requests.length;
    now += 9 * 60_000;
    expect(await adapter.sync(calendar, second.cursor, window)).toEqual({
      upserts: [],
      deletes: [],
      cursor: second.cursor,
      more: false,
    });
    expect(fake.requests.length).toBe(requests);
    expect(
      startedListingRound(second.cursor, {
        upserts: [],
        deletes: [],
        cursor: second.cursor,
        more: false,
      }),
    ).toBe(false);
    // Due: the cursor itself starts the next listing round, in a new adapter too (the refusal
    // lives in the cursor), without trying delta again.
    now += 2 * 60_000;
    const fresh = createGraphCalendarAdapter(
      {
        credentials: {
          kind: 'oauth',
          getAccessToken: () => Promise.resolve(FAKE_GRAPH_CALENDAR_TOKEN),
        },
        fetch: fake.fetch,
      },
      { baseUrl: fake.baseUrl, address, now: () => now },
    );
    const round = await fresh.sync(calendar, second.cursor, window);
    expect(startedListingRound(second.cursor, round)).toBe(true);
    expect(round.cursor.startsWith('pollnext:')).toBe(true);
    const deltaTries = fake.requests.filter((r) => r.path.endsWith('/calendarView/delta'));
    expect(deltaTries).toHaveLength(1);
    expect(startedListingRound(null, round)).toBe(true);
  });

  it('keeps a per-calendar delta 400 that does not mean "not supported" an error', async () => {
    const { fake, adapter } = harness();
    const work = fake.addCalendar({ name: 'Work' });
    fake.injectFault({ status: 400, code: 'ErrorInvalidParameter', match: 'calendarView/delta' });
    const error = await failure(adapter.sync(await calendarById(adapter, work), null, window));
    expect(error).toMatchObject({ code: 'invalid_request' });
    expect(fake.requests.some((r) => r.path.endsWith('/calendarView'))).toBe(false);
  });

  it('keeps delta for the primary calendar when per-calendar delta is refused', async () => {
    const { fake, adapter } = harness({ perCalendarDelta: false });
    const primary = await calendarById(adapter, fake.primaryCalendarId);
    const result = await adapter.sync(primary, null, window);
    expect(result.cursor.startsWith('delta:')).toBe(true);
  });

  it('skips the delta attempt for secondary calendars when told to', async () => {
    const { fake, adapter } = harness({ perCalendarDelta: true }, { perCalendarDelta: false });
    const work = fake.addCalendar({ name: 'Work' });
    await adapter.sync(await calendarById(adapter, work), null, window);
    expect(fake.requests.some((r) => r.path.endsWith('/delta'))).toBe(false);
  });

  it('reports a cancelled occurrence and a deleted series as deleted, a moved one as removed', async () => {
    const { fake, adapter } = harness();
    const calendar = await calendarById(adapter, fake.primaryCalendarId);
    const master = fake.addEvent(calendar.providerId, {
      ...simple('Weekly', BASE),
      recurrence: {
        pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' },
        range: { type: 'numbered', startDate: '2026-12-07', numberOfOccurrences: 3 },
      },
    });
    const full = await adapter.sync(calendar, null, window);
    const ids = full.upserts.map((e) => e.providerId).sort();
    expect(ids).toHaveLength(3);
    expect(
      full.upserts.every((e) => e.kind === 'occurrence' && e.seriesProviderId === master),
    ).toBe(true);
    fake.cancelOccurrence(calendar.providerId, master, BASE + WEEK);
    const delta = await adapter.sync(calendar, full.cursor, window);
    expect(delta.deletes).toEqual([{ providerId: ids[1], reason: 'deleted' }]);
    fake.deleteEvent(calendar.providerId, master);
    const gone = await adapter.sync(calendar, delta.cursor, window);
    expect(gone.deletes.map((d) => d.reason)).toEqual(['deleted', 'deleted']);
  });

  it('fills sparse delta occurrences from their master, read once per page', async () => {
    const { fake, adapter } = harness();
    const calendar = await calendarById(adapter, fake.primaryCalendarId);
    const master = fake.addEvent(
      calendar.providerId,
      {
        ...simple('Standup', BASE, 'America/Vancouver'),
        location: { displayName: 'Room 4' },
        attendees: [
          { emailAddress: { address: 'guest@example.com' }, type: 'required', status: {} },
        ],
        recurrence: {
          pattern: { type: 'daily', interval: 1 },
          range: { type: 'numbered', startDate: '2026-12-07', numberOfOccurrences: 3 },
        },
      },
      { organizer: address },
    );
    const full = await adapter.sync(calendar, null, window);
    expect(full.upserts).toHaveLength(3);
    for (const [i, event] of full.upserts.entries()) {
      expect(event.kind).toBe('occurrence');
      expect(event.summary).toBe('Standup');
      expect(event.location).toBe('Room 4');
      expect(event.organizer?.self).toBe(true);
      expect(event.attendees.map((a) => a.email)).toEqual(['guest@example.com']);
      expect(event.start).toEqual(at(BASE + i * 86_400_000, 'America/Vancouver'));
      expect(event.originalStart).toEqual(at(BASE + i * 86_400_000, 'America/Vancouver'));
    }
    const masterReads = fake.requests.filter((r) => r.path === `/me/events/${master}`);
    expect(masterReads).toHaveLength(1);
    // Nothing of the master's own leaks onto an occurrence: ids, times and the uid stay its own.
    const ids = new Set(full.upserts.map((e) => e.providerId));
    expect(ids.size).toBe(3);
    expect(ids.has(master)).toBe(false);
    for (const event of full.upserts) {
      expect(event.seriesProviderId).toBe(master);
      expect(event.recurrence).toBeNull();
      expect(event.icalUid).toBeNull();
    }
  });

  it('fills a delta exception’s original start from the master, sharing the page’s read', async () => {
    const { fake, adapter } = harness();
    const calendar = await calendarById(adapter, fake.primaryCalendarId);
    const master = fake.addEvent(calendar.providerId, {
      ...simple('Sync', BASE),
      recurrence: {
        pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' },
        range: { type: 'numbered', startDate: '2026-12-07', numberOfOccurrences: 3 },
      },
    });
    const moved = fake.editOccurrence(
      calendar.providerId,
      master,
      BASE + WEEK,
      toGraphFields({
        summary: 'Sync (moved)',
        start: at(BASE + WEEK + DAY),
        end: at(BASE + WEEK + DAY + 3_600_000),
      }),
    );
    const full = await adapter.sync(calendar, null, window);
    const exception = full.upserts.find((e) => e.providerId === moved);
    expect(exception?.kind).toBe('exception');
    expect(exception?.summary).toBe('Sync (moved)');
    expect(exception?.start).toEqual(at(BASE + WEEK + DAY));
    expect(exception?.originalStart).toEqual(at(BASE + WEEK));
    expect(full.upserts.filter((e) => e.kind === 'occurrence')).toHaveLength(2);
    expect(fake.requests.filter((r) => r.path === `/me/events/${master}`)).toHaveLength(1);
  });

  it('drops a sparse occurrence whose master is gone and keeps an orphan exception', async () => {
    const { fake, adapter } = harness();
    const calendar = await calendarById(adapter, fake.primaryCalendarId);
    const master = fake.addEvent(calendar.providerId, {
      ...simple('Standup', BASE),
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
        range: { type: 'numbered', startDate: '2026-12-07', numberOfOccurrences: 2 },
      },
    });
    const moved = fake.editOccurrence(
      calendar.providerId,
      master,
      BASE + DAY,
      toGraphFields({ start: at(BASE + 2 * DAY), end: at(BASE + 2 * DAY + 3_600_000) }),
    );
    const kept = fake.addEvent(calendar.providerId, simple('Lunch', BASE + 3 * DAY));
    // The master vanishes between the delta page and its read: the read answers 404.
    fake.injectFault({
      status: 404,
      code: 'ErrorItemNotFound',
      match: `GET /me/events/${master}`,
    });
    const full = await adapter.sync(calendar, null, window);
    expect(full.upserts.map((e) => e.providerId).sort()).toEqual([moved, kept].sort());
    const exception = full.upserts.find((e) => e.providerId === moved);
    expect(exception?.kind).toBe('exception');
    expect(exception?.summary).toBe('Standup');
    expect(exception?.originalStart).toBeNull();
    expect(full.deletes).toEqual([]);
  });

  it('refuses a cursor it did not issue', async () => {
    const { fake, adapter } = harness();
    const calendar = await calendarById(adapter, fake.primaryCalendarId);
    expect((await failure(adapter.sync(calendar, 'garbage', window))).code).toBe('cursor_expired');
  });
});

describe('Graph calendar adapter: times and zones', () => {
  it('keeps the event zone as sent (Windows, IANA, custom) with UTC instants', async () => {
    const { fake, adapter } = harness();
    const pacific = fake.addEvent(fake.primaryCalendarId, {
      subject: 'Pacific',
      start: { dateTime: '2026-12-08T09:00:00', timeZone: 'Pacific Standard Time' },
      end: { dateTime: '2026-12-08T10:00:00', timeZone: 'Pacific Standard Time' },
    });
    const custom = fake.addEvent(fake.primaryCalendarId, {
      subject: 'Custom',
      start: { dateTime: '2026-12-09T09:00:00', timeZone: 'tzone://Microsoft/Custom' },
      end: { dateTime: '2026-12-09T10:00:00', timeZone: 'tzone://Microsoft/Custom' },
    });
    const ref = (providerId: string) => ({
      calendarProviderId: fake.primaryCalendarId,
      providerId,
    });
    expect((await adapter.getEvent(ref(pacific)))?.start).toEqual({
      instant: '2026-12-08T17:00:00.000Z',
      zone: 'Pacific Standard Time',
    });
    expect((await adapter.getEvent(ref(custom)))?.start).toEqual({
      instant: '2026-12-09T09:00:00.000Z',
      zone: 'tzone://Microsoft/Custom',
    });
  });

  it('writes all-day events in the configured zone and reads their dates back unshifted', async () => {
    for (const allDayUnderUtc of ['dates', 'shifted'] as const) {
      const { fake, adapter } = harness({ allDayUnderUtc }, { allDayTimeZone: 'Pacific/Auckland' });
      const created = await adapter.insert(
        fake.primaryCalendarId,
        { summary: 'Holiday', start: { date: '2027-01-12' }, end: { date: '2027-01-13' } },
        { clientId: CEV, sendUpdates: 'none' },
      );
      const post = fake.requests.find((r) => r.method === 'POST')!.body as Record<string, unknown>;
      expect(post).toMatchObject({
        isAllDay: true,
        start: { dateTime: '2027-01-12T00:00:00', timeZone: 'Pacific/Auckland' },
        end: { dateTime: '2027-01-13T00:00:00', timeZone: 'Pacific/Auckland' },
      });
      const read = await adapter.getEvent({
        calendarProviderId: fake.primaryCalendarId,
        providerId: created.event.providerId,
      });
      expect([allDayUnderUtc, read?.start, read?.end]).toEqual([
        allDayUnderUtc,
        { date: '2027-01-12' },
        { date: '2027-01-13' },
      ]);
    }
    expect(() => harness({}, { allDayTimeZone: 'Pacific Standard Time' })).toThrow(ProviderError);
  });

  it('writes IANA zones as wall clocks in that zone', async () => {
    const { fake, adapter } = harness();
    const created = await adapter.insert(
      fake.primaryCalendarId,
      {
        summary: 'Berlin',
        start: at(Date.UTC(2026, 6, 1, 8), 'Europe/Berlin'),
        end: at(Date.UTC(2026, 6, 1, 9), 'Europe/Berlin'),
      },
      { clientId: CEV, sendUpdates: 'all' },
    );
    const post = fake.requests.find((r) => r.method === 'POST')!;
    expect((post.body as { start: unknown }).start).toEqual({
      dateTime: '2026-07-01T10:00:00',
      timeZone: 'Europe/Berlin',
    });
    expect(created.event.start).toEqual({
      instant: '2026-07-01T08:00:00.000Z',
      zone: 'Europe/Berlin',
    });
  });

  it('keeps all-day dates when Graph shifts them to the UTC instant of local midnight', async () => {
    for (const zone of [
      'W. Europe Standard Time',
      'Pacific Standard Time',
      'Tokyo Standard Time',
    ]) {
      for (const resolver of [resolveZone, undefined]) {
        const { fake, adapter } = harness(
          { allDayUnderUtc: 'shifted' },
          resolver ? { resolveZone: resolver } : { resolveZone: () => null },
        );
        const id = fake.addEvent(fake.primaryCalendarId, {
          subject: 'Offsite',
          isAllDay: true,
          start: { dateTime: '2026-12-10T00:00:00', timeZone: zone },
          end: { dateTime: '2026-12-12T00:00:00', timeZone: zone },
        });
        const raw = fake.event(id)!;
        expect(raw.start?.dateTime.endsWith('T00:00:00.0000000')).toBe(false);
        const event = await adapter.getEvent({
          calendarProviderId: fake.primaryCalendarId,
          providerId: id,
        });
        expect([zone, event?.start, event?.end]).toEqual([
          zone,
          { date: '2026-12-10' },
          { date: '2026-12-12' },
        ]);
      }
    }
  });

  it('places cancelled occurrences at the series local time across a DST change', async () => {
    const { fake, adapter } = harness();
    // Weekly at 09:00 Berlin from 2027-03-15; Berlin moves to summer time on 2027-03-28.
    const master = fake.addEvent(fake.primaryCalendarId, {
      subject: 'Berlin weekly',
      start: { dateTime: '2027-03-15T09:00:00', timeZone: 'W. Europe Standard Time' },
      end: { dateTime: '2027-03-15T10:00:00', timeZone: 'W. Europe Standard Time' },
      recurrence: {
        pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' },
        range: { type: 'numbered', startDate: '2027-03-15', numberOfOccurrences: 4 },
      },
    });
    fake.cancelOccurrence(fake.primaryCalendarId, master, Date.UTC(2027, 2, 29, 7));
    const series = await adapter.getSeries({
      calendarProviderId: fake.primaryCalendarId,
      providerId: master,
    });
    expect(series?.cancelledOccurrences).toEqual([
      { instant: '2027-03-29T07:00:00.000Z', zone: 'W. Europe Standard Time' },
    ]);
    const recurrence = series?.master.recurrence;
    expect(recurrence?.kind === 'graph' && recurrence.pattern.pattern.type).toBe('weekly');
    const instances = await adapter.seriesInstances(
      { calendarProviderId: fake.primaryCalendarId, providerId: master },
      new Date(Date.UTC(2027, 2, 1)),
      new Date(Date.UTC(2027, 4, 1)),
    );
    expect(instances.map((e) => ('instant' in e.start ? e.start.instant : ''))).toEqual([
      '2027-03-15T08:00:00.000Z',
      '2027-03-22T08:00:00.000Z',
      '2027-04-05T07:00:00.000Z',
    ]);
  });
});

describe('Graph calendar adapter: series', () => {
  it('returns exceptions with the master and resolves one moved far from its original start', async () => {
    const { fake, adapter } = harness();
    const cal = fake.primaryCalendarId;
    const master = fake.addEvent(cal, {
      ...simple('Sync', BASE),
      recurrence: {
        pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' },
        range: { type: 'numbered', startDate: '2026-12-07', numberOfOccurrences: 4 },
      },
    });
    const moved = fake.editOccurrence(
      cal,
      master,
      BASE + WEEK,
      toGraphFields({
        start: at(BASE + WEEK + 10 * DAY),
        end: at(BASE + WEEK + 10 * DAY + 3_600_000),
      }),
    );
    const ref = { calendarProviderId: cal, providerId: master };
    const series = await adapter.getSeries(ref);
    expect(series?.exceptions.map((e) => [e.providerId, e.kind])).toEqual([[moved, 'exception']]);
    expect(series?.master.kind).toBe('master');
    const resolved = await adapter.resolveInstance(ref, at(BASE + WEEK));
    expect(resolved?.providerId).toBe(moved);
    expect(await adapter.resolveInstance(ref, at(BASE + 9 * WEEK))).toBeNull();
    // An occurrence id leads to its series.
    const third = await adapter.resolveInstance(ref, at(BASE + 2 * WEEK));
    expect(
      (await adapter.getSeries({ ...ref, providerId: third!.providerId }))?.master.providerId,
    ).toBe(master);
  });
});

describe('Graph calendar adapter: writes', () => {
  it('stamps the client id as an extended property and transactionId, and searches before creating', async () => {
    const { fake, adapter } = harness();
    const result = await adapter.insert(
      fake.primaryCalendarId,
      { summary: 'New', start: at(BASE), end: at(BASE + 3_600_000) },
      { clientId: CEV, sendUpdates: 'none' },
    );
    expect(result.created).toBe(true);
    expect(result.event).toMatchObject({ clientId: CEV, transactionId: CEV });
    const methods = fake.requests.map((r) => `${r.method} ${r.path}`);
    expect(methods.filter((m) => m !== 'GET /me')).toEqual([
      `GET /me/calendars/${fake.primaryCalendarId}/events`,
      `POST /me/calendars/${fake.primaryCalendarId}/events`,
    ]);
    const post = fake.requests.find((r) => r.method === 'POST')!.body as Record<string, unknown>;
    expect(post).toMatchObject({
      transactionId: CEV,
      singleValueExtendedProperties: [{ id: CLIENT_ID_PROPERTY_ID, value: CEV }],
    });
    expect(fake.requests[0]!.query.get('$filter')).toContain(`ep/value eq '${CEV}'`);
    const again = await adapter.insert(
      fake.primaryCalendarId,
      { summary: 'New', start: at(BASE), end: at(BASE + 3_600_000) },
      { clientId: CEV, sendUpdates: 'none' },
    );
    expect(again).toMatchObject({ created: false, event: { providerId: result.event.providerId } });
    expect(fake.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  it('links the event after a 409 and refuses a 409 it cannot link', async () => {
    const { fake, adapter } = harness();
    const cal = fake.primaryCalendarId;
    // The first attempt lands while the response says 409 (as a duplicate transactionId would).
    fake.injectFault({
      status: 409,
      code: 'ErrorDuplicateTransactionId',
      match: (request) => {
        if (request.method !== 'POST') return false;
        fake.addEvent(cal, {
          ...simple('New', BASE),
          singleValueExtendedProperties: [{ id: CLIENT_ID_PROPERTY_ID, value: CEV }],
        });
        return true;
      },
    });
    const linked = await adapter.insert(
      cal,
      { summary: 'New', start: at(BASE), end: at(BASE + 3_600_000) },
      { clientId: CEV, sendUpdates: 'none' },
    );
    expect(linked.created).toBe(false);
    fake.injectFault({ status: 409, code: 'ErrorDuplicateTransactionId', match: 'POST' });
    const error = await failure(
      adapter.insert(
        cal,
        { summary: 'Other', start: at(BASE), end: at(BASE + 3_600_000) },
        { clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0ve', sendUpdates: 'none' },
      ),
    );
    expect(error.code).toBe('invalid_request');
  });

  it('refuses bad client ids, Meet, and Teams where the calendar does not allow it', async () => {
    const { fake, adapter } = harness();
    const input = { summary: 'X', start: at(BASE), end: at(BASE + 3_600_000) };
    expect(
      (
        await failure(
          adapter.insert(fake.primaryCalendarId, input, {
            clientId: "x' or 1",
            sendUpdates: 'none',
          }),
        )
      ).code,
    ).toBe('invalid_request');
    expect(
      (
        await failure(
          adapter.insert(fake.primaryCalendarId, input, {
            clientId: CEV,
            sendUpdates: 'none',
            conference: 'meet',
          }),
        )
      ).code,
    ).toBe('invalid_request');
    expect(
      (
        await failure(
          adapter.insert(fake.primaryCalendarId, input, {
            clientId: CEV,
            sendUpdates: 'none',
            conference: 'teams',
          }),
        )
      ).code,
    ).toBe('invalid_request');
    expect(fake.requests.some((r) => r.method === 'POST')).toBe(false);
    const teams = fake.addCalendar({ name: 'Work', teams: true });
    const created = await adapter.insert(teams, input, {
      clientId: CEV,
      sendUpdates: 'none',
      conference: 'teams',
    });
    expect(created.event.conference).toMatchObject({ provider: 'teams', pending: false });
    expect(created.event.conference?.joinUrl).toMatch(/^https:\/\//);
  });

  it('refuses a recurrence outside Graph and a zone that is not IANA', async () => {
    const { fake, adapter } = harness();
    const base = { summary: 'X', start: at(BASE), end: at(BASE + 3_600_000) };
    expect(
      (
        await failure(
          adapter.insert(
            fake.primaryCalendarId,
            { ...base, recurrence: { lines: ['RRULE:FREQ=MINUTELY'], graph: null } },
            { clientId: CEV, sendUpdates: 'none' },
          ),
        )
      ).code,
    ).toBe('invalid_request');
    expect(
      (
        await failure(
          adapter.insert(
            fake.primaryCalendarId,
            {
              ...base,
              start: at(BASE, 'Pacific Standard Time'),
              end: at(BASE + 3_600_000, 'Pacific Standard Time'),
            },
            { clientId: CEV, sendUpdates: 'none' },
          ),
        )
      ).code,
    ).toBe('invalid_request');
  });

  it('sends If-Match with the change key, and reads it first when If-Match is not trusted', async () => {
    for (const trusted of [true, false]) {
      const { fake, adapter } = harness(
        { ifMatch: trusted ? 'honour' : 'ignore' },
        { ifMatch: trusted },
      );
      const id = fake.addEvent(fake.primaryCalendarId, simple('Review', BASE));
      const ref = { calendarProviderId: fake.primaryCalendarId, providerId: id };
      const current = await adapter.getEvent(ref);
      fake.requests = [];
      const ok = await adapter.patch(
        ref,
        { summary: 'Review 2' },
        { ifMatch: current!.etag!, sendUpdates: 'all' },
      );
      expect(ok.status).toBe('ok');
      const patch = fake.requests.find((r) => r.method === 'PATCH')!;
      expect(patch.ifMatch).toBe(`W/"${current!.etag}"`);
      expect(fake.requests.some((r) => r.method === 'GET')).toBe(!trusted);
    }
  });

  it('answers gone for a missing event and refuses an attendee editing the meeting', async () => {
    const { fake, adapter } = harness();
    const cal = fake.primaryCalendarId;
    expect(
      await adapter.patch(
        { calendarProviderId: cal, providerId: 'ev-none' },
        { summary: 'x' },
        { sendUpdates: 'all' },
      ),
    ).toEqual({ status: 'gone' });
    expect(
      await adapter.patch(
        { calendarProviderId: cal, providerId: 'ev-none' },
        { summary: 'x' },
        { ifMatch: 'ck1', sendUpdates: 'all' },
      ),
    ).toEqual({ status: 'gone' });
    const copy = fake.addEvent(
      cal,
      { ...simple('Their meeting', BASE), attendees: graphAttendees([{ email: address }]) },
      { organizer: 'boss@example.com' },
    );
    const error = await failure(
      adapter.patch(
        { calendarProviderId: cal, providerId: copy },
        { summary: 'Mine now' },
        { sendUpdates: 'all' },
      ),
    );
    expect(error.code).toBe('invalid_request');
    const reminder = await adapter.patch(
      { calendarProviderId: cal, providerId: copy },
      { reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] } },
      { sendUpdates: 'none' },
    );
    expect(reminder.status).toBe('ok');
  });

  it('cancels a meeting with a comment, once', async () => {
    const { fake, adapter } = harness();
    const cal = fake.primaryCalendarId;
    const id = fake.addEvent(cal, {
      ...simple('Meeting', BASE),
      attendees: graphAttendees([{ email: 'a@example.com' }]),
    });
    const ref = { calendarProviderId: cal, providerId: id };
    expect(await adapter.cancel(ref, 'Moving it')).toEqual({ status: 'deleted' });
    expect(fake.cancellations).toEqual([{ eventId: id, comment: 'Moving it' }]);
    expect(await adapter.cancel(ref, 'Moving it')).toEqual({ status: 'gone' });
    const copy = fake.addEvent(cal, simple('Theirs', BASE), { organizer: 'boss@example.com' });
    expect(
      (await failure(adapter.cancel({ calendarProviderId: cal, providerId: copy }))).code,
    ).toBe('invalid_request');
  });

  it('responds with sendResponse and comment, and skips an answer already given', async () => {
    const { fake, adapter } = harness();
    const cal = fake.primaryCalendarId;
    const id = fake.addEvent(
      cal,
      {
        ...simple('Kickoff', BASE),
        attendees: graphAttendees([
          { email: address },
          { email: 'b@example.com', response: 'accepted' },
        ]),
      },
      { organizer: 'boss@example.com' },
    );
    const ref = { calendarProviderId: cal, providerId: id };
    const answered = await adapter.respond(ref, 'tentative', {
      comment: 'Maybe',
      sendResponse: false,
    });
    expect(answered.selfResponse).toBe('tentative');
    expect(fake.responses).toEqual([
      { eventId: id, action: 'tentativelyAccept', sendResponse: false, comment: 'Maybe' },
    ]);
    expect(fake.sentUpdates.at(-1)).toBe('none');
    await adapter.respond(ref, 'tentative', { sendResponse: true });
    expect(fake.responses).toHaveLength(1);
    // A comment cannot be compared (Graph keeps none): sent again.
    await adapter.respond(ref, 'tentative', { comment: 'Maybe', sendResponse: false });
    expect(fake.responses).toHaveLength(2);
    // Unless the caller replays its own attempt: the answer is there, nothing is sent.
    await adapter.respond(ref, 'tentative', {
      comment: 'Maybe',
      sendResponse: false,
      replay: true,
    });
    expect(fake.responses).toHaveLength(2);
    // The same answer, now told to the organizer after a silent one: sent again.
    await adapter.respond(ref, 'tentative', { sendResponse: true, previousSendResponse: false });
    expect(fake.responses.at(-1)).toMatchObject({ sendResponse: true, comment: null });
    expect(fake.responses).toHaveLength(3);
    await adapter.respond(ref, 'tentative', { sendResponse: true, previousSendResponse: true });
    expect(fake.responses).toHaveLength(3);
    const mine = fake.addEvent(cal, simple('Mine', BASE));
    expect(
      (
        await failure(
          adapter.respond({ calendarProviderId: cal, providerId: mine }, 'accepted', {
            sendResponse: true,
          }),
        )
      ).code,
    ).toBe('invalid_request');
    expect(
      (
        await failure(
          adapter.respond({ calendarProviderId: cal, providerId: 'ev-none' }, 'accepted', {
            sendResponse: true,
          }),
        )
      ).code,
    ).toBe('not_found');
  });

  it('takes a decline that removed the meeting for success, also on a retry', async () => {
    const { fake, adapter } = harness({ declineRemoves: true });
    const cal = fake.primaryCalendarId;
    const invite = () =>
      fake.addEvent(
        cal,
        { ...simple('Kickoff', BASE), attendees: graphAttendees([{ email: address }]) },
        { organizer: 'boss@example.com' },
      );
    const id = invite();
    const ref = { calendarProviderId: cal, providerId: id };
    const answered = await adapter.respond(ref, 'declined', { sendResponse: true });
    expect(answered).toMatchObject({
      providerId: id,
      summary: 'Kickoff',
      selfResponse: 'declined',
    });
    expect(wasRemovedOnDecline(answered)).toBe(true);
    expect(fake.event(id)).toBeNull();
    // A retry after a lost response: the meeting is already gone, nothing is sent again.
    const retried = await adapter.respond(ref, 'declined', { sendResponse: true });
    expect([retried.providerId, retried.selfResponse, wasRemovedOnDecline(retried)]).toEqual([
      id,
      'declined',
      true,
    ]);
    expect(fake.responses).toHaveLength(1);
    // The decline's response lost: the retry finds the meeting gone and settles.
    const second = invite();
    fake.loseNextResponse();
    await failure(
      adapter.respond({ calendarProviderId: cal, providerId: second }, 'declined', {
        sendResponse: true,
      }),
    );
    const settled = await adapter.respond(
      { calendarProviderId: cal, providerId: second },
      'declined',
      {
        sendResponse: true,
      },
    );
    expect(settled.selfResponse).toBe('declined');
    // Other answers on a missing event stay failures, and a kept answer is not marked.
    expect(
      (
        await failure(
          adapter.respond({ calendarProviderId: cal, providerId: second }, 'accepted', {
            sendResponse: true,
          }),
        )
      ).code,
    ).toBe('not_found');
    const third = invite();
    const accepted = await adapter.respond(
      { calendarProviderId: cal, providerId: third },
      'accepted',
      {
        sendResponse: true,
      },
    );
    expect(wasRemovedOnDecline(accepted)).toBe(false);
  });

  it('does not retry a write after a network failure', async () => {
    const { fake, adapter } = harness();
    fake.injectFault({ status: 0, match: 'POST' });
    const error = await failure(
      adapter.insert(
        fake.primaryCalendarId,
        { summary: 'X', start: at(BASE), end: at(BASE + 3_600_000) },
        {
          clientId: CEV,
          sendUpdates: 'none',
        },
      ),
    );
    expect(error.code).toBe('network');
    expect(fake.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });
});

describe('Graph calendar adapter: event messages', () => {
  it('finds the event an eventMessage refers to, and null otherwise', async () => {
    const { fake, adapter } = harness();
    const work = fake.addCalendar({ name: 'Work' });
    const id = fake.addEvent(work, simple('Invite', BASE), { organizer: 'boss@example.com' });
    fake.addEventMessage('msg-invite', id);
    fake.addEventMessage('msg-plain', null);
    expect(await adapter.eventForMessage('msg-invite')).toEqual({
      calendarProviderId: work,
      providerId: id,
    });
    expect(await adapter.eventForMessage('msg-plain')).toBeNull();
    expect(await adapter.eventForMessage('msg-unknown')).toBeNull();
    const expand = fake.requests
      .find((r) => r.path === '/me/messages/msg-invite')!
      .query.get('$expand');
    expect(expand).toBe('microsoft.graph.eventMessage/event($select=id)');
  });
});

describe('Graph calendar adapter: errors and throttling', () => {
  it('surfaces a MailboxConcurrency 429 as a concurrency throttle and narrows the gate', async () => {
    const gate = new RequestGate({ maxInFlight: 4, reservedForWrites: 1 });
    const seen: Array<string | undefined> = [];
    const { fake, adapter } = harness(
      {},
      { gate, onRateLimited: (_ms, refusal) => seen.push(refusal.throttle) },
    );
    fake.throttleNext(1, 3000, 'concurrency');
    const error = await failure(adapter.listCalendars());
    expect(error).toMatchObject({ code: 'rate_limited', retryAfterMs: 3000 });
    expect(error.refusal).toMatchObject({
      status: 429,
      reason: 'ApplicationThrottled',
      throttle: 'concurrency',
    });
    expect(gate.refusals).toBe(1);
    fake.throttleNext(1, 1000, 'rate');
    await failure(adapter.listCalendars());
    expect(seen).toEqual(['concurrency', 'rate']);
    expect(gate.refusals).toBe(1);
  });

  it('treats 503 and 504 as throttling and retries other 5xx and network failures on reads', async () => {
    const { fake, adapter, sleeps } = harness();
    fake.injectFault({ status: 503, retryAfterSeconds: 4, match: 'GET /me' });
    expect(await failure(adapter.listCalendars())).toMatchObject({
      code: 'rate_limited',
      retryAfterMs: 4000,
    });
    fake.injectFault({ status: 504, match: 'GET /me' });
    const gateway = await failure(adapter.listCalendars());
    expect(gateway).toMatchObject({ code: 'rate_limited', retryAfterMs: null });
    expect(gateway.refusal).toMatchObject({ status: 504, throttle: 'rate' });
    fake.injectFault({ status: 503, match: 'GET /me' });
    expect((await failure(adapter.listCalendars())).code).toBe('rate_limited');
    fake.injectFault({ status: 500, times: 2 });
    fake.injectFault({ status: 0, times: 1 });
    expect((await adapter.listCalendars()).length).toBe(1);
    expect(sleeps.length).toBe(3);
    fake.injectFault({ status: 502, times: 4 });
    expect((await failure(adapter.listCalendars())).code).toBe('provider');
  });

  it('retries a 401 once with a fresh token, then fails as auth_expired', async () => {
    const { fake, adapter } = harness();
    fake.injectFault({ status: 401, times: 1 });
    expect((await adapter.listCalendars()).length).toBe(1);
    fake.injectFault({ status: 401, times: 2 });
    expect((await failure(adapter.listCalendars())).code).toBe('auth_expired');
  });

  it('takes an empty or invalid 200 body for a provider fault', async () => {
    const { adapter } = harness();
    const broken = createGraphCalendarAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('t') },
        fetch: () => Promise.resolve(new Response('', { status: 200 })),
      },
      { address, sleep: () => Promise.resolve() },
    );
    expect((await failure(broken.listCalendars())).code).toBe('provider');
    const invalid = createGraphCalendarAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('t') },
        fetch: () => Promise.resolve(new Response('{oops', { status: 200 })),
      },
      { address, sleep: () => Promise.resolve() },
    );
    expect((await failure(invalid.listCalendars())).code).toBe('provider');
    await adapter.close();
  });

  it('never follows a link to another host', async () => {
    const { fake, adapter } = harness();
    const primary = await calendarById(adapter, fake.primaryCalendarId);
    const error = await failure(
      adapter.sync(primary, 'delta:https://evil.example/v1.0/me/calendarView/delta', window),
    );
    expect(error.code).toBe('provider');
    expect(fake.requests.some((r) => r.query.get('$deltatoken') !== null)).toBe(false);
  });
});

describe('Graph calendar adapter: mailbox concurrency across mail and calendar', () => {
  it('stays within 4 requests in flight with the shared gate, and is refused without it', async () => {
    async function run(withGate: boolean) {
      const meter = new GraphConcurrencyMeter(4);
      const mail = new GraphFake({ address });
      const calendar = new GraphCalendarFake({
        address,
        accessToken: FAKE_GRAPH_TOKEN,
        concurrency: meter,
        latencyMs: 5,
      });
      const gate = withGate ? new RequestGate({ maxInFlight: 4, reservedForWrites: 1 }) : undefined;
      const shared = calendar.fetchWith(mail.fetch);
      // What the gate injection does for the mail adapter: its requests take the same gate.
      const gatedFetch: typeof globalThis.fetch = async (input, init) => {
        const release = await gate?.acquire('read');
        try {
          return await shared(input, init);
        } finally {
          release?.();
        }
      };
      const mailAdapter = createGraphAdapter(
        {
          credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_GRAPH_TOKEN) },
          fetch: gatedFetch,
        },
        { baseUrl: mail.baseUrl, sleep: () => Promise.resolve(), maxRetries: 0 },
      );
      const calendarAdapter = createGraphCalendarAdapter(
        {
          credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(FAKE_GRAPH_TOKEN) },
          fetch: shared,
        },
        {
          baseUrl: calendar.baseUrl,
          address,
          ...(gate ? { gate } : {}),
          sleep: () => Promise.resolve(),
        },
      );
      const results = await Promise.allSettled([
        ...Array.from({ length: 6 }, () => calendarAdapter.listCalendars()),
        ...Array.from({ length: 6 }, () => mailAdapter.listFolders()),
      ]);
      return { meter, rejected: results.filter((r) => r.status === 'rejected').length };
    }
    const gated = await run(true);
    expect(gated.meter.max).toBeLessThanOrEqual(4);
    expect(gated.meter.refusals).toBe(0);
    expect(gated.rejected).toBe(0);
    const ungated = await run(false);
    expect(ungated.meter.refusals).toBeGreaterThan(0);
  });
});
