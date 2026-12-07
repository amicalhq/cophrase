// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import {
  cancelledOccurrenceTime,
  clientIdFilter,
  fromGraphTime,
  toGraphFields,
  toGraphTime,
  toProviderCalendar,
  toProviderEvent,
} from './mapping.ts';
import { instantOfWall, resolveGraphZone, wallOf } from './zones.ts';

const resolve = (name: string) => ({ 'W. Europe Standard Time': 'Europe/Berlin' })[name] ?? null;

describe('Graph calendar mapping', () => {
  it('converts wall clocks with the gap moved forward and the first instant of an overlap', () => {
    const ny = 'America/New_York';
    // 2027-03-14 02:30 does not exist in New York: 03:30 EDT.
    expect(new Date(instantOfWall(Date.UTC(2027, 2, 14, 2, 30), ny)).toISOString()).toBe(
      '2027-03-14T07:30:00.000Z',
    );
    // 2027-11-07 01:30 happens twice: the first (EDT) instant.
    expect(new Date(instantOfWall(Date.UTC(2027, 10, 7, 1, 30), ny)).toISOString()).toBe(
      '2027-11-07T05:30:00.000Z',
    );
    expect(wallOf(Date.UTC(2027, 6, 1, 12), 'Asia/Kolkata')).toBe(Date.UTC(2027, 6, 1, 17, 30));
  });

  it('resolves IANA names first, then the resolver, and never a custom zone', () => {
    expect(resolveGraphZone('Europe/Berlin', undefined)).toBe('Europe/Berlin');
    expect(resolveGraphZone('W. Europe Standard Time', undefined)).toBeNull();
    expect(resolveGraphZone('W. Europe Standard Time', resolve)).toBe('Europe/Berlin');
    expect(resolveGraphZone('tzone://Microsoft/Custom', () => 'UTC')).toBe('UTC');
    expect(resolveGraphZone('tzone://Microsoft/Custom', resolve)).toBeNull();
  });

  it('reads Graph times with seven fractional digits, all-day as dates', () => {
    expect(
      fromGraphTime(
        { dateTime: '2026-12-07T10:00:00.0000000', timeZone: 'UTC' },
        false,
        'Pacific Standard Time',
        undefined,
      ),
    ).toEqual({
      instant: '2026-12-07T10:00:00.000Z',
      zone: 'Pacific Standard Time',
    });
    expect(
      fromGraphTime(
        { dateTime: '2026-12-10T00:00:00.0000000', timeZone: 'UTC' },
        true,
        'Tokyo Standard Time',
        undefined,
      ),
    ).toEqual({
      date: '2026-12-10',
    });
    // Local midnight in Berlin as a UTC instant (winter: UTC+1).
    expect(
      fromGraphTime(
        { dateTime: '2026-12-09T23:00:00.0000000', timeZone: 'UTC' },
        true,
        'W. Europe Standard Time',
        resolve,
      ),
    ).toEqual({
      date: '2026-12-10',
    });
  });

  it('writes fields in Graph form', () => {
    expect(
      toGraphFields({
        summary: 'S',
        location: null,
        description: 'Plain',
        start: { date: '2026-12-10' },
        end: { date: '2026-12-11' },
        attendees: [{ email: 'a@example.com', optional: true }],
        reminders: {
          useDefault: false,
          overrides: [
            { method: 'popup', minutes: 10 },
            { method: 'email', minutes: 60 },
          ],
        },
        visibility: 'public',
        transparency: 'transparent',
      }),
    ).toEqual({
      subject: 'S',
      location: { displayName: '' },
      body: { contentType: 'text', content: 'Plain' },
      start: { dateTime: '2026-12-10T00:00:00', timeZone: 'UTC' },
      end: { dateTime: '2026-12-11T00:00:00', timeZone: 'UTC' },
      isAllDay: true,
      attendees: [{ emailAddress: { address: 'a@example.com' }, type: 'optional' }],
      isReminderOn: true,
      reminderMinutesBeforeStart: 60,
      sensitivity: 'normal',
      showAs: 'free',
    });
    expect(toGraphFields({ reminders: { useDefault: false, overrides: [] } })).toEqual({
      isReminderOn: false,
    });
    expect(() =>
      toGraphFields({
        start: { date: '2026-12-10' },
        end: { instant: '2026-12-10T10:00:00Z', zone: 'UTC' },
      }),
    ).toThrow(ProviderError);
    expect(toGraphTime({ instant: '2026-07-01T08:00:00.000Z', zone: 'Europe/Berlin' })).toEqual({
      dateTime: '2026-07-01T10:00:00',
      timeZone: 'Europe/Berlin',
    });
  });

  it('adds the start zone as recurrenceTimeZone when the pattern has none', () => {
    const fields = toGraphFields({
      start: { instant: '2026-12-07T09:00:00.000Z', zone: 'Europe/Berlin' },
      recurrence: {
        lines: [],
        graph: {
          pattern: { type: 'daily', interval: 1 },
          range: { type: 'noEnd', startDate: '2026-12-07' },
        },
      },
    });
    expect(fields.recurrence?.range.recurrenceTimeZone).toBe('Europe/Berlin');
  });

  it('builds the client-id filter only from cev_ ids', () => {
    expect(clientIdFilter('cev_01jc8x9w4qf3t7r2m5k6n8p0vd')).toContain(
      "ep/value eq 'cev_01jc8x9w4qf3t7r2m5k6n8p0vd'",
    );
    expect(() => clientIdFilter("cev_x' or true")).toThrow(ProviderError);
  });

  it('reads unknown-zone all-day midnights for offsets from −10 h to +13 h', () => {
    // Local midnight of 2026-12-10 at each offset, as Graph would send it in UTC.
    for (const offsetHours of [-10, -8, -5, 0, 1, 5.5, 9, 12, 12.75, 13]) {
      const instant = Date.UTC(2026, 11, 10) - offsetHours * 3_600_000;
      const dateTime = `${new Date(instant).toISOString().slice(0, 19)}.0000000`;
      const time = fromGraphTime(
        { dateTime, timeZone: 'UTC' },
        true,
        'tzone://Microsoft/Custom',
        undefined,
      );
      expect([offsetHours, time]).toEqual([offsetHours, { date: '2026-12-10' }]);
    }
  });

  it('accepts an originalStart with a +00:00 offset', () => {
    const base = {
      id: 'o',
      type: 'occurrence' as const,
      start: { dateTime: '2026-12-14T00:00:00.0000000', timeZone: 'UTC' },
      end: { dateTime: '2026-12-15T00:00:00.0000000', timeZone: 'UTC' },
    };
    expect(
      toProviderEvent(
        { ...base, isAllDay: true, originalStart: '2026-12-14T00:00:00+00:00' },
        { selfAddress: null },
      ).originalStart,
    ).toEqual({ date: '2026-12-14' });
    expect(
      toProviderEvent(
        { ...base, originalStart: '2026-12-14T10:00:00+00:00', originalStartTimeZone: 'UTC' },
        { selfAddress: null },
      ).originalStart,
    ).toEqual({ instant: '2026-12-14T10:00:00.000Z', zone: 'UTC' });
  });

  it('places cancelled occurrences in range.recurrenceTimeZone when the series has one', () => {
    // Master starts 09:00 New York (14:00Z in winter), repeating in New York time; the master's
    // own zone name here is one the resolver does not know.
    expect(
      cancelledOccurrenceTime(
        'OID.AAMk=.2027-03-15',
        { instant: '2027-03-08T14:00:00.000Z', zone: 'Some Unknown Zone' },
        undefined,
        'America/New_York',
      ),
    ).toEqual({ instant: '2027-03-15T13:00:00.000Z', zone: 'Some Unknown Zone' });
  });

  it('places a cancelled occurrence of an all-day series on its date', () => {
    expect(
      cancelledOccurrenceTime('OID.AAMk=.2027-01-04', { date: '2026-12-07' }, undefined),
    ).toEqual({ date: '2027-01-04' });
    expect(cancelledOccurrenceTime('garbage', { date: '2026-12-07' }, undefined)).toBeNull();
  });

  it('maps an attendee copy, responses, drafts and Teams', () => {
    const event = toProviderEvent(
      {
        id: 'e1',
        type: 'exception',
        seriesMasterId: 'm1',
        originalStart: '2026-12-14T10:00:00Z',
        originalStartTimeZone: 'UTC',
        changeKey: 'ck9',
        subject: 'Kickoff',
        start: { dateTime: '2026-12-14T12:00:00.0000000', timeZone: 'UTC' },
        end: { dateTime: '2026-12-14T13:00:00.0000000', timeZone: 'UTC' },
        isOrganizer: false,
        isDraft: true,
        responseStatus: { response: 'tentativelyAccepted' },
        organizer: { emailAddress: { address: 'boss@example.com', name: 'Boss' } },
        attendees: [
          {
            emailAddress: { address: 'Me@Example.com' },
            type: 'required',
            status: { response: 'tentativelyAccepted' },
          },
          {
            emailAddress: { address: 'room@example.com' },
            type: 'resource',
            status: { response: 'accepted' },
          },
        ],
        isOnlineMeeting: true,
        onlineMeetingProvider: 'teamsForBusiness',
        onlineMeeting: { joinUrl: 'https://teams.example/join' },
        isReminderOn: true,
        reminderMinutesBeforeStart: 15,
        sensitivity: 'personal',
        showAs: 'tentative',
        transactionId: 'cev_x',
      },
      { selfAddress: 'me@example.com' },
    );
    expect(event).toMatchObject({
      kind: 'exception',
      seriesProviderId: 'm1',
      originalStart: { instant: '2026-12-14T10:00:00.000Z', zone: 'UTC' },
      selfResponse: 'tentative',
      providerDraft: true,
      etag: 'ck9',
      conference: { provider: 'teams', joinUrl: 'https://teams.example/join', pending: false },
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 15 }] },
      visibility: 'private',
      transparency: 'opaque',
      transactionId: 'cev_x',
      clientId: null,
      eventType: 'default',
    });
    expect(event.attendees.map((a) => [a.self, a.response, a.resource])).toEqual([
      [true, 'tentative', false],
      [false, 'accepted', true],
    ]);
  });

  it('maps calendar access from canShare (ownership) and canEdit, not the owner address', () => {
    const role = (calendar: Parameters<typeof toProviderCalendar>[0]) =>
      toProviderCalendar(calendar).accessRole;
    expect(role({ id: 'c', canShare: false, canEdit: false })).toBe('reader');
    expect(role({ id: 'c', canShare: false, canEdit: true })).toBe('writer');
    // A personal account's own calendar whose owner address is not the sign-in address.
    expect(
      role({
        id: 'c',
        canShare: true,
        canEdit: true,
        owner: { address: 'outlook_1A2B@outlook.test' },
      }),
    ).toBe('owner');
    expect(role({ id: 'c', isDefaultCalendar: true, canShare: false })).toBe('owner');
    expect(role({ id: 'c', canEdit: true })).toBe('owner');
  });
});
