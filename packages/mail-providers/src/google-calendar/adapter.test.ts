// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import type { ProviderRefusal } from '../adapter.ts';
import type { CalendarAdapter, ProviderCalendar, ProviderEvent } from '../calendar/adapter.ts';
import { createGoogleCalendarAdapter, type GoogleCalendarAdapterOptions } from './adapter.ts';
import { FAKE_CALENDAR_ACCESS_TOKEN, GoogleCalendarFake } from './fake.ts';
import type { GoogleCalendarFakeOptions } from './fake.ts';
import { isCalendarScopeError } from './http.ts';
import { googleEventIdForClientId } from './mapping.ts';
import type { GoogleEvent } from './types.ts';

const address = 'user@cophrase.test';
const BASE = Date.UTC(2026, 11, 7, 10, 0, 0);
const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function timed(ms: number, zone = 'UTC') {
  return { dateTime: iso(ms), timeZone: zone };
}

function setup(
  options: GoogleCalendarAdapterOptions = {},
  fakeOptions: GoogleCalendarFakeOptions = {},
  wrapFetch?: (fake: GoogleCalendarFake) => typeof globalThis.fetch,
) {
  const fake = new GoogleCalendarFake({ address, ...fakeOptions });
  const sleeps: number[] = [];
  let tokens = 0;
  const adapter = createGoogleCalendarAdapter(
    {
      credentials: {
        kind: 'oauth',
        getAccessToken: () => {
          tokens += 1;
          return Promise.resolve(FAKE_CALENDAR_ACCESS_TOKEN);
        },
      },
      fetch: wrapFetch ? wrapFetch(fake) : fake.fetch,
    },
    {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
      ...options,
    },
  );
  return { fake, adapter, sleeps, tokens: () => tokens };
}

