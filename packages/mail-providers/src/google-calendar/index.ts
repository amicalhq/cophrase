// SPDX-License-Identifier: AGPL-3.0-only

export { createGoogleCalendarAdapter } from './adapter.ts';
export type { GoogleCalendarAdapterOptions } from './adapter.ts';
export {
  DEFAULT_CALENDAR_RETRY,
  DEFAULT_GOOGLE_CALENDAR_BASE_URL,
  THROTTLE_REASONS,
  CalendarScopeError,
  calendarRefusalOf,
  isCalendarScopeError,
} from './http.ts';
export type { CalendarRetryPolicy } from './http.ts';
export {
  CLIENT_ID_PROPERTY,
  GOOGLE_PATCHABLE_FIELDS,
  googleCanEdit,
  googleEventIdForClientId,
  googlePatchRefusal,
  isValidGoogleEventId,
} from './mapping.ts';
export { ICS_MAX_ATTENDEES, ICS_MAX_BYTES, ICS_MAX_COMPONENTS, icsToGoogleEvent } from './ics.ts';
export type { IcsReadOptions, ZoneResolver } from './ics.ts';
