// SPDX-License-Identifier: AGPL-3.0-only

// The iMIP REPLY (RFC 5546 section 3.2.3, RFC 6047) sent when the user answers an invitation
// that has no linked event. Every value written comes from the parsed invite or the user, so
// each is checked or escaped for the line it lands in: CAL-ADDRESSes must be plain addresses,
// parameter values are quoted with RFC 6868 escapes and no control characters, TEXT values are
// escaped (RFC 5545 3.3.11), the UID is written only when it has no control characters, and the
// RECURRENCE-ID is re-serialized from its parsed form. No input can add a line, a parameter or a
// property. Lines are folded at 75 octets without splitting a UTF-8 sequence.
import type { EventTime, RsvpResponse } from '@cophrase/contracts';
import { TEXT_LIMITS, calAddress, cleanText, type RecurrenceId } from './parse.ts';

export const IMIP_PRODID = '-//CoPhrase//Calendar//EN';

export interface ImipReplyInput {
  uid: string;
  sequence: number;
  recurrenceId: RecurrenceId | null;
  /**
   * The invitation's times, echoed back: Google Calendar ignores a REPLY without DTSTART
   * (seen 2026-12-02: the same reply with DTSTART/DTEND was applied, without them it was not).
   */
  start?: EventTime | null;
  end?: EventTime | null;
  organizer: { email: string; name: string | null };
  /** The user, answering. */
  attendee: { email: string; name: string | null };
  response: RsvpResponse;
  comment?: string | null;
  summary?: string | null;
  dtstamp: Date;
}

export class ImipReplyError extends Error {
  readonly field: string;

  constructor(field: string, message: string) {
    super(`iMIP reply: ${field} ${message}`);
    this.name = 'ImipReplyError';
    this.field = field;
  }
}

const PARTSTAT: Record<RsvpResponse, string> = {
  accepted: 'ACCEPTED',
  tentative: 'TENTATIVE',
  declined: 'DECLINED',
};

/** RFC 5545 TEXT: backslash, semicolon, comma escaped; newlines as `\n`; no other controls. */
export function escapeText(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === '\\') out += '\\\\';
    else if (char === ';') out += '\\;';
    else if (char === ',') out += '\\,';
    else if (char === '\n' || code === 0x2028 || code === 0x2029) out += '\\n';
    else if (isControl(code)) continue;
    else out += char;
  }
  return out;
}

/** C0 and C1 controls and DEL (a newline is handled by each caller first). */
function isControl(code: number): boolean {
  return code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
}

/** A quoted parameter value (RFC 6868): `^` → `^^`, `"` → `^'`, newline → `^n`; no controls. */
export function quoteParam(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (char === '^') out += '^^';
    else if (char === '"') out += "^'";
    else if (char === '\n' || code === 0x2028 || code === 0x2029) out += '^n';
    else if (isControl(code)) continue;
    else out += char;
  }
  return `"${out}"`;
}

function address(field: string, value: string): string {
  // Through the same reader as incoming CAL-ADDRESSes: one plain address, nothing else.
  const checked = calAddress(`mailto:${value}`);
  if (!checked || checked !== value.trim().toLowerCase()) {
    throw new ImipReplyError(field, 'is not a plain email address');
  }
  return checked;
}

function uidOf(value: string): string {
  if (value.length === 0 || value.length > TEXT_LIMITS.uid) {
    throw new ImipReplyError('uid', 'is empty or too long');
  }
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (isControl(code) || code === 0x2028 || code === 0x2029) {
      throw new ImipReplyError('uid', 'contains a control character');
    }
  }
  return value;
}

function compact(iso: string): string {
  return iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function recurrenceIdLine(id: RecurrenceId): string {
  if ('date' in id) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(id.date)) throw new ImipReplyError('recurrenceId', 'invalid');
    return `RECURRENCE-ID;VALUE=DATE:${id.date.replace(/-/g, '')}`;
  }
  const time = Date.parse(id.instant);
  if (Number.isNaN(time)) throw new ImipReplyError('recurrenceId', 'invalid');
  return `RECURRENCE-ID:${compact(new Date(time).toISOString())}`;
}

