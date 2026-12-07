// SPDX-License-Identifier: AGPL-3.0-only

import {
  type CalendarEvent,
  type CalendarInstance,
  type CalendarInvite,
  type CalendarInviteDetail,
} from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  calendarLink,
  inviteCardModel,
  inviteCardShown,
  meetingFromThread,
  nextUp,
  todayAgenda,
  todayWindow,
} from './beside-mail.ts';

const calendarId = newId('cal');
const mailboxId = newId('mbx');

function instance(
  summary: string,
  start: CalendarInstance['start'],
  end: CalendarInstance['end'],
  extra: Partial<CalendarInstance> = {},
): CalendarInstance {
  const eventId = newId('cev');
  return {
    instanceKey: eventId,
    eventId,
    calendarId,
    mailboxId,
    eventType: 'default',
    status: 'confirmed',
    summary,
    location: null,
    start,
    end,
    originalStart: null,
    recurring: false,
    seriesEditable: true,
    organizer: null,
    selfResponse: null,
    attendeeCount: 0,
    conference: null,
    transparency: 'opaque',
    visibility: 'default',
    busyOnly: false,
    readThrough: false,
    canEdit: true,
    pendingFields: [],
    revision: 1,
    ...extra,
  };
}

const at = (iso: string) => ({ instant: iso, timeZone: 'UTC' });

describe('todayWindow', () => {
  it('is the display zone’s day as instants', () => {
    const now = Date.parse('2026-11-04T23:30:00Z');
    expect(todayWindow(now, 'UTC')).toMatchObject({ date: '2026-11-04' });
    // In Tokyo it is already the 5th.
    const tokyo = todayWindow(now, 'Asia/Tokyo');
    expect(tokyo.date).toBe('2026-11-05');
    expect(new Date(tokyo.from).toISOString()).toBe('2026-11-04T15:00:00.000Z');
    expect(new Date(tokyo.to).toISOString()).toBe('2026-11-05T15:00:00.000Z');
  });
});

describe('todayAgenda', () => {
  const window = todayWindow(Date.parse('2026-11-04T10:00:00Z'), 'UTC');
  const base = {
    timeZone: 'UTC',
    now: Date.parse('2026-11-04T10:00:00Z'),
    day: window.day,
    preferenceOf: () => undefined,
    showDeclined: false,
    showWorkingLocation: false,
  };

  it('puts all-day first, orders by start, and marks past and current', () => {
    const items = todayAgenda(
      [
        instance('Lunch', at('2026-11-04T12:00:00Z'), at('2026-11-04T13:00:00Z')),
        instance('Standup', at('2026-11-04T09:00:00Z'), at('2026-11-04T09:15:00Z')),
        instance('Holiday', { date: '2026-11-04' }, { date: '2026-11-05' }),
        instance('Focus', at('2026-11-04T09:30:00Z'), at('2026-11-04T11:00:00Z')),
        instance('Tomorrow', at('2026-11-05T09:00:00Z'), at('2026-11-05T10:00:00Z')),
        instance('Yesterday', { date: '2026-11-03' }, { date: '2026-11-04' }),
      ],
      base,
    );
    expect(items.map((i) => i.instance.summary)).toEqual(['Holiday', 'Standup', 'Focus', 'Lunch']);
    expect(items.map((i) => [i.past, i.current])).toEqual([
      [false, false],
      [true, false],
      [false, true],
      [false, false],
    ]);
    expect(nextUp(items)?.instance.summary).toBe('Focus');
  });

  it('honours preferences (no row = defaults), declined, cancelled and working location', () => {
    const hidden = newId('cal');
    const notToday = newId('cal');
    const items = todayAgenda(
      [
        instance('Shown', at('2026-11-04T09:00:00Z'), at('2026-11-04T10:00:00Z')),
        instance('Hidden', at('2026-11-04T09:00:00Z'), at('2026-11-04T10:00:00Z'), {
          calendarId: hidden,
        }),
        instance('Not in today', at('2026-11-04T09:00:00Z'), at('2026-11-04T10:00:00Z'), {
          calendarId: notToday,
        }),
        instance('Declined', at('2026-11-04T11:00:00Z'), at('2026-11-04T12:00:00Z'), {
          selfResponse: 'declined',
        }),
        instance('Cancelled', at('2026-11-04T11:00:00Z'), at('2026-11-04T12:00:00Z'), {
          status: 'cancelled',
        }),
        instance(
          'Office',
          { date: '2026-11-04' },
          { date: '2026-11-05' },
          {
            eventType: 'workingLocation',
          },
        ),
      ],
      {
        ...base,
        preferenceOf: (id) =>
          id === hidden
            ? { visible: false, includeInToday: true }
            : id === notToday
              ? { visible: true, includeInToday: false }
              : undefined,
      },
    );
    expect(items.map((i) => i.instance.summary)).toEqual(['Shown']);
    const withDeclined = todayAgenda(
      [
        instance('Declined', at('2026-11-04T11:00:00Z'), at('2026-11-04T12:00:00Z'), {
          selfResponse: 'declined',
        }),
      ],
      { ...base, showDeclined: true },
    );
    expect(withDeclined).toHaveLength(1);
  });
});

