// SPDX-License-Identifier: AGPL-3.0-only

// Invitation capture shared by the adapters: which part of a message is its iTIP invitation
// (RFC 6047: a `text/calendar` part whose Content-Type names the `method`), and Graph's
// `eventMessage` types. Only the method and where the part is are captured at ingest; the
// calendar module fetches and reads the part later (it is untrusted and parsed there, bounded).
import { CALENDAR_METHODS, type CalendarMethod } from '@cophrase/contracts';

/** The iTIP method named by a Content-Type `method` parameter value; null when it is not one. */
export function itipMethod(value: string | null | undefined): CalendarMethod | null {
  if (!value) return null;
  const method = value.trim().replace(/^"|"$/g, '').trim().toUpperCase();
  return (CALENDAR_METHODS as readonly string[]).includes(method)
    ? (method as CalendarMethod)
    : null;
}

/** The `method` parameter of a raw Content-Type header value (`text/calendar; method=REQUEST`). */
export function contentTypeMethod(header: string | null | undefined): CalendarMethod | null {
  if (!header || header.length > 4096) return null;
  for (const segment of header.split(';').slice(1)) {
    const eq = segment.indexOf('=');
    if (eq < 0) continue;
    if (segment.slice(0, eq).trim().toLowerCase() === 'method') {
      return itipMethod(segment.slice(eq + 1));
    }
  }
  return null;
}

/** Whether a MIME type is an iCalendar part. */
export function isCalendarType(mimeType: string | null | undefined): boolean {
  const type = (mimeType ?? '').trim().toLowerCase();
  return type === 'text/calendar' || type === 'application/ics';
}

/** Graph `meetingMessageType` → iTIP method; null for `none` and unknown values. */
export function graphMeetingMethod(type: string | null | undefined): CalendarMethod | null {
  switch (type) {
    case 'meetingRequest':
      return 'REQUEST';
    case 'meetingCancelled':
      return 'CANCEL';
    case 'meetingAccepted':
    case 'meetingTenativelyAccepted': // sic: Graph's enum value
    case 'meetingTentativelyAccepted':
    case 'meetingDeclined':
      return 'REPLY';
    default:
      return null;
  }
}
