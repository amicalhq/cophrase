// SPDX-License-Identifier: AGPL-3.0-only

// The Graph calendar fake's own rules: what it refuses, and its recurrence model.
import { describe, expect, it } from 'vitest';
import type { GraphPatternedRecurrence } from '../calendar/adapter.ts';
import { dayNumber, dayString, patternDays } from './fake-recurrence.ts';
import { FAKE_GRAPH_CALENDAR_TOKEN, GraphCalendarFake } from './fake.ts';
import type { GraphCollection, GraphEvent } from './types.ts';

const PREFER = 'IdType="ImmutableId", outlook.timezone="UTC"';

function call(
  fake: GraphCalendarFake,
  method: string,
  path: string,
  options: { body?: unknown; prefer?: string; ifMatch?: string } = {},
): Promise<Response> {
  const url = path.startsWith('http') ? path : `${fake.baseUrl}${path}`;
  return fake.fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${FAKE_GRAPH_CALENDAR_TOKEN}`,
      prefer: options.prefer ?? PREFER,
      ...(options.ifMatch ? { 'if-match': options.ifMatch } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function code(response: Response): Promise<[number, string | undefined]> {
  const body = (await response.json()) as { error?: { code?: string } };
  return [response.status, body.error?.code];
}

const timed = (subject: string, start: string, zone = 'UTC'): Partial<GraphEvent> => ({
  subject,
  start: { dateTime: `${start}:00`, timeZone: zone },
  end: {
    dateTime: `${start.slice(0, 11)}${String(Number(start.slice(11, 13)) + 1).padStart(2, '0')}:00:00`,
    timeZone: zone,
  },
});

const days = (recurrence: GraphPatternedRecurrence, until: string, clamp = true) =>
  patternDays(recurrence, dayNumber(until), { monthEndClamp: clamp }).map(dayString);

describe('Graph calendar fake: refusals', () => {
  it('requires the immutable-id preference and serves UTC only when asked', async () => {
    const fake = new GraphCalendarFake();
    const id = fake.addEvent(
      fake.primaryCalendarId,
      timed('LA', '2026-12-08T09:00', 'Pacific Standard Time'),
    );
    expect(
      await code(await call(fake, 'GET', `/me/events/${id}`, { prefer: 'outlook.timezone="UTC"' })),
    ).toEqual([400, 'ErrorInvalidRequest']);
    const utc = (await (await call(fake, 'GET', `/me/events/${id}`)).json()) as GraphEvent;
    expect(utc.start).toEqual({ dateTime: '2026-12-08T17:00:00.0000000', timeZone: 'UTC' });
    const local = (await (
      await call(fake, 'GET', `/me/events/${id}`, { prefer: 'IdType="ImmutableId"' })
    ).json()) as GraphEvent;
    expect(local.start).toEqual({
      dateTime: '2026-12-08T09:00:00.0000000',
      timeZone: 'Pacific Standard Time',
    });
    expect(utc.originalStartTimeZone).toBe('Pacific Standard Time');
  });

  it('refuses query options on calendarView delta and changed links', async () => {
    const fake = new GraphCalendarFake();
    const window = 'startDateTime=2026-10-01T00:00:00Z&endDateTime=2027-06-01T00:00:00Z';
    expect((await call(fake, 'GET', `/me/calendarView/delta?${window}&$select=id`)).status).toBe(
      400,
    );
    expect((await call(fake, 'GET', '/me/calendarView/delta')).status).toBe(400);
    const first = (await (
      await call(fake, 'GET', `/me/calendarView/delta?${window}`)
    ).json()) as GraphCollection<GraphEvent>;
    const link = first['@odata.deltaLink']!;
    expect((await call(fake, 'GET', `${link}&$top=5`)).status).toBe(400);
    expect((await call(fake, 'GET', link)).status).toBe(200);
    fake.expireDeltaTokens();
    expect(await code(await call(fake, 'GET', link))).toEqual([410, 'SyncStateNotFound']);
  });

  it('refuses per-calendar delta when told to, but not the primary path', async () => {
    const fake = new GraphCalendarFake({ perCalendarDelta: false });
    const work = fake.addCalendar({ name: 'Work' });
    const window = 'startDateTime=2026-10-01T00:00:00Z&endDateTime=2027-06-01T00:00:00Z';
    expect(
      (await call(fake, 'GET', `/me/calendars/${work}/calendarView/delta?${window}`)).status,
    ).toBe(400);
    expect((await call(fake, 'GET', `/me/calendarView/delta?${window}`)).status).toBe(200);
  });

  it('pages by odata.maxpagesize', async () => {
    const fake = new GraphCalendarFake();
    for (let i = 0; i < 5; i += 1)
      fake.addEvent(fake.primaryCalendarId, timed(`E${i}`, `2026-12-0${i + 1}T10:00`));
    const window = 'startDateTime=2026-10-01T00:00:00Z&endDateTime=2027-06-01T00:00:00Z';
    const prefer = `${PREFER}, odata.maxpagesize=2`;
    const first = (await (
      await call(fake, 'GET', `/me/calendarView/delta?${window}`, { prefer })
    ).json()) as GraphCollection<GraphEvent>;
    expect(first.value).toHaveLength(2);
    expect(first['@odata.nextLink']).toContain('$skiptoken=');
  });

  it('refuses a repeated transactionId, unknown zones, and Teams where not allowed', async () => {
    const fake = new GraphCalendarFake();
    const path = `/me/calendars/${fake.primaryCalendarId}/events`;
    const body = { ...timed('A', '2026-12-08T09:00'), transactionId: 'cev_x' };
    expect((await call(fake, 'POST', path, { body })).status).toBe(201);
    expect(await code(await call(fake, 'POST', path, { body }))).toEqual([
      409,
      'ErrorDuplicateTransactionId',
    ]);
    expect(
      (await call(fake, 'POST', path, { body: timed('B', '2026-12-08T09:00', 'Mars/Olympus') }))
        .status,
    ).toBe(400);
    expect(
      (
        await call(fake, 'POST', path, {
          body: {
            ...timed('C', '2026-12-08T09:00'),
            isOnlineMeeting: true,
            onlineMeetingProvider: 'teamsForBusiness',
          },
        })
      ).status,
    ).toBe(400);
  });

  it('honours If-Match only in honour mode', async () => {
    for (const mode of ['honour', 'ignore'] as const) {
      const fake = new GraphCalendarFake({ ifMatch: mode });
      const id = fake.addEvent(fake.primaryCalendarId, timed('A', '2026-12-08T09:00'));
      const response = await call(fake, 'PATCH', `/me/events/${id}`, {
        body: { subject: 'B' },
        ifMatch: 'W/"stale"',
      });
      expect(response.status).toBe(mode === 'honour' ? 412 : 200);
    }
  });

  it('answers deletes of a missing event with 404 and empty bodies for writes without content', async () => {
    const fake = new GraphCalendarFake();
    const id = fake.addEvent(fake.primaryCalendarId, timed('A', '2026-12-08T09:00'));
    const deleted = await call(fake, 'DELETE', `/me/events/${id}`);
    expect([deleted.status, await deleted.text()]).toEqual([204, '']);
    expect(await code(await call(fake, 'DELETE', `/me/events/${id}`))).toEqual([
      404,
      'ErrorItemNotFound',
    ]);
  });

  it('serves cancelledOccurrences only when selected, exceptions only when expanded', async () => {
    const fake = new GraphCalendarFake();
    const master = fake.addEvent(fake.primaryCalendarId, {
      ...timed('S', '2026-12-07T10:00'),
      recurrence: {
        pattern: { type: 'daily', interval: 1 },
        range: { type: 'numbered', startDate: '2026-12-07', numberOfOccurrences: 3 },
      },
    });
    fake.cancelOccurrence(fake.primaryCalendarId, master, Date.UTC(2026, 11, 8, 10));
    fake.editOccurrence(fake.primaryCalendarId, master, Date.UTC(2026, 11, 9, 10), {
      subject: 'S!',
    });
    const plain = (await (await call(fake, 'GET', `/me/events/${master}`)).json()) as GraphEvent;
    expect(plain.cancelledOccurrences).toBeUndefined();
    expect(plain.exceptionOccurrences).toBeUndefined();
    const full = (await (
      await call(
        fake,
        'GET',
        `/me/events/${master}?$select=id,subject,cancelledOccurrences&$expand=exceptionOccurrences`,
      )
    ).json()) as GraphEvent;
    expect(full.cancelledOccurrences).toEqual([`OID.${master}.2026-12-08`]);
    expect(full.exceptionOccurrences?.map((e) => [e.subject, e.type])).toEqual([
      ['S!', 'exception'],
    ]);
    expect(full.start).toBeUndefined();
  });
});

describe('Graph calendar fake: recurrence', () => {
  it('clamps or skips day 31 in shorter months', () => {
    const monthly: GraphPatternedRecurrence = {
      pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 31 },
      range: { type: 'numbered', startDate: '2027-01-31', numberOfOccurrences: 4 },
    };
    expect(days(monthly, '2028-01-01')).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
    ]);
    expect(days(monthly, '2028-01-01', false)).toEqual([
      '2027-01-31',
      '2027-03-31',
      '2027-05-31',
      '2027-07-31',
    ]);
  });

  it('expands weekly, relative and yearly patterns', () => {
    expect(
      days(
        {
          pattern: {
            type: 'weekly',
            interval: 2,
            daysOfWeek: ['tuesday', 'thursday'],
            firstDayOfWeek: 'sunday',
          },
          range: { type: 'endDate', startDate: '2026-12-01', endDate: '2026-12-31' },
        },
        '2027-12-31',
      ),
    ).toEqual(['2026-12-01', '2026-12-03', '2026-12-15', '2026-12-17', '2026-12-29', '2026-12-31']);
    expect(
      days(
        {
          pattern: { type: 'relativeMonthly', interval: 1, daysOfWeek: ['friday'], index: 'last' },
          range: { type: 'numbered', startDate: '2026-12-01', numberOfOccurrences: 3 },
        },
        '2027-12-31',
      ),
    ).toEqual(['2026-12-25', '2027-01-29', '2027-02-26']);
    expect(
      days(
        {
          pattern: { type: 'absoluteYearly', interval: 1, month: 2, dayOfMonth: 29 },
          range: { type: 'numbered', startDate: '2027-01-01', numberOfOccurrences: 2 },
        },
        '2035-01-01',
      ),
    ).toEqual(['2027-02-28', '2028-02-29']);
    expect(
      days(
        {
          pattern: {
            type: 'relativeYearly',
            interval: 1,
            month: 11,
            daysOfWeek: ['thursday'],
            index: 'fourth',
          },
          range: { type: 'numbered', startDate: '2026-01-01', numberOfOccurrences: 2 },
        },
        '2035-01-01',
      ),
    ).toEqual(['2026-11-26', '2027-11-25']);
    expect(
      days(
        {
          pattern: { type: 'daily', interval: 3 },
          range: { type: 'noEnd', startDate: '2026-12-30' },
        },
        '2027-01-06',
      ),
    ).toEqual(['2026-12-30', '2027-01-02', '2027-01-05']);
  });

  it('keeps the local time in recurrenceTimeZone across DST, given IANA or Windows names', async () => {
    for (const zone of ['America/New_York', 'Eastern Standard Time']) {
      const fake = new GraphCalendarFake();
      fake.addEvent(fake.primaryCalendarId, {
        ...timed('NY', '2027-03-08T10:00', zone),
        recurrence: {
          pattern: {
            type: 'weekly',
            interval: 1,
            daysOfWeek: ['monday'],
            firstDayOfWeek: 'sunday',
          },
          range: {
            type: 'numbered',
            startDate: '2027-03-08',
            numberOfOccurrences: 2,
            recurrenceTimeZone: zone,
          },
        },
      });
      const view = (await (
        await call(
          fake,
          'GET',
          `/me/calendars/${fake.primaryCalendarId}/calendarView?startDateTime=2027-03-01T00:00:00Z&endDateTime=2027-04-01T00:00:00Z`,
        )
      ).json()) as GraphCollection<GraphEvent>;
      // New York moves to daylight time on 2027-03-14: 15:00Z, then 14:00Z.
      expect(view.value?.map((e) => e.start?.dateTime)).toEqual([
        '2027-03-08T15:00:00.0000000',
        '2027-03-15T14:00:00.0000000',
      ]);
    }
  });

  it('keeps occurrence ids through a truncation and drops the exceptions it leaves behind', () => {
    const fake = new GraphCalendarFake();
    const master = fake.addEvent(fake.primaryCalendarId, {
      ...timed('W', '2026-12-07T10:00'),
      recurrence: {
        pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' },
        range: { type: 'numbered', startDate: '2026-12-07', numberOfOccurrences: 4 },
      },
    });
    const late = fake.editOccurrence(fake.primaryCalendarId, master, Date.UTC(2026, 11, 28, 10), {
      subject: 'late',
    });
    expect(fake.event(late)?.type).toBe('exception');
    fake.updateEvent(fake.primaryCalendarId, master, {
      recurrence: {
        pattern: { type: 'weekly', interval: 1, daysOfWeek: ['monday'], firstDayOfWeek: 'monday' },
        range: { type: 'endDate', startDate: '2026-12-07', endDate: '2026-12-20' },
      },
    });
    expect(fake.event(late)).toBeNull();
    expect(fake.event(`${master}_20261214`)?.type).toBe('occurrence');
  });
});