/** DTSTART/DTEND: a date as VALUE=DATE, an instant in UTC (no VTIMEZONE needed). */
function timeLine(name: 'DTSTART' | 'DTEND', time: EventTime): string {
  if ('date' in time) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(time.date)) throw new ImipReplyError(name, 'invalid');
    return `${name};VALUE=DATE:${time.date.replace(/-/g, '')}`;
  }
  const at = Date.parse(time.instant);
  if (Number.isNaN(at)) throw new ImipReplyError(name, 'invalid');
  return `${name}:${compact(new Date(at).toISOString())}`;
}

/** Folds a content line at 75 octets (RFC 5545 3.1), never inside a UTF-8 sequence. */
export function foldLine(line: string): string {
  const out: string[] = [];
  let current = '';
  let octets = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, 'utf8');
    // Continuation lines start with a space, which counts toward their 75 octets.
    if (octets + size > 75) {
      out.push(current);
      current = ' ';
      octets = 1;
    }
    current += char;
    octets += size;
  }
  out.push(current);
  return out.join('\r\n');
}

/** The REPLY's VCALENDAR text (CRLF line ends, folded). Throws `ImipReplyError` on bad input. */
export function buildImipReply(input: ImipReplyInput): string {
  const uid = uidOf(input.uid);
  if (!Number.isInteger(input.sequence) || input.sequence < 0 || input.sequence > 2 ** 31 - 1) {
    throw new ImipReplyError('sequence', 'is not a non-negative integer');
  }
  if (Number.isNaN(input.dtstamp.getTime())) throw new ImipReplyError('dtstamp', 'invalid');
  const organizer = address('organizer', input.organizer.email);
  const attendee = address('attendee', input.attendee.email);
  const partstat = PARTSTAT[input.response];
  if (!partstat) throw new ImipReplyError('response', 'is not an answer');
  const organizerName = input.organizer.name ? cleanText(input.organizer.name, 200) : null;
  const attendeeName = input.attendee.name ? cleanText(input.attendee.name, 200) : null;
  const comment = input.comment ? cleanText(input.comment, TEXT_LIMITS.comment) : null;
  const summary = input.summary ? cleanText(input.summary, TEXT_LIMITS.summary) : null;
  const lines = [
    'BEGIN:VCALENDAR',
    `PRODID:${IMIP_PRODID}`,
    'VERSION:2.0',
    'METHOD:REPLY',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    ...(input.recurrenceId ? [recurrenceIdLine(input.recurrenceId)] : []),
    `SEQUENCE:${input.sequence}`,
    `DTSTAMP:${compact(input.dtstamp.toISOString())}`,
    ...(input.start ? [timeLine('DTSTART', input.start)] : []),
    ...(input.start && input.end ? [timeLine('DTEND', input.end)] : []),
    `ORGANIZER${organizerName ? `;CN=${quoteParam(organizerName)}` : ''}:mailto:${organizer}`,
    `ATTENDEE;PARTSTAT=${partstat}${attendeeName ? `;CN=${quoteParam(attendeeName)}` : ''}:mailto:${attendee}`,
    ...(summary ? [`SUMMARY:${escapeText(summary)}`] : []),
    ...(comment ? [`COMMENT:${escapeText(comment)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

/** The subject line clients use for a reply ("Accepted: …"). */
export function replySubject(response: RsvpResponse, summary: string | null): string {
  const verb =
    response === 'accepted' ? 'Accepted' : response === 'tentative' ? 'Tentative' : 'Declined';
  const title = summary ? cleanText(summary, 200)?.replace(/\n/g, ' ') : null;
  return title ? `${verb}: ${title}` : verb;
}
