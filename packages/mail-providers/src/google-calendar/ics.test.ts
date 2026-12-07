// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import { createGoogleCalendarAdapter } from './adapter.ts';
import { FAKE_CALENDAR_ACCESS_TOKEN, GoogleCalendarFake } from './fake.ts';
import { ICS_MAX_BYTES, icsToGoogleEvent } from './ics.ts';

const address = 'user@cophrase.test';

function invite({
  uid = 'meeting-1@example.com',
  sequence = 0,
  organizer = 'boss@example.com',
  summary = 'Quarterly review',
  status,
}: {
  uid?: string;
  sequence?: number;
  organizer?: string;
  summary?: string;
  status?: string;
} = {}) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:REQUEST',
    'BEGIN:VTIMEZONE',
    'TZID:Europe/London',
    'BEGIN:STANDARD',
    'DTSTART:19701025T020000',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `SEQUENCE:${sequence}`,
    `SUMMARY:${summary}`,
    'DESCRIPTION:Line one\\nLine two\\, with comma',
    'LOCATION:Room 4',
    'DTSTART;TZID=Europe/London:20261207T100000',
    'DTEND;TZID=Europe/London:20261207T110000',
    'RRULE:FREQ=WEEKLY;COUNT=4',
    'EXDATE;TZID=Europe/London:20261214T100000',
    `ORGANIZER;CN="Boss, The":mailto:${organizer}`,
    `ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${address}`,
    'ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:opt@example.com',
    'ATTENDEE;CUTYPE=ROOM:mailto:room@example.com',
    'ATTENDEE:https://example.com/not-mail',
    'ATTACH:https://example.com/agenda.pdf',
    ...(status ? [`STATUS:${status}`] : []),
    'BEGIN:VALARM',
    'SUMMARY:Alarm text',
    'TRIGGER:-PT15M',
    'END:VALARM',
    'END:VEVENT',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'RECURRENCE-ID;TZID=Europe/London:20261221T100000',
    'SUMMARY:Moved occurrence',
    'DTSTART;TZID=Europe/London:20261221T120000',
    'DTEND;TZID=Europe/London:20261221T130000',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

