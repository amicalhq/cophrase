// SPDX-License-Identifier: AGPL-3.0-only

// The CalDAV adapter against the fake CalDAV server: the shared calendar conformance suite, then
// what is CalDAV's own (discovery, login refusal, quiet polls, servers without an initial
// sync-collection, objects written by other clients).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCalendarConformance } from '@cophrase/mail-providers/calendar/conformance';
import { createCalDavAdapter, CalDavLoginRefused, verifyCalDavLogin } from '../src/caldav/index.ts';
import { CalDavHttp } from '../src/caldav/http.ts';
import { FakeCalDav } from './caldav-fake.ts';

const address = 'me@icloud.test';
const login = { username: 'apple-account@example.test', password: 'abcd-efgh-ijkl-mnop', address };

function adapterFor(fake: FakeCalDav, password = login.password) {
  return createCalDavAdapter({
    url: fake.url,
    address,
    username: login.username,
    getPassword: () => Promise.resolve(password),
    allowHttp: true,
  });
}

const shared = new FakeCalDav(login);

runCalendarConformance(
  'caldav',
  async () => {
    if (!shared.url.startsWith('http://127.0.0.1')) await shared.start();
    return {
      adapter: adapterFor(shared),
      driver: shared.driver(),
      teardown: () => Promise.resolve(),
    };
  },
  {
    address,
    capabilities: {
      conference: null,
      sendUpdatesChoice: false,
      ifMatch: true,
      windowed: false,
      importIcs: true,
    },
  },
);

