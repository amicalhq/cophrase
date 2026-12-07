// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  CalendarAvailability,
  CalendarCapability,
  CalendarEvent,
  CalendarInstancesQuery,
  CreateCalendarEventPayload,
  DeleteCalendarEventPayload,
  InstanceKey,
  Mailbox,
  MailboxCapabilities,
  Message,
  NotificationData,
  RespondCalendarEventPayload,
  SetCalendarPreferencePayload,
  SetMailboxServicesPayload,
  SHORTCUT_ACTIONS,
  SHORTCUT_SCOPES,
  UpdateCalendarEventPayload,
  UpdateUserSettingPayload,
  defaultUserSetting,
} from './index.ts';

const cev = newId('cev');
const timed = (iso: string) => ({ instant: iso, timeZone: 'Europe/London' });

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: cev,
    calendarId: newId('cal'),
    mailboxId: newId('mbx'),
    kind: 'single',
    eventType: 'default',
    providerEventId: 'abc123',
    icalUid: 'abc123@example.com',
    status: 'confirmed',
    summary: 'Planning',
    location: null,
    start: timed('2026-11-05T10:00:00Z'),
    end: timed('2026-11-05T11:00:00Z'),
    recurrence: null,
    recurringEventId: null,
    originalStart: null,
    organizer: { email: 'a@example.com', name: null, self: true },
    attendees: [],
    selfResponse: null,
    conference: null,
    reminders: { useDefault: true, overrides: [] },
    visibility: 'default',
    transparency: 'opaque',
    providerDraft: false,
    canEdit: true,
    pendingFields: [],
    revision: 1,
    ...overrides,
  };
}