describe('calendarLink', () => {
  it('names the instance and the day it starts on in the display zone', () => {
    const item = instance('Late', at('2026-11-04T23:30:00Z'), at('2026-11-05T00:30:00Z'));
    expect(calendarLink(item, 'UTC')).toEqual({ event: item.instanceKey, date: '2026-11-04' });
    expect(calendarLink(item, 'Asia/Tokyo').date).toBe('2026-11-05');
  });
});

function invite(extra: Partial<CalendarInvite> = {}): CalendarInvite {
  return {
    id: newId('civ'),
    mailboxId,
    messageId: newId('msg'),
    state: 'parsed',
    method: 'REQUEST',
    uid: 'uid-1',
    recurrenceId: null,
    sequence: 0,
    dtstamp: null,
    organizer: { email: 'ana@example.test', name: 'Ana', self: false },
    summary: 'From the mail',
    location: 'Mail room',
    start: at('2026-11-05T14:00:00Z'),
    end: at('2026-11-05T15:00:00Z'),
    attendees: [],
    selfResponse: 'needsAction',
    repliedResponse: null,
    verified: true,
    unverifiedReasons: [],
    eventId: null,
    revision: 1,
    ...extra,
  };
}

function detail(extra: Partial<CalendarInviteDetail> = {}): CalendarInviteDetail {
  return {
    invite: invite(),
    event: null,
    state: 'invitation',
    actions: { respond: 'imip', respondRefusal: null, remove: false, addToCalendar: true },
    ...extra,
  };
}