async function calendarOf(adapter: CalendarAdapter, id: string): Promise<ProviderCalendar> {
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

function meeting(summary: string, extra: Partial<GoogleEvent> = {}): Partial<GoogleEvent> {
  return { summary, start: timed(BASE), end: timed(BASE + HOUR), ...extra };
}

describe('client-chosen event ids', () => {
  it('is the TypeID UUID in lowercase base32hex, 26 characters', () => {
    expect(googleEventIdForClientId('cev_00000000000000000000000000')).toBe('0'.repeat(26));
    // 128 one bits: 25 full digits, then three bits padded with two zeros (0b11100).
    expect(googleEventIdForClientId('cev_7zzzzzzzzzzzzzzzzzzzzzzzzz')).toBe(`${'v'.repeat(25)}s`);
    const id = googleEventIdForClientId('cev_01jc8x9w4qf3t7r2m5k6n8p0vd');
    expect(id).toMatch(/^[a-v0-9]{26}$/);
    // The lowest five bits of the UUID end up split across the last two digits, so distinct ids
    // never collide.
    expect(googleEventIdForClientId('cev_01jc8x9w4qf3t7r2m5k6n8p0ve')).not.toBe(id);
  });

  it('refuses what is not a TypeID', () => {
    expect(googleEventIdForClientId('cev_8zzzzzzzzzzzzzzzzzzzzzzzzz')).toBeNull();
    expect(googleEventIdForClientId('cev_short')).toBeNull();
    expect(googleEventIdForClientId('cev_01jc8x9w4qf3t7r2m5k6n8p0vu')).toBeNull(); // `u` is not Crockford
    expect(googleEventIdForClientId('ceo_01jc8x9w4qf3t7r2m5k6n8p0vd')).toBeNull(); // not an event id
  });

  it('inserts under the derived id when no providerEventId is given, and a retry links it', async () => {
    const { fake, adapter } = setup();
    const clientId = 'cev_01jc8x9w4qf3t7r2m5k6n8p0vd';
    const input = {
      summary: 'Derived',
      start: { instant: iso(BASE), zone: 'UTC' },
      end: { instant: iso(BASE + HOUR), zone: 'UTC' },
    };
    const first = await adapter.insert(address, input, { clientId, sendUpdates: 'none' });
    expect(first).toMatchObject({ created: true });
    expect(first.event.providerId).toBe(googleEventIdForClientId(clientId));
    expect(first.event.clientId).toBe(clientId);
    const again = await adapter.insert(address, input, { clientId, sendUpdates: 'none' });
    expect(again.created).toBe(false);
    expect(again.event.providerId).toBe(first.event.providerId);
    expect(fake.events(address)).toHaveLength(1);
    const error = await failure(
      adapter.insert(address, input, { clientId: 'not-an-id', sendUpdates: 'none' }),
    );
    expect(error.code).toBe('invalid_request');
  });
});

describe('409 read-back', () => {
  const input = {
    summary: 'Taken',
    start: { instant: iso(BASE), zone: 'UTC' },
    end: { instant: iso(BASE + HOUR), zone: 'UTC' },
  };

  it('refuses an id held by an event without our client id', async () => {
    const { fake, adapter } = setup();
    fake.addEvent(address, { ...meeting('Someone else'), id: 'takenid0001' });
    const error = await failure(
      adapter.insert(address, input, {
        clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vd',
        providerEventId: 'takenid0001',
        sendUpdates: 'none',
      }),
    );
    expect(error.code).toBe('invalid_request');
    expect(error.message).toContain('not ours');
  });

  it('refuses an id whose event (ours) was deleted', async () => {
    const { fake, adapter } = setup();
    const options = {
      clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vd',
      providerEventId: 'deletedid01',
      sendUpdates: 'none' as const,
    };
    await adapter.insert(address, input, options);
    fake.deleteEvent(address, 'deletedid01');
    const error = await failure(adapter.insert(address, input, options));
    expect(error.code).toBe('invalid_request');
    expect(error.message).toContain('deleted');
  });
});

describe('Google Calendar sync', () => {
  it('repeats the round parameters on every page and sync-token request', async () => {
    const { fake, adapter } = setup({ pageSize: 2 });
    for (let i = 0; i < 5; i += 1)
      fake.addEvent(
        address,
        meeting(`E${i}`, { start: timed(BASE + i * HOUR), end: timed(BASE + (i + 1) * HOUR) }),
      );
    const calendar = await calendarOf(adapter, address);
    const cursors: string[] = [];
    let cursor: string | null = null;
    let seen = 0;
    for (;;) {
      const page = await adapter.sync(calendar, cursor);
      seen += page.upserts.length;
      cursors.push(page.cursor);
      cursor = page.cursor;
      if (!page.more) break;
    }
    expect(seen).toBe(5);
    expect(cursors.slice(0, -1).every((c) => c.startsWith('page:'))).toBe(true);
    expect(cursors.at(-1)).toMatch(/^sync:/);
    await adapter.sync(calendar, cursor);
    const lists = fake.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/events'));
    expect(lists.length).toBe(4);
    for (const request of lists) {
      expect(request.query.get('singleEvents')).toBe('false');
      expect(request.query.get('showDeleted')).toBe('true');
      expect(request.query.get('maxResults')).toBe('2');
      expect(request.query.has('timeMin')).toBe(false);
    }
  });

  it('syncs a freeBusyReader calendar as busy blocks without details', async () => {
    const { fake, adapter } = setup();
    const other = fake.addCalendar({ name: 'Colleague', accessRole: 'freeBusyReader' });
    fake.addEvent(other, meeting('Secret project', { location: 'HQ', description: 'private' }));
    const calendar = await calendarOf(adapter, other);
    expect(calendar.accessRole).toBe('freeBusyReader');
    const full = await adapter.sync(calendar, null);
    expect(full.upserts).toHaveLength(1);
    expect(full.upserts[0]).toMatchObject({
      summary: '',
      location: null,
      description: null,
      start: { instant: iso(BASE), zone: 'UTC' },
      transparency: 'opaque',
    });
    expect(full.more).toBe(false);
  });

  it('keeps the sync token on the pages of an incremental round', async () => {
    const { fake, adapter } = setup({ pageSize: 1 });
    fake.addEvent(address, meeting('A'));
    const calendar = await calendarOf(adapter, address);
    let round = await adapter.sync(calendar, null);
    while (round.more) round = await adapter.sync(calendar, round.cursor);
    const syncToken = round.cursor.slice(5);
    fake.addEvent(address, meeting('B'));
    fake.addEvent(address, meeting('C'));
    const first = await adapter.sync(calendar, round.cursor);
    expect(first.more).toBe(true);
    expect(first.cursor).toMatch(new RegExp(`^page:[^|]+\\|${syncToken}$`));
    const second = await adapter.sync(calendar, first.cursor);
    expect(second.more).toBe(false);
    expect([...first.upserts, ...second.upserts].map((e) => e.summary).sort()).toEqual(['B', 'C']);
    const last = fake.requests.filter((r) => r.path.endsWith('/events')).at(-1)!;
    expect(last.query.get('syncToken')).toBe(syncToken);
    expect(last.query.get('pageToken')).toBeTruthy();
  });

  it('reports a page token from an expired round as cursor_expired', async () => {
    const { fake, adapter } = setup({ pageSize: 1 });
    fake.addEvent(address, meeting('A'));
    fake.addEvent(address, meeting('B'));
    const calendar = await calendarOf(adapter, address);
    const first = await adapter.sync(calendar, null);
    expect(first.more).toBe(true);
    fake.expireSyncTokens();
    const error = await failure(adapter.sync(calendar, first.cursor));
    expect(error.code).toBe('cursor_expired');
    expect(error.refusal?.reason).toBe('fullSyncRequired');
    expect((await failure(adapter.sync(calendar, 'bogus'))).code).toBe('cursor_expired');
  });

  it('maps cancelled occurrences as rows and deleted series as deletes', async () => {
    const { fake, adapter } = setup();
    const master = fake.addEvent(
      address,
      meeting('Series', { recurrence: ['RRULE:FREQ=WEEKLY;COUNT=3'] }),
    );
    const calendar = await calendarOf(adapter, address);
    const full = await adapter.sync(calendar, null);
    expect(full.upserts.map((e) => e.kind)).toEqual(['master']);
    expect(full.upserts[0]!.recurrence).toEqual({
      kind: 'rfc5545',
      lines: ['RRULE:FREQ=WEEKLY;COUNT=3'],
    });
    fake.cancelOccurrence(address, master, BASE + WEEK);
    const delta = await adapter.sync(calendar, full.cursor);
    expect(delta.upserts).toHaveLength(1);
    expect(delta.upserts[0]).toMatchObject({
      kind: 'cancelled',
      status: 'cancelled',
      seriesProviderId: master,
      originalStart: { instant: iso(BASE + WEEK), zone: 'UTC' },
    });
    const cancelled = await adapter.getEvent({
      calendarProviderId: address,
      providerId: delta.upserts[0]!.providerId,
    });
    expect(cancelled?.kind).toBe('cancelled');

    fake.deleteEvent(address, master);
    const gone = await adapter.sync(calendar, delta.cursor);
    expect(gone.deletes).toEqual([{ providerId: master, reason: 'deleted' }]);
    expect(await adapter.getSeries({ calendarProviderId: address, providerId: master })).toBeNull();
  });

  it('maps event fields', async () => {
    const { fake, adapter } = setup();
    const id = fake.addEvent(address, {
      summary: 'Planning',
      description: '<p>Agenda <a href="https://example.com">doc</a></p>',
      location: 'Room 1',
      start: { dateTime: '2026-12-07T11:00:00+01:00', timeZone: 'Europe/Berlin' },
      end: { dateTime: '2026-12-07T12:00:00+01:00', timeZone: 'Europe/Berlin' },
      organizer: { email: 'boss@example.com', displayName: 'Boss' },
      attendees: [
        { email: address, responseStatus: 'tentative', comment: 'maybe' },
        { email: 'room@resource.calendar.google.com', resource: true, responseStatus: 'accepted' },
        { email: 'boss@example.com', responseStatus: 'accepted' },
        { email: 'opt@example.com', optional: true, responseStatus: 'weird' },
      ],
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'popup', minutes: 5 },
          { method: 'sms', minutes: 1 },
        ],
      },
      visibility: 'private',
      transparency: 'transparent',
      guestsCanModify: true,
      conferenceData: {
        conferenceSolution: { key: { type: 'addOn' } },
        entryPoints: [{ entryPointType: 'video', uri: 'https://zoom.example/j/1' }],
      },
    });
    const event = (await adapter.getEvent({ calendarProviderId: address, providerId: id }))!;
    expect(event).toMatchObject<Partial<ProviderEvent>>({
      kind: 'single',
      eventType: 'default',
      summary: 'Planning',
      location: 'Room 1',
      description: { content: '<p>Agenda <a href="https://example.com">doc</a></p>', type: 'html' },
      start: { instant: '2026-12-07T10:00:00.000Z', zone: 'Europe/Berlin' },
      organizer: { email: 'boss@example.com', name: 'Boss', self: false },
      selfResponse: 'tentative',
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] },
      visibility: 'private',
      transparency: 'transparent',
      guestsCanModify: true,
      conference: { provider: 'other', joinUrl: 'https://zoom.example/j/1', pending: false },
      icalUid: `${id}@google.com`,
    });
    expect(event.etag).toMatch(/^".+"$/);
    expect(
      event.attendees.map((a) => [
        a.email,
        a.response,
        a.self,
        a.organizer,
        a.resource,
        a.optional,
      ]),
    ).toEqual([
      [address, 'tentative', true, false, false, false],
      ['room@resource.calendar.google.com', 'accepted', false, false, true, false],
      ['boss@example.com', 'accepted', false, true, false, false],
      ['opt@example.com', 'needsAction', false, false, false, true],
    ]);
    expect(event.attendees[0]!.comment).toBe('maybe');
  });

  it('reads instances in a range (read-through) and resolves an all-day occurrence', async () => {
    const { fake, adapter } = setup();
    const master = fake.addEvent(address, {
      summary: 'Holiday',
      start: { date: '2026-12-07' },
      end: { date: '2026-12-08' },
      recurrence: ['RRULE:FREQ=DAILY;COUNT=5', 'EXDATE;VALUE=DATE:20261209'],
    });
    const calendar = await calendarOf(adapter, address);
    const instances = await adapter.instancesInRange(
      calendar,
      new Date(BASE - WEEK),
      new Date(BASE + WEEK),
    );
    expect(instances.map((e) => [e.kind, e.start])).toEqual([
      ['occurrence', { date: '2026-12-07' }],
      ['occurrence', { date: '2026-12-08' }],
      ['occurrence', { date: '2026-12-10' }],
      ['occurrence', { date: '2026-12-11' }],
    ]);
    const ref = { calendarProviderId: address, providerId: master };
    const resolved = await adapter.resolveInstance(ref, { date: '2026-12-10' });
    expect(resolved).toMatchObject({
      seriesProviderId: master,
      originalStart: { date: '2026-12-10' },
    });
    expect(await adapter.resolveInstance(ref, { date: '2026-12-09' })).toBeNull();
    expect(
      await adapter.resolveInstance(
        { calendarProviderId: address, providerId: 'missing00' },
        { date: '2026-12-10' },
      ),
    ).toBeNull();
  });
});

