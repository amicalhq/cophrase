// SPDX-License-Identifier: AGPL-3.0-only

// Microsoft Graph v1.0 calendar JSON shapes: only the fields the adapter and the fake use.
import type { GraphPatternedRecurrence } from '../calendar/adapter.ts';

export interface GraphDateTimeTimeZone {
  /** Wall-clock time without an offset (`2026-12-07T10:00:00.0000000`). */
  dateTime: string;
  /** The zone the wall clock is in: `UTC` under `Prefer: outlook.timezone="UTC"`. */
  timeZone: string;
}

export interface GraphEmailAddress {
  address?: string;
  name?: string;
}

export interface GraphRecipient {
  emailAddress?: GraphEmailAddress;
}

export type GraphResponseType =
  'none' | 'organizer' | 'tentativelyAccepted' | 'accepted' | 'declined' | 'notResponded';

export interface GraphResponseStatus {
  response?: GraphResponseType;
  time?: string;
}

export interface GraphAttendee extends GraphRecipient {
  type?: 'required' | 'optional' | 'resource';
  status?: GraphResponseStatus;
}

export interface GraphSingleValueExtendedProperty {
  id: string;
  value: string;
}

export type GraphEventType = 'singleInstance' | 'occurrence' | 'exception' | 'seriesMaster';

export type GraphOnlineMeetingProvider =
  'unknown' | 'teamsForBusiness' | 'skypeForBusiness' | 'skypeForConsumer';

export interface GraphEvent {
  id: string;
  /** Delta rows of events that left the view (`deleted` or `changed`). */
  '@removed'?: { reason?: string };
  '@odata.etag'?: string;
  changeKey?: string;
  type?: GraphEventType;
  seriesMasterId?: string | null;
  /** UTC instant of the occurrence in the unchanged series (`2026-12-14T10:00:00Z`). */
  originalStart?: string | null;
  originalStartTimeZone?: string | null;
  originalEndTimeZone?: string | null;
  iCalUId?: string | null;
  transactionId?: string | null;
  subject?: string | null;
  body?: { contentType?: 'html' | 'text'; content?: string } | null;
  bodyPreview?: string;
  location?: { displayName?: string } | null;
  start?: GraphDateTimeTimeZone;
  end?: GraphDateTimeTimeZone;
  isAllDay?: boolean;
  isCancelled?: boolean;
  isDraft?: boolean;
  isOrganizer?: boolean;
  isReminderOn?: boolean;
  reminderMinutesBeforeStart?: number;
  responseRequested?: boolean;
  responseStatus?: GraphResponseStatus;
  sensitivity?: 'normal' | 'personal' | 'private' | 'confidential';
  showAs?: 'free' | 'tentative' | 'busy' | 'oof' | 'workingElsewhere' | 'unknown';
  organizer?: GraphRecipient | null;
  attendees?: GraphAttendee[];
  recurrence?: GraphPatternedRecurrence | null;
  isOnlineMeeting?: boolean;
  onlineMeetingProvider?: GraphOnlineMeetingProvider;
  onlineMeeting?: { joinUrl?: string | null } | null;
  onlineMeetingUrl?: string | null;
  lastModifiedDateTime?: string;
  singleValueExtendedProperties?: GraphSingleValueExtendedProperty[];
  /** On a series master read with `$select=cancelledOccurrences`: `OID.<masterId>.<YYYY-MM-DD>`. */
  cancelledOccurrences?: string[];
  /** On a series master read with `$expand=exceptionOccurrences`. */
  exceptionOccurrences?: GraphEvent[];
}

export interface GraphCalendar {
  id: string;
  name?: string;
  color?: string;
  /** `#RRGGBB`, or empty when the calendar uses `auto`. */
  hexColor?: string;
  isDefaultCalendar?: boolean;
  canEdit?: boolean;
  canShare?: boolean;
  canViewPrivateItems?: boolean;
  isRemovable?: boolean;
  owner?: GraphEmailAddress;
  allowedOnlineMeetingProviders?: GraphOnlineMeetingProvider[];
  defaultOnlineMeetingProvider?: GraphOnlineMeetingProvider;
}

export interface GraphCollection<T> {
  value?: T[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

export interface GraphUser {
  id?: string;
  mail?: string | null;
  userPrincipalName?: string;
}

export interface GraphEventMessage {
  id: string;
  '@odata.type'?: string;
  meetingMessageType?: string;
  event?: { id: string } | null;
}

export interface GraphErrorBody {
  error?: { code?: string; message?: string; innerError?: { code?: string } };
}
