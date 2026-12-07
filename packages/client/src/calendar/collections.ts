// SPDX-License-Identifier: AGPL-3.0-only

// Synced calendar collections: calendars and events per mailbox, and the user's per-calendar
// preferences (visibility and color, set with `calendar.preference.set`). Instances for a
// window come from `GET /v1/calendar/instances` (store.ts); the events collection serves the
// inspector's full rows (attendees, organizer) and change notifications.
import {
  CALENDAR_COMMANDS,
  CALENDAR_ENTITIES,
  Calendar,
  CalendarEvent,
  CalendarEventDetail,
  CalendarInstancesResponse,
  CalendarPreference,
  type SetCalendarPreferencePayload,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { queryString, type ApiClient } from '../api.ts';
import { mailboxScopes, userScopes } from '../mail/collections.ts';
import { createSyncedCollection, type SyncedCollection } from '../sync/synced-collection.ts';

export type CalendarCollection = SyncedCollection<Calendar, Id<'cal'>>;
export type CalendarEventCollection = SyncedCollection<CalendarEvent, Id<'cev'>>;
export type CalendarPreferenceCollection = SyncedCollection<CalendarPreference, Id<'cal'>>;

export interface CalendarCollections {
  calendars: CalendarCollection;
  events: CalendarEventCollection;
  preferences: CalendarPreferenceCollection;
}

function preferencePayload(
  row: CalendarPreference,
  changes: Partial<CalendarPreference>,
): SetCalendarPreferencePayload {
  return {
    calendarId: row.calendarId,
    ...('visible' in changes ? { visible: row.visible } : {}),
    ...('color' in changes ? { color: row.color } : {}),
    ...('notifications' in changes ? { notifications: row.notifications } : {}),
    ...('includeInToday' in changes ? { includeInToday: row.includeInToday } : {}),
    ...('useForAvailability' in changes ? { useForAvailability: row.useForAvailability } : {}),
  };
}

export function createCalendarCollections(
  api: ApiClient,
  { prefix = 'calendar', gcTime }: { prefix?: string; gcTime?: number } = {},
): CalendarCollections {
  const session = () => api.session.get();
  const extra = gcTime === undefined ? {} : { gcTime };
  return {
    calendars: createSyncedCollection<Calendar, Id<'cal'>>({
      id: `${prefix}-calendar`,
      api,
      entity: CALENDAR_ENTITIES.calendar,
      scopes: async () => mailboxScopes(await session()),
      parse: (data) => Calendar.parse(data),
      getKey: (row) => row.id,
      resyncOnUnknownScope: 'mailbox',
      ...extra,
    }),
    events: createSyncedCollection<CalendarEvent, Id<'cev'>>({
      id: `${prefix}-event`,
      api,
      entity: CALENDAR_ENTITIES.calendarEvent,
      scopes: async () => mailboxScopes(await session()),
      parse: (data) => CalendarEvent.parse(data),
      getKey: (row) => row.id,
      resyncOnUnknownScope: 'mailbox',
      ...extra,
    }),
    preferences: createSyncedCollection<CalendarPreference, Id<'cal'>>({
      id: `${prefix}-preference`,
      api,
      entity: CALENDAR_ENTITIES.calendarPreference,
      scopes: async () => userScopes(await session()),
      parse: (data) => CalendarPreference.parse(data),
      getKey: (row) => row.calendarId,
      commands: {
        // A first change to a calendar inserts its row; both are the same set command.
        insert: (row) => ({
          type: CALENDAR_COMMANDS.setPreference,
          payload: preferencePayload(row, row),
        }),
        update: (row, _original, changes) => ({
          type: CALENDAR_COMMANDS.setPreference,
          payload: preferencePayload(row, changes),
        }),
      },
      ...extra,
    }),
  };
}

/** Defaults for a calendar without a stored preference (as the server reads them). */
export function defaultPreference(calendar: Calendar, userId: Id<'usr'>): CalendarPreference {
  return {
    calendarId: calendar.id,
    userId,
    visible: true,
    color: null,
    notifications: 'provider',
    includeInToday: true,
    useForAvailability: calendar.accessRole === 'owner',
    revision: 0,
  };
}

export interface CalendarReadApi {
  /** `GET /v1/calendar/instances` for `[from, to)` (instants in ms). */
  instances(
    from: number,
    to: number,
    calendarIds?: readonly Id<'cal'>[],
  ): Promise<CalendarInstancesResponse>;
  /** `GET /v1/calendar/events/:id`: description and series. */
  event(id: Id<'cev'>): Promise<CalendarEventDetail>;
}

export function createCalendarReadApi(api: ApiClient): CalendarReadApi {
  return {
    instances(from, to, calendarIds) {
      const query = queryString({
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        ...(calendarIds && calendarIds.length > 0 ? { calendarIds: calendarIds.join(',') } : {}),
      });
      return api.request(CalendarInstancesResponse, 'GET', `/v1/calendar/instances${query}`);
    },
    event(id) {
      return api.request(CalendarEventDetail, 'GET', `/v1/calendar/events/${id}`);
    },
  };
}