describe('Google Calendar writes', () => {
  it('refuses patches by eventType and allows the cosmetic fields', async () => {
    const { fake, adapter } = setup();
    const focus = fake.addEvent(address, meeting('Focus', { eventType: 'focusTime' }));
    const birthday = fake.addEvent(address, {
      summary: 'Birthday',
      start: { date: '2026-12-07' },
      end: { date: '2026-12-08' },
      eventType: 'birthday',
    });
    const ref = (providerId: string) => ({ calendarProviderId: address, providerId });
    const ok = await adapter.patch(ref(focus), { summary: 'Deep work' }, { sendUpdates: 'none' });
    expect(ok.status).toBe('ok');
    const refused = await failure(
      adapter.patch(ref(focus), { location: 'Cafe' }, { sendUpdates: 'none' }),
    );
    expect(refused.code).toBe('invalid_request');
    expect(refused.refusal).toMatchObject({ status: 400, reason: 'eventTypeRestriction' });
    expect(
      (await failure(adapter.patch(ref(birthday), { summary: 'x' }, { sendUpdates: 'none' }))).code,
    ).toBe('invalid_request');
    const reminders = await adapter.patch(
      ref(birthday),
      { reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }] } },
      { sendUpdates: 'none' },
    );
    expect(reminders.status).toBe('ok');
    expect((await adapter.getEvent(ref(birthday)))?.eventType).toBe('birthday');
  });

  it('refuses a non-organizer edit unless guests may modify, and writes on a reader calendar', async () => {
    const { fake, adapter } = setup();
    const invited = fake.addEvent(
      address,
      meeting('Theirs', {
        organizer: { email: 'boss@example.com' },
        attendees: [{ email: address }, { email: 'boss@example.com', responseStatus: 'accepted' }],
      }),
    );
    const ref = { calendarProviderId: address, providerId: invited };
    const refused = await failure(
      adapter.patch(ref, { summary: 'Mine now' }, { sendUpdates: 'none' }),
    );
    expect(refused.code).toBe('invalid_request');
    expect(refused.refusal?.reason).toBe('forbiddenForNonOrganizer');
    fake.setEventProperties(address, invited, { guestsCanModify: true });
    expect((await adapter.patch(ref, { summary: 'Shared' }, { sendUpdates: 'none' })).status).toBe(
      'ok',
    );

    const team = fake.addCalendar({ name: 'Team', accessRole: 'reader' });
    const theirs = fake.addEvent(team, meeting('Read only'));
    const readOnly = await failure(
      adapter.patch(
        { calendarProviderId: team, providerId: theirs },
        { summary: 'x' },
        { sendUpdates: 'none' },
      ),
    );
    expect(readOnly.refusal?.reason).toBe('requiredAccessLevel');
    expect(readOnly.code).toBe('invalid_request');
  });

  it('switches an event between timed and all-day', async () => {
    const { fake, adapter } = setup();
    const id = fake.addEvent(address, meeting('Flexible'));
    const ref = { calendarProviderId: address, providerId: id };
    const allDay = await adapter.patch(
      ref,
      { start: { date: '2026-12-07' }, end: { date: '2026-12-08' } },
      { sendUpdates: 'none' },
    );
    expect(allDay.status === 'ok' && allDay.event.start).toEqual({ date: '2026-12-07' });
    const back = await adapter.patch(
      ref,
      {
        start: { instant: iso(BASE), zone: 'Asia/Kolkata' },
        end: { instant: iso(BASE + HOUR), zone: 'Asia/Kolkata' },
      },
      { sendUpdates: 'all' },
    );
    expect(back.status === 'ok' && back.event.start).toEqual({
      instant: iso(BASE),
      zone: 'Asia/Kolkata',
    });
    expect(fake.sentUpdates.map((s) => s.value)).toEqual(['none', 'all']);
  });

  it('answers gone for patches and deletes of deleted events and unknown ids', async () => {
    const { fake, adapter } = setup();
    const id = fake.addEvent(address, meeting('Short-lived'));
    fake.deleteEvent(address, id);
    const ref = { calendarProviderId: address, providerId: id };
    expect(await adapter.patch(ref, { summary: 'x' }, { sendUpdates: 'none' })).toEqual({
      status: 'gone',
    });
    expect(await adapter.delete(ref, { sendUpdates: 'none' })).toEqual({ status: 'gone' });
    const unknown = { calendarProviderId: address, providerId: 'nothere00' };
    expect(await adapter.patch(unknown, { summary: 'x' }, { sendUpdates: 'none' })).toEqual({
      status: 'gone',
    });
    expect(await adapter.delete(unknown, { sendUpdates: 'all' })).toEqual({ status: 'gone' });
  });

  it('RSVPs with the self-only form, leaving a concurrent organizer change in place', async () => {
    let inject: (() => void) | null = null;
    const { fake, adapter } = setup({}, {}, (fake) => async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'PATCH') {
        inject?.();
        inject = null;
      }
      return fake.fetch(request);
    });
    const id = fake.addEvent(
      address,
      meeting('Kickoff', {
        organizer: { email: 'boss@example.com' },
        attendees: [
          { email: 'boss@example.com', responseStatus: 'accepted' },
          { email: address, responseStatus: 'needsAction' },
          { email: 'other@example.com', responseStatus: 'declined', comment: 'busy' },
        ],
      }),
    );
    // The organizer changes the event and another guest's answer between our read and our patch.
    inject = () =>
      fake.updateEvent(address, id, {
        location: 'New room',
        attendees: [
          { email: 'boss@example.com', responseStatus: 'accepted' },
          { email: address, responseStatus: 'needsAction' },
          { email: 'other@example.com', responseStatus: 'accepted' },
        ],
      });
    const ref = { calendarProviderId: address, providerId: id };
    const sequence = fake.event(address, id)!.sequence;
    const answered = await adapter.respond(ref, 'accepted', {
      comment: 'See you',
      sendResponse: true,
    });
    expect(answered.selfResponse).toBe('accepted');
    expect(answered.location).toBe('New room');
    const truth = fake.event(address, id)!;
    expect(truth.attendees?.map((a) => [a.email, a.responseStatus, a.comment ?? null])).toEqual([
      ['boss@example.com', 'accepted', null],
      [address, 'accepted', 'See you'],
      ['other@example.com', 'accepted', null],
    ]);
    // Only the organizer's change raised the sequence, not the response.
    expect(truth.sequence).toBe((sequence ?? 0) + 1);
    const sent = fake.requests.filter((r) => r.method === 'PATCH');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.ifMatch).toBeNull();
    expect(sent[0]!.body).toEqual({
      attendeesOmitted: true,
      attendees: [{ email: address, responseStatus: 'accepted', comment: 'See you' }],
    });
    expect(fake.sentUpdates.at(-1)).toEqual({
      endpoint: 'patch',
      eventId: id,
      value: 'all',
      rsvp: true,
    });

    await adapter.respond(ref, 'declined', { sendResponse: false });
    expect(fake.sentUpdates.at(-1)?.value).toBe('none');
    // Without a new comment the previous one stays.
    expect(fake.event(address, id)!.attendees?.[1]).toMatchObject({
      responseStatus: 'declined',
      comment: 'See you',
    });
  });

  it('skips the patch when already answered (a retry after a lost response), and refuses when not invited', async () => {
    const { fake, adapter } = setup();
    const id = fake.addEvent(
      address,
      meeting('Busy', {
        organizer: { email: 'boss@example.com' },
        attendees: [{ email: address }, { email: 'boss@example.com', responseStatus: 'accepted' }],
      }),
    );
    const ref = { calendarProviderId: address, providerId: id };
    fake.loseNextResponse();
    await failure(adapter.respond(ref, 'accepted', { comment: 'Yes', sendResponse: true }));
    const retried = await adapter.respond(ref, 'accepted', { comment: 'Yes', sendResponse: true });
    expect(retried.selfResponse).toBe('accepted');
    expect(fake.sentUpdates.filter((s) => s.rsvp)).toHaveLength(1);
    // Same answer without a comment: still nothing sent.
    await adapter.respond(ref, 'accepted', { sendResponse: true });
    expect(fake.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
    // A different comment is a change.
    await adapter.respond(ref, 'accepted', { comment: 'Yes, late', sendResponse: true });
    expect(fake.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2);
    const mine = fake.addEvent(address, meeting('No guests'));
    const refused = await failure(
      adapter.respond({ calendarProviderId: address, providerId: mine }, 'accepted', {
        sendResponse: true,
      }),
    );
    expect(refused.code).toBe('invalid_request');
  });

  it('creates Meet with the request id and re-reads while pending', async () => {
    const { fake, adapter, sleeps } = setup({}, { conferenceReadsToSuccess: 2 });
    const created = await adapter.insert(
      address,
      {
        summary: 'Call',
        start: { instant: iso(BASE), zone: 'UTC' },
        end: { instant: iso(BASE + HOUR), zone: 'UTC' },
      },
      {
        clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vf',
        sendUpdates: 'all',
        conference: 'meet',
        conferenceRequestId: 'ceo_01jc8x9w4qf3t7r2m5k6n8p0vg',
      },
    );
    expect(created.event.conference).toMatchObject({ provider: 'meet', pending: false });
    expect(created.event.conference?.joinUrl).toMatch(/^https:\/\/meet\.google\.com\//);
    expect(sleeps).toEqual([2000, 2000]);
    const insert = fake.requests.find((r) => r.method === 'POST')!;
    expect(insert.query.get('conferenceDataVersion')).toBe('1');
    expect(insert.query.get('sendUpdates')).toBe('all');
    expect((insert.body as GoogleEvent).conferenceData?.createRequest).toEqual({
      requestId: 'ceo_01jc8x9w4qf3t7r2m5k6n8p0vg',
      conferenceSolutionKey: { type: 'hangoutsMeet' },
    });
  });

  it('stops re-reading a pending conference after the wait and refuses Meet where not allowed', async () => {
    const { fake, adapter, sleeps } = setup({ conferenceWaitMs: 6000 });
    const input = {
      summary: 'Call',
      start: { instant: iso(BASE), zone: 'UTC' },
      end: { instant: iso(BASE + HOUR), zone: 'UTC' },
    };
    const pending = await adapter.insert(address, input, {
      clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vf',
      sendUpdates: 'none',
      conference: 'meet',
    });
    expect(pending.event.conference?.pending).toBe(true);
    expect(sleeps).toEqual([2000, 2000, 2000]);

    const plain = fake.addCalendar({ name: 'No Meet', conferenceSolutionTypes: [] });
    const calendar = await calendarOf(adapter, plain);
    expect(calendar.conferenceTypes).toEqual([]);
    expect(adapter.capabilities(calendar).conference).toBeNull();
    const error = await failure(
      adapter.insert(plain, input, {
        clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vh',
        sendUpdates: 'none',
        conference: 'meet',
      }),
    );
    expect(error.code).toBe('invalid_request');
    expect(
      (
        await failure(
          adapter.insert(address, input, {
            clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vj',
            sendUpdates: 'none',
            conference: 'teams',
          }),
        )
      ).code,
    ).toBe('invalid_request');
  });
});