describe('calendar contracts', () => {
  it('parses timed and all-day events', () => {
    expect(CalendarEvent.safeParse(event()).success).toBe(true);
    expect(
      CalendarEvent.safeParse(
        event({ start: { date: '2026-11-05' }, end: { date: '2026-11-06' }, kind: 'master' }),
      ).success,
    ).toBe(true);
    expect(CalendarEvent.safeParse(event({ start: { date: '2026-13-05' } })).success).toBe(false);
    expect(
      CalendarEvent.safeParse(event({ start: { date: '2026-11-05', timeZone: 'UTC' } })).success,
    ).toBe(false);
  });

  it('checks instance keys', () => {
    expect(InstanceKey.safeParse(cev).success).toBe(true);
    expect(InstanceKey.safeParse(`${cev}:2026-11-05T10:00:00Z`).success).toBe(true);
    expect(InstanceKey.safeParse(`${cev}:2026-11-05`).success).toBe(true);
    expect(InstanceKey.safeParse(`${cev}:2026-11-05T10:00:00+01:00`).success).toBe(false);
    expect(InstanceKey.safeParse('evt_x:2026-11-05').success).toBe(false);
  });

  it('validates create fields', () => {
    const base = {
      id: cev,
      calendarId: newId('cal'),
      fields: {
        summary: 'Lunch',
        start: timed('2026-11-05T12:00:00Z'),
        end: timed('2026-11-05T13:00:00Z'),
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=TH'],
      },
      conference: 'meet',
      sendUpdates: 'none',
    };
    expect(CreateCalendarEventPayload.safeParse(base).success).toBe(true);
    const backwards = { ...base, fields: { ...base.fields, end: timed('2026-11-05T11:00:00Z') } };
    expect(CreateCalendarEventPayload.safeParse(backwards).success).toBe(false);
    const mixed = { ...base, fields: { ...base.fields, end: { date: '2026-11-06' } } };
    expect(CreateCalendarEventPayload.safeParse(mixed).success).toBe(false);
    const badLine = { ...base, fields: { ...base.fields, recurrence: ['FREQ=DAILY'] } };
    expect(CreateCalendarEventPayload.safeParse(badLine).success).toBe(false);
  });

  it('requires an instance for this and following', () => {
    const patch = { summary: 'Renamed' };
    expect(
      UpdateCalendarEventPayload.safeParse({ eventId: cev, scope: 'all', patch }).success,
    ).toBe(true);
    expect(
      UpdateCalendarEventPayload.safeParse({ eventId: cev, scope: 'following', patch }).success,
    ).toBe(false);
    expect(
      UpdateCalendarEventPayload.safeParse({
        eventId: cev,
        scope: 'this',
        instanceKey: `${cev}:2026-11-05T10:00:00Z`,
        patch,
      }).success,
    ).toBe(true);
    expect(
      UpdateCalendarEventPayload.safeParse({ eventId: cev, scope: 'all', patch: {} }).success,
    ).toBe(false);
    expect(DeleteCalendarEventPayload.safeParse({ eventId: cev, scope: 'this' }).success).toBe(
      false,
    );
    expect(
      RespondCalendarEventPayload.safeParse({
        eventId: cev,
        scope: 'all',
        response: 'accepted',
        sendResponse: true,
      }).success,
    ).toBe(true);
    expect(
      RespondCalendarEventPayload.safeParse({
        eventId: cev,
        scope: 'following',
        response: 'accepted',
        sendResponse: true,
      }).success,
    ).toBe(false);
  });

  it('limits instance windows to 400 days', () => {
    const ok = CalendarInstancesQuery.safeParse({
      from: '2026-11-01T00:00:00Z',
      to: '2026-12-01T00:00:00Z',
      calendarIds: `${newId('cal')},${newId('cal')}`,
    });
    expect(ok.success && ok.data.calendarIds).toHaveLength(2);
    expect(
      CalendarInstancesQuery.safeParse({ from: '2026-01-01T00:00:00Z', to: '2027-03-01T00:00:00Z' })
        .success,
    ).toBe(false);
    expect(
      CalendarInstancesQuery.safeParse({ from: '2026-11-01T00:00:00Z', to: '2026-11-01T00:00:00Z' })
        .success,
    ).toBe(false);
  });

  it('needs a change in a preference update', () => {
    const calendarId = newId('cal');
    expect(SetCalendarPreferencePayload.safeParse({ calendarId }).success).toBe(false);
    expect(
      SetCalendarPreferencePayload.safeParse({ calendarId, useForAvailability: false }).success,
    ).toBe(true);
  });

  it('parses availability', () => {
    expect(
      CalendarAvailability.safeParse({
        timeZone: 'America/New_York',
        workingHours: { mon: [{ start: '09:00', end: '17:00' }] },
        busy: [{ start: '2026-11-05T14:00:00Z', end: '2026-11-05T15:00:00Z', status: 'busy' }],
        partial: false,
      }).success,
    ).toBe(true);
    expect(
      CalendarAvailability.safeParse({
        timeZone: 'UTC',
        workingHours: { mon: [{ start: '17:00', end: '09:00' }] },
        busy: [],
        partial: false,
      }).success,
    ).toBe(false);
  });

  it('adds the calendar capability, notifications, settings and shortcuts', () => {
    expect(CalendarCapability.safeParse({ version: 1 }).success).toBe(true);
    expect(
      NotificationData.safeParse({
        kind: 'event_reminder',
        eventId: cev,
        instanceKey: cev,
        summary: 'Planning',
        startsAt: '2026-11-05T10:00:00Z',
        joinUrl: 'https://meet.example.com/abc',
      }).success,
    ).toBe(true);
    expect(
      NotificationData.safeParse({
        kind: 'calendar_write_failed',
        eventId: cev,
        summary: 'Planning',
        code: 'not_organizer',
      }).success,
    ).toBe(true);

    const calendar = defaultUserSetting('calendar');
    expect(calendar.timeZone).toBe('system');
    expect(calendar.remindDuringQuietHours).toBe(true);
    expect(calendar.workingHours.mon).toEqual([{ start: '09:00', end: '17:00' }]);
    expect(calendar.workingHours.sat).toBeUndefined();
    expect(
      UpdateUserSettingPayload.safeParse({ key: 'calendar', value: { defaultView: 'year' } })
        .success,
    ).toBe(false);

    expect(SHORTCUT_SCOPES).toContain('calendar');
    expect(SHORTCUT_ACTIONS['calendar.create']).toEqual(['calendar']);
    expect(SHORTCUT_ACTIONS['nav.calendar']).toEqual(['global']);
  });
});

describe('calendar fields on mail contracts', () => {
  it('accepts mailbox and message rows with or without calendar fields', () => {
    const capabilities = {
      multiLabel: true,
      categories: false,
      folders: false,
      serverSearch: true,
      write: true,
    };
    expect(MailboxCapabilities.safeParse(capabilities).success).toBe(true);
    expect(
      MailboxCapabilities.safeParse({
        ...capabilities,
        calendar: { read: true, write: true, conference: 'meet', sendUpdatesChoice: true },
      }).success,
    ).toBe(true);
    expect(Mailbox.shape.services.safeParse(undefined).success).toBe(true);
    expect(Mailbox.shape.services.safeParse(['mail', 'calendar']).success).toBe(true);
    expect(Message.shape.calendarMethod.safeParse('REQUEST').success).toBe(true);
    expect(Message.shape.calendarMethod.safeParse('request').success).toBe(false);
  });

  it('never turns mail off', () => {
    const mailboxId = newId('mbx');
    expect(SetMailboxServicesPayload.safeParse({ mailboxId, services: ['mail'] }).success).toBe(
      true,
    );
    expect(SetMailboxServicesPayload.safeParse({ mailboxId, services: ['calendar'] }).success).toBe(
      false,
    );
    expect(
      SetMailboxServicesPayload.safeParse({ mailboxId, services: ['mail', 'mail'] }).success,
    ).toBe(false);
  });
});