describe('ICS for events.import', () => {
  it('reads the series VEVENT into an Event resource', () => {
    expect(icsToGoogleEvent(invite())).toEqual({
      iCalUID: 'meeting-1@example.com',
      sequence: 0,
      summary: 'Quarterly review',
      description: 'Line one\nLine two, with comma',
      location: 'Room 4',
      start: { dateTime: '2026-12-07T10:00:00', timeZone: 'Europe/London' },
      end: { dateTime: '2026-12-07T11:00:00', timeZone: 'Europe/London' },
      recurrence: ['RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;TZID=Europe/London:20261214T100000'],
      organizer: { email: 'boss@example.com', displayName: 'Boss, The' },
      attendees: [
        { email: address, displayName: 'Me', responseStatus: 'needsAction' },
        { email: 'opt@example.com', responseStatus: 'accepted', optional: true },
        { email: 'room@example.com', responseStatus: 'needsAction', resource: true },
      ],
    });
  });

  it('reads all-day, UTC and folded lines', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:day@example.com',
      'SUMMARY:A very long',
      '  folded title',
      'DTSTART;VALUE=DATE:20261224',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:other@example.com',
      'DTSTART:20261224T090000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\n');
    const event = icsToGoogleEvent(ics);
    expect(event).toMatchObject({
      iCalUID: 'day@example.com',
      summary: 'A very long folded title',
      start: { date: '2026-12-24' },
      end: { date: '2026-12-25' },
    });
    expect(event.status).toBeUndefined();
    expect(
      icsToGoogleEvent(ics.replace(/BEGIN:VEVENT\nUID:day[\s\S]*?END:VEVENT\n/, '')).start,
    ).toEqual({ dateTime: '2026-12-24T09:00:00Z' });
  });

  const one = (...lines: string[]) =>
    [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:z@example.com',
      ...lines,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

  it('maps Windows TZIDs through the injected resolver, on DTSTART and recurrence lines', () => {
    const windows: Record<string, string> = { 'W. Europe Standard Time': 'Europe/Berlin' };
    const resolveZone = (tzid: string) => windows[tzid] ?? null;
    const ics = one(
      'DTSTART;TZID="W. Europe Standard Time":20261207T100000',
      'DTEND;TZID=W. Europe Standard Time:20261207T110000',
      'RRULE:FREQ=DAILY;COUNT=3',
      'EXDATE;TZID=W. Europe Standard Time:20261208T100000',
    );
    expect(icsToGoogleEvent(ics, { resolveZone })).toMatchObject({
      start: { dateTime: '2026-12-07T10:00:00', timeZone: 'Europe/Berlin' },
      end: { dateTime: '2026-12-07T11:00:00', timeZone: 'Europe/Berlin' },
      recurrence: ['RRULE:FREQ=DAILY;COUNT=3', 'EXDATE;TZID=Europe/Berlin:20261208T100000'],
    });
    // Without a resolver only IANA names pass; an unmapped name is refused either way.
    expect(() => icsToGoogleEvent(ics)).toThrow(ProviderError);
    expect(() =>
      icsToGoogleEvent(one('DTSTART;TZID=Mars/Olympus:20261207T100000'), { resolveZone }),
    ).toThrow(ProviderError);
  });

  it('honours DURATION when DTEND is absent', () => {
    expect(icsToGoogleEvent(one('DTSTART:20261207T100000Z', 'DURATION:PT1H30M')).end).toEqual({
      dateTime: '2026-12-07T11:30:00Z',
    });
    expect(
      icsToGoogleEvent(one('DTSTART;TZID=Europe/London:20261207T230000', 'DURATION:P1DT2H')).end,
    ).toEqual({ dateTime: '2026-12-09T01:00:00', timeZone: 'Europe/London' });
    expect(icsToGoogleEvent(one('DTSTART;VALUE=DATE:20261224', 'DURATION:P2W')).end).toEqual({
      date: '2027-01-07',
    });
    expect(() => icsToGoogleEvent(one('DTSTART;VALUE=DATE:20261224', 'DURATION:PT1H'))).toThrow(
      ProviderError,
    );
    expect(() => icsToGoogleEvent(one('DTSTART:20261207T100000Z', 'DURATION:-PT1H'))).toThrow(
      ProviderError,
    );
  });

  it('refuses a cancellation and an invitation to a single occurrence', () => {
    expect(() => icsToGoogleEvent(one('DTSTART:20261207T100000Z', 'STATUS:CANCELLED'))).toThrow(
      ProviderError,
    );
    expect(() =>
      icsToGoogleEvent(one('RECURRENCE-ID:20261214T100000Z', 'DTSTART:20261214T120000Z')),
    ).toThrow(ProviderError);
  });

  it('refuses input outside the limits or without a UID or start', () => {
    const refuse = (ics: string) => {
      expect(() => icsToGoogleEvent(ics)).toThrow(ProviderError);
    };
    refuse('x'.repeat(ICS_MAX_BYTES + 1));
    refuse(
      `BEGIN:VCALENDAR\n${'BEGIN:VEVENT\nUID:a\nDTSTART:20261224T090000Z\nEND:VEVENT\n'.repeat(60)}END:VCALENDAR`,
    );
    refuse('BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20261224T090000Z\nEND:VEVENT\nEND:VCALENDAR');
    refuse('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:a\nEND:VEVENT\nEND:VCALENDAR');
    refuse('not an ics');
    const attendees = Array.from({ length: 501 }, (_, i) => `ATTENDEE:mailto:a${i}@example.com`);
    refuse(
      [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:a',
        'DTSTART:20261224T090000Z',
        ...attendees,
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\n'),
    );
  });
});