describe('Google Calendar errors and throttling', () => {
  it.each(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded'])(
    'treats 403 %s as throttling',
    async (reason) => {
      const seen: Array<[number | null, ProviderRefusal]> = [];
      const { fake, adapter } = setup({ onRateLimited: (ms, refusal) => seen.push([ms, refusal]) });
      fake.injectFault({ status: 403, reason, retryAfterSeconds: 3 });
      const error = await failure(adapter.listCalendars());
      expect(error.code).toBe('rate_limited');
      expect(error.retryAfterMs).toBe(3000);
      expect(error.refusal).toMatchObject({ status: 403, reason, throttle: 'rate' });
      expect(seen).toHaveLength(1);
    },
  );

  it('treats other 403 reasons as permanent and scope refusals as revoked', async () => {
    const { fake, adapter } = setup();
    fake.injectFault({ status: 403, reason: 'forbidden' });
    expect((await failure(adapter.listCalendars())).code).toBe('invalid_request');
    fake.injectFault({ status: 403, reason: 'insufficientPermissions' });
    const scope = await failure(adapter.listCalendars());
    expect(scope.code).toBe('auth_revoked');
    // Calendar only: the caller turns the calendar service off, mail keeps running.
    expect(isCalendarScopeError(scope)).toBe(true);
    expect((scope as { scope?: string }).scope).toBe('calendar');
    fake.injectFault({ status: 401, reason: 'authError', times: 2 });
    expect(isCalendarScopeError(await failure(adapter.listCalendars()))).toBe(false);
  });

  it('retries throttles inside the call when allowed, and 5xx on reads only', async () => {
    const { fake, adapter, sleeps } = setup({ retry: { rateLimitAttempts: 3 } });
    fake.throttleNext(2, 1000);
    expect((await adapter.listCalendars()).length).toBe(1);
    expect(sleeps).toEqual([1000, 1000]);
    fake.injectFault({ status: 503, reason: 'backendError' });
    expect((await adapter.listCalendars()).length).toBe(1);
    fake.injectFault({ status: 503, reason: 'backendError', match: 'POST' });
    const write = await failure(
      adapter.insert(
        address,
        {
          summary: 'x',
          start: { instant: iso(BASE), zone: 'UTC' },
          end: { instant: iso(BASE + HOUR), zone: 'UTC' },
        },
        { clientId: 'cev_01jc8x9w4qf3t7r2m5k6n8p0vk', sendUpdates: 'none' },
      ),
    );
    expect(write.code).toBe('provider');
  });

  it('models the per-minute quota with 403 rateLimitExceeded', async () => {
    const { adapter } = setup({}, { quota: { perMinute: 2 } });
    await adapter.listCalendars();
    await adapter.listCalendars();
    const error = await failure(adapter.listCalendars());
    expect(error.code).toBe('rate_limited');
    expect(error.refusal?.reason).toBe('rateLimitExceeded');
  });

  it('refreshes the token once on 401', async () => {
    const { fake, adapter, tokens } = setup();
    fake.injectFault({ status: 401, reason: 'authError' });
    expect((await adapter.listCalendars()).length).toBe(1);
    expect(tokens()).toBe(2);
    fake.setAccessToken('another');
    expect((await failure(adapter.listCalendars())).code).toBe('auth_expired');
  });

  it('treats a 200 without a JSON body as a provider fault', async () => {
    const respond = (body: string) => () =>
      Promise.resolve(
        new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }),
      );
    for (const body of ['', '{not json']) {
      const adapter = createGoogleCalendarAdapter(
        {
          credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('t') },
          fetch: respond(body),
        },
        { sleep: () => Promise.resolve() },
      );
      const error = await failure(adapter.listCalendars());
      expect(error.code).toBe('provider');
    }
  });

  it('keeps ids and query strings out of error messages', async () => {
    const { fake, adapter } = setup();
    fake.injectFault({ status: 400, reason: 'invalid' });
    const error = await failure(
      adapter.patch(
        { calendarProviderId: address, providerId: 'secretid00' },
        { summary: 'x' },
        { sendUpdates: 'none' },
      ),
    );
    expect(error.message).toBe('Google Calendar events.patch: 400 invalid');
  });
});
