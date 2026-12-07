// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import type { ProviderCalendar, ProviderEvent } from '../calendar/adapter.ts';
import { fromEventFields, googleCanEdit, googlePatchRefusal, toProviderEvent } from './mapping.ts';

const calendar = (accessRole: ProviderCalendar['accessRole']): ProviderCalendar => ({
  providerId: 'me@example.com',
  name: 'Me',
  color: null,
  timeZone: 'UTC',
  accessRole,
  isPrimary: true,
  conferenceTypes: ['meet'],
  defaultReminders: [],
});

function event(extra: Partial<ProviderEvent> = {}): ProviderEvent {
  return {
    ...toProviderEvent({
      id: 'abcde',
      start: { dateTime: '2026-12-07T10:00:00Z' },
      end: { dateTime: '2026-12-07T11:00:00Z' },
      organizer: { email: 'me@example.com', self: true },
    }),
    ...extra,
  };
}

describe('eventType rules', () => {
  it('lists the fields Google refuses per type', () => {
    expect(googlePatchRefusal('default', { attendees: [], location: 'x' })).toEqual([]);
    expect(googlePatchRefusal('focusTime', { summary: 'x', location: 'y', attendees: [] })).toEqual(
      ['location', 'attendees'],
    );
    expect(googlePatchRefusal('workingLocation', { summary: 'Office' })).toEqual(['summary']);
    expect(
      googlePatchRefusal('birthday', { reminders: { useDefault: true, overrides: [] } }),
    ).toEqual([]);
    expect(googlePatchRefusal('fromGmail', { start: { date: '2026-12-07' } })).toEqual(['start']);
  });

  it('derives canEdit from the access role, the organizer, guestsCanModify and the type', () => {
    expect(googleCanEdit(event(), calendar('owner'))).toBe(true);
    expect(googleCanEdit(event(), calendar('writer'))).toBe(true);
    expect(googleCanEdit(event(), calendar('reader'))).toBe(false);
    expect(googleCanEdit(event(), calendar('freeBusyReader'))).toBe(false);
    const theirs = event({ organizer: { email: 'boss@example.com', name: null, self: false } });
    expect(googleCanEdit(theirs, calendar('owner'))).toBe(false);
    expect(googleCanEdit({ ...theirs, guestsCanModify: true }, calendar('owner'))).toBe(true);
    expect(googleCanEdit(event({ eventType: 'focusTime' }), calendar('owner'))).toBe(true);
    expect(googleCanEdit(event({ eventType: 'birthday' }), calendar('owner'))).toBe(false);
    expect(googleCanEdit(event({ eventType: 'fromGmail' }), calendar('owner'))).toBe(false);
  });
});

describe('write bodies', () => {
  it('clears the other time form on patch and fills a zone for a series', () => {
    expect(fromEventFields({ start: { date: '2026-12-07' } }, { forPatch: true })).toEqual({
      start: { date: '2026-12-07', dateTime: null, timeZone: null },
    });
    expect(
      fromEventFields({
        start: { instant: '2026-12-07T10:00:00.000Z', zone: null },
        recurrence: { lines: ['RRULE:FREQ=DAILY'], graph: null },
      }),
    ).toEqual({
      start: { dateTime: '2026-12-07T10:00:00.000Z', timeZone: 'UTC' },
      recurrence: ['RRULE:FREQ=DAILY'],
    });
    expect(fromEventFields({ location: null, description: null }, { forPatch: true })).toEqual({
      location: '',
      description: '',
    });
    expect(fromEventFields({ location: null })).toEqual({});
  });

  it('drops a conference whose creation failed', () => {
    const failed = toProviderEvent({
      id: 'abcde',
      conferenceData: {
        createRequest: {
          requestId: 'r',
          conferenceSolutionKey: { type: 'hangoutsMeet' },
          status: { statusCode: 'failure' },
        },
      },
    });
    expect(failed.conference).toBeNull();
  });

  it('marks plain descriptions as text', () => {
    const plain = toProviderEvent({ id: 'abcde', description: 'a < b and c > d' });
    expect(plain.description).toEqual({ content: 'a < b and c > d', type: 'text' });
    expect(plain.kind).toBe('single');
    expect(toProviderEvent({ id: 'x', recurringEventId: 'm' }, { expanded: true }).kind).toBe(
      'occurrence',
    );
    expect(toProviderEvent({ id: 'x', recurringEventId: 'm' }).kind).toBe('exception');
  });
});