describe('importIcs', () => {
  function setup() {
    const fake = new GoogleCalendarFake({ address });
    const adapter = createGoogleCalendarAdapter(
      {
        credentials: {
          kind: 'oauth',
          getAccessToken: () => Promise.resolve(FAKE_CALENDAR_ACCESS_TOKEN),
        },
        fetch: fake.fetch,
      },
      { sleep: () => Promise.resolve() },
    );
    return { fake, adapter };
  }

  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (e: unknown) => e,
    );

  it('adds an event from an ICS', async () => {
    const { fake, adapter } = setup();
    const first = await adapter.importIcs!(address, invite());
    expect(first).toMatchObject({
      icalUid: 'meeting-1@example.com',
      kind: 'master',
      summary: 'Quarterly review',
    });
    expect(fake.sentUpdates.map((s) => s.endpoint)).toEqual(['import']);
  });

  it('never imports over an existing UID, whatever ORGANIZER and SEQUENCE claim', async () => {
    const { fake, adapter } = setup();
    await adapter.importIcs!(address, invite());
    for (const ics of [
      invite({ sequence: 9, summary: 'Same organizer, newer' }),
      invite({ organizer: 'mallory@example.com', sequence: 9 }),
    ]) {
      const error = await refusal(adapter.importIcs!(address, ics));
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).code).toBe('invalid_request');
    }
    // The user's own event with that UID is never replaced by mail either.
    const own = fake.addEvent(address, {
      summary: 'Mine',
      start: { date: '2026-12-01' },
      end: { date: '2026-12-02' },
    });
    const ownUid = fake.event(address, own)!.iCalUID!;
    const organizerSelf = await refusal(
      adapter.importIcs!(address, invite({ uid: ownUid, organizer: address, sequence: 5 })),
    );
    expect((organizerSelf as ProviderError).code).toBe('invalid_request');
    expect(
      fake
        .events(address)
        .map((e) => e.summary)
        .sort(),
    ).toEqual(['Mine', 'Quarterly review']);
    expect(fake.sentUpdates.map((s) => s.endpoint)).toEqual(['import']);
  });

  it('refuses when the UID listing does not fit one page', async () => {
    const fake = new GoogleCalendarFake({ address });
    const fetch: typeof globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'GET' && new URL(request.url).searchParams.has('iCalUID')) {
        return Promise.resolve(Response.json({ items: [], nextPageToken: 'more' }));
      }
      return fake.fetch(request);
    };
    const adapter = createGoogleCalendarAdapter(
      {
        credentials: {
          kind: 'oauth',
          getAccessToken: () => Promise.resolve(FAKE_CALENDAR_ACCESS_TOKEN),
        },
        fetch,
      },
      { sleep: () => Promise.resolve() },
    );
    expect(((await refusal(adapter.importIcs!(address, invite()))) as ProviderError).code).toBe(
      'invalid_request',
    );
    expect(fake.events(address)).toHaveLength(0);
  });

  it('never revives a deleted event from a tombstone that does not name its organizer', async () => {
    const { fake, adapter } = setup();
    const first = await adapter.importIcs!(address, invite());
    fake.deleteEvent(address, first.providerId);
    const error = await refusal(adapter.importIcs!(address, invite({ sequence: 5 })));
    expect((error as ProviderError).code).toBe('invalid_request');
  });

  it('revives a deleted event only for its own organizer with a higher SEQUENCE', async () => {
    const fake = new GoogleCalendarFake({ address });
    // A listing whose tombstone carries organizer and sequence.
    const tombstone = {
      id: 'gone00001',
      status: 'cancelled',
      organizer: { email: 'boss@example.com' },
      sequence: 2,
    };
    const fetch: typeof globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'GET' && new URL(request.url).searchParams.has('iCalUID')) {
        return Promise.resolve(Response.json({ items: [tombstone] }));
      }
      return fake.fetch(request);
    };
    const adapter = createGoogleCalendarAdapter(
      {
        credentials: {
          kind: 'oauth',
          getAccessToken: () => Promise.resolve(FAKE_CALENDAR_ACCESS_TOKEN),
        },
        fetch,
      },
      { sleep: () => Promise.resolve() },
    );
    for (const ics of [
      invite({ sequence: 2 }),
      invite({ sequence: 3, organizer: 'mallory@example.com' }),
    ]) {
      expect(((await refusal(adapter.importIcs!(address, ics))) as ProviderError).code).toBe(
        'invalid_request',
      );
    }
    const revived = await adapter.importIcs!(address, invite({ sequence: 3 }));
    expect(revived.icalUid).toBe('meeting-1@example.com');
  });
});

describe('fake events.import with an existing UID (both behaviours, for the live check)', () => {
  const importOnce = (fake: GoogleCalendarFake, summary: string) =>
    fake.fetch(
      new URL(
        `calendars/${encodeURIComponent(address)}/events/import`,
        'https://www.googleapis.com/calendar/v3/',
      ),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${FAKE_CALENDAR_ACCESS_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...icsToGoogleEvent(invite()), summary }),
      },
    );

  it('updates in place', async () => {
    const fake = new GoogleCalendarFake({ address });
    await importOnce(fake, 'One');
    await importOnce(fake, 'Two');
    expect(fake.events(address).map((e) => e.summary)).toEqual(['Two']);
  });

  it('duplicates', async () => {
    const fake = new GoogleCalendarFake({ address });
    fake.setImportBehaviour('duplicate');
    await importOnce(fake, 'One');
    await importOnce(fake, 'Two');
    expect(fake.events(address)).toHaveLength(2);
  });
});
