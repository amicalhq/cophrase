// SPDX-License-Identifier: AGPL-3.0-only

// The fake's strictness: requests the real API refuses are refused here too.
import { describe, expect, it } from 'vitest';
import { expandSeries } from './fake-recurrence.ts';
import { FAKE_CALENDAR_ACCESS_TOKEN, GoogleCalendarFake } from './fake.ts';
import type { GoogleEvent, GoogleEventList } from './types.ts';

const address = 'user@cophrase.test';
const BASE = Date.UTC(2026, 11, 7, 10, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const root = 'https://www.googleapis.com/calendar/v3/';

function call(
  fake: GoogleCalendarFake,
  method: string,
  path: string,
  query: Record<string, string> = {},
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const url = new URL(path, root);
  for (const [key, value] of Object.entries(query)) url.searchParams.append(key, value);
  return fake.fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${FAKE_CALENDAR_ACCESS_TOKEN}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function reason(response: Response): Promise<[number, string | undefined]> {
  const body = (await response.json()) as { error?: { errors?: Array<{ reason?: string }> } };
  return [response.status, body.error?.errors?.[0]?.reason];
}

const events = `calendars/${encodeURIComponent(address)}/events`;
const listing = { singleEvents: 'false', showDeleted: 'true', maxResults: '1' };

function meeting(summary: string, offset = 0): Partial<GoogleEvent> {
  return {
    summary,
    start: { dateTime: new Date(BASE + offset).toISOString(), timeZone: 'UTC' },
    end: { dateTime: new Date(BASE + offset + HOUR).toISOString(), timeZone: 'UTC' },
  };
}

describe('Google Calendar fake', () => {
  it('refuses sync-token requests with other parameters or forbidden filters', async () => {
    const fake = new GoogleCalendarFake({ address });
    fake.addEvent(address, meeting('A'));
    const full = (await (await call(fake, 'GET', events, listing)).json()) as GoogleEventList;
    const token = full.nextSyncToken!;
    expect(token).toBeTruthy();
    expect(
      await reason(
        await call(fake, 'GET', events, {
          ...listing,
          syncToken: token,
          timeMin: new Date(BASE).toISOString(),
        }),
      ),
    ).toEqual([400, 'invalid']);
    expect(
      await reason(
        await call(fake, 'GET', events, { ...listing, showDeleted: 'false', syncToken: token }),
      ),
    ).toEqual([400, 'invalid']);
    expect(
      await reason(
        await call(fake, 'GET', events, { ...listing, maxResults: '5', syncToken: token }),
      ),
    ).toEqual([400, 'invalid']);
    expect((await call(fake, 'GET', events, { ...listing, syncToken: token })).status).toBe(200);
  });

  it('refuses a page token with changed parameters', async () => {
    const fake = new GoogleCalendarFake({ address });
    fake.addEvent(address, meeting('A'));
    fake.addEvent(address, meeting('B', HOUR));
    const first = (await (await call(fake, 'GET', events, listing)).json()) as GoogleEventList;
    expect(first.nextPageToken).toBeTruthy();
    expect(
      await reason(
        await call(fake, 'GET', events, {
          ...listing,
          singleEvents: 'true',
          pageToken: first.nextPageToken!,
        }),
      ),
    ).toEqual([400, 'invalid']);
  });

  it('requires the sync token on the pages of an incremental round', async () => {
    const fake = new GoogleCalendarFake({ address });
    fake.addEvent(address, meeting('A'));
    const full = (await (await call(fake, 'GET', events, listing)).json()) as GoogleEventList;
    fake.addEvent(address, meeting('B', HOUR));
    fake.addEvent(address, meeting('C', 2 * HOUR));
    const syncToken = full.nextSyncToken!;
    const first = (await (
      await call(fake, 'GET', events, { ...listing, syncToken })
    ).json()) as GoogleEventList;
    const pageToken = first.nextPageToken!;
    expect(pageToken).toBeTruthy();
    expect(await reason(await call(fake, 'GET', events, { ...listing, pageToken }))).toEqual([
      400,
      'invalid',
    ]);
    expect((await call(fake, 'GET', events, { ...listing, pageToken, syncToken })).status).toBe(
      200,
    );
  });

  it('never skips an event when others change mid-round', async () => {
    const fake = new GoogleCalendarFake({ address });
    const ids = ['A', 'B', 'C', 'D'].map((s, i) => fake.addEvent(address, meeting(s, i * HOUR)));
    const seen = new Set<string>();
    let page = (await (await call(fake, 'GET', events, listing)).json()) as GoogleEventList;
    page.items?.forEach((e) => seen.add(e.id));
    // The first event changes while the round pages on.
    fake.updateEvent(address, ids[0]!, { summary: 'A2' });
    while (page.nextPageToken) {
      page = (await (
        await call(fake, 'GET', events, { ...listing, pageToken: page.nextPageToken })
      ).json()) as GoogleEventList;
      page.items?.forEach((e) => seen.add(e.id));
    }
    expect([...seen].sort()).toEqual([...ids].sort());
    const next = (await (
      await call(fake, 'GET', events, {
        ...listing,
        maxResults: '1',
        syncToken: page.nextSyncToken!,
      })
    ).json()) as GoogleEventList;
    expect(next.items?.map((e) => e.summary)).toEqual(['A2']);
  });

  it('validates ids, recurrence zones and time ranges on insert', async () => {
    const fake = new GoogleCalendarFake({ address });
    expect(
      await reason(await call(fake, 'POST', events, {}, { ...meeting('x'), id: 'UPPER_case' })),
    ).toEqual([400, 'invalid']);
    expect(
      await reason(await call(fake, 'POST', events, {}, { ...meeting('x'), id: 'abcde' })),
    ).toEqual([200, undefined]);
    expect(
      await reason(await call(fake, 'POST', events, {}, { ...meeting('x'), id: 'abcde' })),
    ).toEqual([409, 'duplicate']);
    const noZone = {
      summary: 'Series',
      start: { dateTime: new Date(BASE).toISOString() },
      end: { dateTime: new Date(BASE + HOUR).toISOString() },
      recurrence: ['RRULE:FREQ=DAILY;COUNT=2'],
    };
    expect(await reason(await call(fake, 'POST', events, {}, noZone))).toEqual([400, 'invalid']);
    expect(
      await reason(
        await call(fake, 'POST', events, {}, { ...meeting('x'), recurrence: ['RRULE:COUNT=2'] }),
      ),
    ).toEqual([400, 'invalid']);
    expect(
      await reason(
        await call(
          fake,
          'POST',
          events,
          {},
          { summary: 'Backwards', start: { date: '2026-12-08' }, end: { date: '2026-12-08' } },
        ),
      ),
    ).toEqual([400, 'timeRangeEmpty']);
  });

  it('keeps tombstones: get shows cancelled, a second delete is 410, insert of the id is 409', async () => {
    const fake = new GoogleCalendarFake({ address });
    await call(fake, 'POST', events, {}, { ...meeting('x'), id: 'abcdef' });
    expect((await call(fake, 'DELETE', `${events}/abcdef`, { sendUpdates: 'all' })).status).toBe(
      204,
    );
    const tombstone = (await (await call(fake, 'GET', `${events}/abcdef`)).json()) as GoogleEvent;
    expect(tombstone.status).toBe('cancelled');
    expect(await reason(await call(fake, 'DELETE', `${events}/abcdef`))).toEqual([410, 'deleted']);
    expect(
      await reason(await call(fake, 'POST', events, {}, { ...meeting('x'), id: 'abcdef' })),
    ).toEqual([409, 'duplicate']);
    expect(fake.sentUpdates.map((s) => [s.endpoint, s.value])).toEqual([
      ['insert', 'none'],
      ['delete', 'all'],
    ]);
  });

  it('checks If-Match on patch and delete', async () => {
    const fake = new GoogleCalendarFake({ address });
    const id = fake.addEvent(address, meeting('x'));
    const etag = fake.event(address, id)!.etag!;
    fake.updateEvent(address, id, { location: 'Elsewhere' });
    expect(
      await reason(
        await call(fake, 'PATCH', `${events}/${id}`, {}, { summary: 'y' }, { 'if-match': etag }),
      ),
    ).toEqual([412, 'conditionNotMet']);
    expect(
      await reason(
        await call(fake, 'DELETE', `${events}/${id}`, {}, undefined, { 'if-match': etag }),
      ),
    ).toEqual([412, 'conditionNotMet']);
    expect(fake.event(address, id)?.summary).toBe('x');
  });

  it('lets a non-organizer change only their own response', async () => {
    const fake = new GoogleCalendarFake({ address });
    const id = fake.addEvent(address, {
      ...meeting('Theirs'),
      organizer: { email: 'boss@example.com' },
      attendees: [{ email: address }, { email: 'b@example.com', responseStatus: 'accepted' }],
    });
    const others = await reason(
      await call(
        fake,
        'PATCH',
        `${events}/${id}`,
        {},
        {
          attendees: [{ email: address }, { email: 'b@example.com', responseStatus: 'declined' }],
        },
      ),
    );
    expect(others).toEqual([403, 'forbiddenForNonOrganizer']);
    const dropped = await reason(
      await call(
        fake,
        'PATCH',
        `${events}/${id}`,
        {},
        { attendees: [{ email: address, responseStatus: 'accepted' }] },
      ),
    );
    expect(dropped).toEqual([403, 'forbiddenForNonOrganizer']);
    const own = await call(
      fake,
      'PATCH',
      `${events}/${id}`,
      { sendUpdates: 'all' },
      {
        attendees: [
          { email: address, responseStatus: 'accepted' },
          { email: 'b@example.com', responseStatus: 'accepted' },
        ],
      },
    );
    expect(own.status).toBe(200);
    expect(fake.sentUpdates.at(-1)).toMatchObject({ endpoint: 'patch', value: 'all', rsvp: true });
  });

  it('merges an attendeesOmitted patch by address; a short list without it removes attendees', async () => {
    const fake = new GoogleCalendarFake({ address });
    const id = fake.addEvent(address, {
      ...meeting('Mine'),
      attendees: [
        { email: 'a@example.com', responseStatus: 'accepted' },
        { email: 'b@example.com', responseStatus: 'tentative' },
      ],
    });
    const merged = await call(
      fake,
      'PATCH',
      `${events}/${id}`,
      {},
      {
        attendeesOmitted: true,
        attendees: [{ email: 'B@example.com', responseStatus: 'declined' }],
      },
    );
    expect(merged.status).toBe(200);
    expect(fake.event(address, id)!.attendees?.map((a) => [a.email, a.responseStatus])).toEqual([
      ['a@example.com', 'accepted'],
      ['b@example.com', 'declined'],
    ]);
    expect(fake.event(address, id)!.attendeesOmitted).toBeUndefined();
    // The organizer may shorten the list: that removes attendees.
    await call(fake, 'PATCH', `${events}/${id}`, {}, { attendees: [{ email: 'a@example.com' }] });
    expect(fake.event(address, id)!.attendees?.map((a) => a.email)).toEqual(['a@example.com']);
  });

  it('turns an occurrence edit into an exception and a series change cancels orphaned exceptions', async () => {
    const fake = new GoogleCalendarFake({ address });
    const master = fake.addEvent(address, {
      ...meeting('Weekly'),
      recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4'],
    });
    const third = fake.editOccurrence(address, master, BASE + 14 * DAY, {
      summary: 'Third (moved)',
    });
    expect(third).toBe(`${master}_20261221T100000Z`);
    expect(fake.event(address, third)).toMatchObject({
      recurringEventId: master,
      summary: 'Third (moved)',
    });
    // Unknown occurrence stamps are not instances.
    expect(fake.event(address, `${master}_20261222T100000Z`)).toBeNull();
    fake.updateEvent(address, master, { recurrence: ['RRULE:FREQ=WEEKLY;COUNT=2'] });
    expect(fake.event(address, third)).toBeNull();
    const instances = (await (
      await call(fake, 'GET', `${events}/${master}/instances`, { showDeleted: 'true' })
    ).json()) as GoogleEventList;
    expect(instances.items?.map((e) => e.status ?? 'confirmed')).toEqual([
      'confirmed',
      'confirmed',
    ]);
  });

  it('accepts any token when configured without one, and refuses a wrong one', async () => {
    const strict = new GoogleCalendarFake({ address });
    const response = await strict.fetch(new URL('users/me/calendarList', root), {
      headers: { authorization: 'Bearer nope' },
    });
    expect(response.status).toBe(401);
    const open = new GoogleCalendarFake({ address, accessToken: null });
    expect((await open.fetch(new URL('users/me/calendarList', root))).status).toBe(200);
  });
});

describe('fake recurrence expansion', () => {
  it('expands weekly BYDAY with COUNT, UNTIL and EXDATE', () => {
    const monday = BASE;
    expect(
      expandSeries(monday, ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4'], monday + 60 * DAY),
    ).toEqual([monday, monday + 2 * DAY, monday + 7 * DAY, monday + 9 * DAY]);
    expect(
      expandSeries(
        monday,
        ['RRULE:FREQ=DAILY;UNTIL=20261209T100000Z', 'EXDATE:20261208T100000Z'],
        monday + 60 * DAY,
      ),
    ).toEqual([monday, monday + 2 * DAY]);
  });

  it('skips months without the day and stops at the limit for endless rules', () => {
    const jan31 = Date.UTC(2027, 0, 31, 9);
    expect(
      expandSeries(jan31, ['RRULE:FREQ=MONTHLY;COUNT=3'], Date.UTC(2028, 0, 1)).map((ms) =>
        new Date(ms).toISOString().slice(0, 10),
      ),
    ).toEqual(['2027-01-31', '2027-03-31', '2027-05-31']);
    expect(expandSeries(BASE, ['RRULE:FREQ=YEARLY'], BASE + 3 * 366 * DAY)).toHaveLength(4);
  });
});