describe('caldav adapter', () => {
  const fake = new FakeCalDav(login);
  beforeAll(() => fake.start());
  afterAll(async () => {
    await fake.stop();
    await shared.stop();
  });

  it('finds the calendars through the principal and skips reminder lists', async () => {
    fake.reset();
    const adapter = adapterFor(fake);
    const account = await adapter.account();
    expect(account.addresses).toEqual([address]);
    const calendars = await adapter.listCalendars();
    expect(calendars.map((c) => [c.name, c.isPrimary, c.color])).toEqual([
      ['Home', true, '#1badf8'],
    ]);
    // CalDAV has no calendar default alerts; events made in CoPhrase remind 10 minutes before.
    expect(calendars[0]?.defaultReminders).toEqual([{ method: 'popup', minutes: 10 }]);
  });

  it('refuses a wrong password as a calendar login refusal, not a revoked grant', async () => {
    await expect(adapterFor(fake, 'wrong').listCalendars()).rejects.toBeInstanceOf(
      CalDavLoginRefused,
    );
    expect(
      await verifyCalDavLogin({ url: fake.url, ...login, password: 'wrong', allowHttp: true }),
    ).toEqual({
      status: 'auth_failed',
    });
    expect(await verifyCalDavLogin({ url: fake.url, ...login, allowHttp: true })).toEqual({
      status: 'ok',
      calendars: 1,
    });
    // With `publicOnly`: a loopback host is refused, even when a fetch is injected.
    expect(
      await verifyCalDavLogin({
        url: fake.url,
        ...login,
        allowHttp: true,
        publicOnly: true,
        fetch: globalThis.fetch,
      }),
    ).toEqual({ status: 'not_found' });
  });

  it('imports an invitation without overwriting another event, and updates only its own', async () => {
    fake.reset();
    const adapter = adapterFor(fake);
    const [calendar] = await adapter.listCalendars();
    const home = fake.calendarUrl('home');
    const invite = (organizer: string, summary: string, uid = 'meet/1') =>
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//test//EN',
        'METHOD:REQUEST',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        'DTSTAMP:20260601T000000Z',
        'DTSTART:20260701T090000Z',
        'DTEND:20260701T100000Z',
        `SUMMARY:${summary}`,
        `ORGANIZER:mailto:${organizer}`,
        'X-COPHRASE-CLIENT-ID:cev_01jc8x9w4qf3t7r2m5k6n8p0vz',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n');
    // Another event already holds the name the UID sanitizes to.
    fake.putRaw(home, 'meet_1.ics', invite('boss@example.test', 'Board', 'meet_1'));

    const first = await adapter.importIcs!(
      calendar!.providerId,
      invite('ada@example.test', 'Lunch'),
    );
    expect(fake.rawOf(home, 'meet_1.ics')).toContain('SUMMARY:Board');
    expect(first.summary).toBe('Lunch');
    const name = first.providerId;
    expect(name).not.toBe('meet_1.ics');
    expect(fake.rawOf(home, name)).not.toContain('X-COPHRASE-CLIENT-ID');

    // The same organizer's update replaces it; another sender's copy of that UID does not.
    await adapter.importIcs!(calendar!.providerId, invite('ada@example.test', 'Lunch moved'));
    expect(fake.rawOf(home, name)).toContain('SUMMARY:Lunch moved');
    await expect(
      adapter.importIcs!(calendar!.providerId, invite('mallory@example.test', 'Hijack')),
    ).rejects.toThrow('could not be added');
    expect(fake.rawOf(home, name)).toContain('SUMMARY:Lunch moved');
  });

  it('refuses a response body past the cap, even without a content length', async () => {
    // A fresh endless body per request (discovery may try more than one URL).
    const huge = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      });
    const http = new CalDavHttp({
      username: login.username,
      getPassword: () => Promise.resolve(login.password),
      fetch: () => Promise.resolve(new Response(huge(), { status: 207 })),
    });
    await expect(http.request('PROPFIND', 'https://caldav.example.test/')).rejects.toThrow(
      'CalDAV response too large',
    );
  });

  it('polls with one request and the same cursor when nothing changed', async () => {
    fake.reset();
    const adapter = adapterFor(fake);
    const [calendar] = await adapter.listCalendars();
    const first = await adapter.sync(calendar!, null);
    fake.requests.length = 0;
    const quiet = await adapter.sync(calendar!, first.cursor);
    expect(quiet).toEqual({ upserts: [], deletes: [], cursor: first.cursor, more: false });
    expect(fake.requests).toEqual(['REPORT']);
  });

  it('pages a large calendar and lists by PROPFIND where the initial sync is refused', async () => {
    fake.reset();
    fake.refuseInitialSync = true;
    const driver = fake.driver();
    const home = await driver.primaryCalendarId();
    for (let i = 0; i < 120; i += 1) {
      await driver.addEvent(home, {
        summary: `Event ${i}`,
        start: {
          instant: new Date(Date.UTC(2026, 11, 1, 9) + i * 3600_000).toISOString(),
          zone: 'UTC',
        },
        end: {
          instant: new Date(Date.UTC(2026, 11, 1, 10) + i * 3600_000).toISOString(),
          zone: 'UTC',
        },
      });
    }
    const adapter = adapterFor(fake);
    const [calendar] = await adapter.listCalendars();
    let cursor: string | null = null;
    const seen = new Set<string>();
    let pages = 0;
    for (;;) {
      const page = await adapter.sync(calendar!, cursor);
      pages += 1;
      for (const event of page.upserts) seen.add(event.providerId);
      cursor = page.cursor;
      if (!page.more) break;
    }
    expect(seen.size).toBe(120);
    expect(pages).toBe(3);
    fake.refuseInitialSync = false;
    const quiet = await adapter.sync(calendar!, cursor);
    expect(quiet.upserts).toEqual([]);
  });

  it('reads zoned series, all-day events, alarms and invitations written by another client', async () => {
    fake.reset();
    const home = fake.calendarUrl('home');
    fake.putRaw(
      home,
      'ABC-123.ics',
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Apple Inc.//macOS 15//EN',
        'BEGIN:VTIMEZONE',
        'TZID:Europe/Berlin',
        'BEGIN:STANDARD',
        'DTSTART:19701025T030000',
        'TZOFFSETFROM:+0200',
        'TZOFFSETTO:+0100',
        'END:STANDARD',
        'END:VTIMEZONE',
        'BEGIN:VEVENT',
        'UID:ABC-123',
        'DTSTAMP:20261101T100000Z',
        'DTSTART;TZID=Europe/Berlin:20261207T090000',
        'DTEND;TZID=Europe/Berlin:20261207T093000',
        'RRULE:FREQ=WEEKLY;COUNT=3',
        'EXDATE;TZID=Europe/Berlin:20261214T090000',
        'SUMMARY:Planning\\, weekly',
        'ORGANIZER;CN=Ann:mailto:ann@example.test',
        'ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@icloud.test',
        'ATTENDEE;PARTSTAT=ACCEPTED;ROLE=OPT-PARTICIPANT:mailto:bob@example.test',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT15M',
        'END:VALARM',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    );
    fake.putRaw(
      home,
      'day.ics',
      'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:day\r\nDTSTAMP:20261101T100000Z\r\nDTSTART;VALUE=DATE:20261224\r\nSUMMARY:Holiday\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    );
    const adapter = adapterFor(fake);
    const [calendar] = await adapter.listCalendars();
    const page = await adapter.sync(calendar!, null);
    const series = page.upserts.find((e) => e.providerId === 'ABC-123.ics')!;
    expect(series).toMatchObject({
      kind: 'master',
      summary: 'Planning, weekly',
      start: { instant: '2026-12-07T08:00:00.000Z', zone: 'Europe/Berlin' },
      selfResponse: 'needsAction',
      organizer: { email: 'ann@example.test', name: 'Ann', self: false },
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 }] },
      recurrence: {
        kind: 'rfc5545',
        lines: ['RRULE:FREQ=WEEKLY;COUNT=3', 'EXDATE;TZID=Europe/Berlin:20261214T090000'],
      },
    });
    expect(series.attendees.find((a) => a.email === 'bob@example.test')).toMatchObject({
      optional: true,
      response: 'accepted',
    });
    const day = page.upserts.find((e) => e.providerId === 'day.ics')!;
    expect([day.start, day.end]).toEqual([{ date: '2026-12-24' }, { date: '2026-12-25' }]);

    // Answering keeps the other client's properties (the VTIMEZONE, the alarm).
    await adapter.respond(
      { calendarProviderId: calendar!.providerId, providerId: 'ABC-123.ics' },
      'accepted',
      { sendResponse: true },
    );
    const raw = fake.rawOf(home, 'ABC-123.ics')!;
    expect(raw).toContain('PARTSTAT=ACCEPTED');
    expect(raw).toContain('TZOFFSETTO:+0100');
    expect(raw).toContain('TRIGGER:-PT15M');
    expect(raw).not.toContain('RSVP=TRUE:mailto:me@icloud.test');
  });

  it('writes zoned times with their VTIMEZONE', async () => {
    fake.reset();
    const adapter = adapterFor(fake);
    const [calendar] = await adapter.listCalendars();
    const created = await adapter.insert(
      calendar!.providerId,
      {
        summary: 'Dentist',
        start: { instant: '2026-07-01T07:00:00.000Z', zone: 'Europe/Berlin' },
        end: { instant: '2026-07-01T08:00:00.000Z', zone: 'Europe/Berlin' },
        recurrence: { lines: ['RRULE:FREQ=MONTHLY;COUNT=2'], graph: null },
      },
      { clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vz', sendUpdates: 'none' },
    );
    const raw = fake.rawOf(fake.calendarUrl('home'), created.event.providerId)!;
    expect(raw).toContain('DTSTART;TZID=Europe/Berlin:20260701T090000');
    expect(raw).toMatch(/BEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin/);
    expect(raw).toContain('X-COPHRASE-CLIENT-ID:cev_01jc8x9w4qf3t7r2m5k6n8p0vz');
    expect(created.event.start).toEqual({
      instant: '2026-07-01T07:00:00.000Z',
      zone: 'Europe/Berlin',
    });
  });

  it("writes the calendar's default reminder as an alarm, so the event still reminds once read back", async () => {
    fake.reset();
    const adapter = adapterFor(fake);
    const [calendar] = await adapter.listCalendars();
    const created = await adapter.insert(
      calendar!.providerId,
      {
        summary: 'Standup',
        start: { instant: '2026-07-01T07:00:00.000Z', zone: 'UTC' },
        end: { instant: '2026-07-01T07:15:00.000Z', zone: 'UTC' },
        reminders: { useDefault: true, overrides: [] },
      },
      { clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0w0', sendUpdates: 'none' },
    );
    const raw = fake.rawOf(fake.calendarUrl('home'), created.event.providerId)!;
    expect(raw).toMatch(/BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M/);
    // CalDAV events carry only their own alarms: the default comes back as one.
    expect(created.event.reminders).toEqual({
      useDefault: false,
      overrides: [{ method: 'popup', minutes: 10 }],
    });
  });
});