describe('inviteCardModel', () => {
  it('offers what the server offers for a verified invitation', () => {
    const model = inviteCardModel(detail());
    expect(model).toMatchObject({
      heading: 'Invitation',
      title: 'From the mail',
      rsvp: { response: 'needsAction' },
      addToCalendar: true,
      remove: false,
      tone: 'default',
    });
  });

  it('shows the answer sent by mail from here over the mail’s own', () => {
    const model = inviteCardModel(detail({ invite: invite({ repliedResponse: 'declined' }) }));
    expect(model.rsvp).toEqual({ response: 'declined' });
  });

  it('shows the linked event’s answer, not one sent by mail', () => {
    const model = inviteCardModel(
      detail({
        invite: invite({ repliedResponse: 'declined' }),
        event: { selfResponse: 'accepted', summary: 'Provider title' } as CalendarEvent,
        actions: { respond: 'event', respondRefusal: null, remove: false, addToCalendar: false },
      }),
    );
    expect(model.rsvp).toEqual({ response: 'accepted' });
  });

  it('shows the provider’s event, not the mail, once linked', () => {
    const event = { summary: 'Provider title', location: 'Room 4', selfResponse: 'accepted' };
    const model = inviteCardModel(
      detail({
        state: 'updated',
        event: {
          ...(event as Partial<CalendarEvent>),
          id: newId('cev'),
          organizer: { email: 'ana@example.test', name: 'Ana', self: false },
          start: at('2026-11-05T16:00:00Z'),
          end: at('2026-11-05T17:00:00Z'),
        } as CalendarEvent,
        actions: { respond: 'event', respondRefusal: null, remove: false, addToCalendar: false },
      }),
    );
    expect(model).toMatchObject({
      heading: 'Updated invitation',
      title: 'Provider title',
      location: 'Room 4',
      rsvp: { response: 'accepted' },
      start: at('2026-11-05T16:00:00Z'),
    });
  });

  it('shows a card only for a verified invitation', () => {
    expect(inviteCardShown(invite({ verified: true }))).toBe(true);
    expect(
      inviteCardShown(invite({ verified: false, unverifiedReasons: ['unauthenticated_from'] })),
    ).toBe(false);
  });

  it('offers nothing the server refuses for an unverified invitation (defence in depth)', () => {
    const model = inviteCardModel(
      detail({
        invite: invite({ verified: false, unverifiedReasons: ['organizer_not_sender'] }),
        actions: {
          respond: null,
          respondRefusal: 'unverified',
          remove: false,
          addToCalendar: false,
        },
      }),
    );
    expect(model.rsvp).toBeNull();
    expect(model.rsvpNote).toMatch(/could not be verified/);
    expect(model.addToCalendar).toBe(false);
    expect(model.remove).toBe(false);
  });

  it('shows Cancelled with Remove only as the server decides', () => {
    const model = inviteCardModel(
      detail({
        state: 'cancelled',
        actions: { respond: null, respondRefusal: 'cancelled', remove: true, addToCalendar: false },
      }),
    );
    expect(model).toMatchObject({ heading: 'Event cancelled', cancelled: true, remove: true });
    expect(model.rsvp).toBeNull();
    expect(model.rsvpNote).toBeNull();
  });

  it('never shows an unverified invite as updated or cancelled, nor offers Remove or Add', () => {
    const unverified = invite({ verified: false, unverifiedReasons: ['unauthenticated_from'] });
    for (const state of ['updated', 'cancelled'] as const) {
      const model = inviteCardModel(
        detail({
          invite: unverified,
          state,
          actions: {
            respond: null,
            respondRefusal: 'cancelled',
            remove: true,
            addToCalendar: true,
          },
        }),
      );
      expect(model).toMatchObject({
        heading: 'Invitation',
        cancelled: false,
        remove: false,
        addToCalendar: false,
      });
      expect(model.rsvpNote).toMatch(/could not be verified/);
    }
  });

  it('still offers RSVP to the linked event of an unverified invite (provider data)', () => {
    const model = inviteCardModel(
      detail({
        invite: invite({ verified: false, unverifiedReasons: ['organizer_not_sender'] }),
        event: {
          id: newId('cev'),
          summary: 'Provider title',
          location: null,
          organizer: { email: 'ana@example.test', name: 'Ana', self: false },
          selfResponse: 'needsAction',
          start: at('2026-11-05T16:00:00Z'),
          end: at('2026-11-05T17:00:00Z'),
        } as unknown as CalendarEvent,
        actions: { respond: 'event', respondRefusal: null, remove: false, addToCalendar: false },
      }),
    );
    expect(model).toMatchObject({
      title: 'Provider title',
      rsvp: { response: 'needsAction' },
    });
  });
});

describe('meetingFromThread', () => {
  it('takes the subject without prefixes and everyone but the user, once', () => {
    const seed = meetingFromThread(
      'Re: Fwd: Budget review',
      [
        {
          from: { email: 'Ana@Example.test', name: 'Ana' },
          to: [{ email: 'me@example.test' }, { email: 'lee@example.test', name: 'Lee' }],
          cc: [],
        },
        {
          from: { email: 'me@example.test' },
          to: [{ email: 'ana@example.test' }],
          cc: [{ email: 'kim@example.test' }],
        },
      ],
      new Set(['me@example.test']),
    );
    expect(seed).toEqual({
      title: 'Budget review',
      attendees: [
        { email: 'Ana@Example.test', name: 'Ana' },
        { email: 'lee@example.test', name: 'Lee' },
        { email: 'kim@example.test' },
      ],
    });
  });
});
