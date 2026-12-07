// SPDX-License-Identifier: AGPL-3.0-only

// Google Calendar API v3 JSON shapes: only the fields the adapter and the fake use.

export interface GoogleErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    errors?: Array<{ reason?: string; message?: string; domain?: string }>;
  };
}

export interface GoogleConferenceProperties {
  allowedConferenceSolutionTypes?: string[];
}

export interface GoogleReminder {
  method: string;
  minutes: number;
}

export interface GoogleCalendarListEntry {
  id: string;
  summary?: string;
  summaryOverride?: string;
  backgroundColor?: string;
  timeZone?: string;
  accessRole?: string;
  primary?: boolean;
  hidden?: boolean;
  deleted?: boolean;
  conferenceProperties?: GoogleConferenceProperties;
  defaultReminders?: GoogleReminder[];
}

export interface GoogleCalendarList {
  items?: GoogleCalendarListEntry[];
  nextPageToken?: string;
}

/** `start`, `end` and `originalStartTime`: a date (all-day) or a dateTime with an optional zone. */
export interface GoogleEventTime {
  date?: string | null;
  dateTime?: string | null;
  timeZone?: string | null;
}

export interface GooglePerson {
  email?: string;
  displayName?: string;
  self?: boolean;
}

export interface GoogleAttendee extends GooglePerson {
  organizer?: boolean;
  resource?: boolean;
  optional?: boolean;
  responseStatus?: string;
  comment?: string;
}

export interface GoogleEntryPoint {
  entryPointType?: string;
  uri?: string;
}

export interface GoogleConferenceData {
  conferenceId?: string;
  createRequest?: {
    requestId?: string;
    conferenceSolutionKey?: { type?: string };
    status?: { statusCode?: string };
  };
  conferenceSolution?: { key?: { type?: string }; name?: string };
  entryPoints?: GoogleEntryPoint[];
}

export interface GoogleEvent {
  id: string;
  etag?: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  created?: string;
  updated?: string;
  creator?: GooglePerson;
  organizer?: GooglePerson;
  start?: GoogleEventTime;
  end?: GoogleEventTime;
  endTimeUnspecified?: boolean;
  recurrence?: string[];
  recurringEventId?: string;
  originalStartTime?: GoogleEventTime;
  transparency?: string;
  visibility?: string;
  iCalUID?: string;
  sequence?: number;
  attendees?: GoogleAttendee[];
  /**
   * In a write: `attendees` holds only some entries (an attendee's own response); the others are
   * left as they are. In a read: the list was cut short (e.g. too many attendees to return).
   */
  attendeesOmitted?: boolean;
  guestsCanModify?: boolean;
  reminders?: { useDefault?: boolean; overrides?: GoogleReminder[] };
  eventType?: string;
  conferenceData?: GoogleConferenceData;
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> };
}

export interface GoogleEventList {
  items?: GoogleEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
  timeZone?: string;
}
