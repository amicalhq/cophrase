// SPDX-License-Identifier: AGPL-3.0-only

// A parsed invitation written back out as a minimal, canonical VCALENDAR: what "Add to calendar"
// hands Google's `events.import` instead of the part's raw text. Every value is one this module
// read and checked (UID without controls, CAL-ADDRESSes through `calAddress`, TEXT escaped,
// parameters quoted, recurrence lines as re-serialized by the reader, times from their parsed
// form), so no reader can find an organizer, UID or event in it that ours did not.
import type { EventTime } from '@cophrase/contracts';
import { formatLocal, instantToZoned } from '../time/index.ts';
import { calAddress, type ParsedInvite } from './parse.ts';
import { ImipReplyError, escapeText, foldLine, quoteParam } from './reply.ts';

const PARTSTAT: Record<string, string> = {
  needsAction: 'NEEDS-ACTION',
  accepted: 'ACCEPTED',
  tentative: 'TENTATIVE',
  declined: 'DECLINED',
};

function compact(iso: string): string {
  return iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function timeLine(name: 'DTSTART' | 'DTEND', time: EventTime): string {
  if ('date' in time) return `${name};VALUE=DATE:${time.date.replace(/-/g, '')}`;
  if (!time.timeZone) return `${name}:${compact(new Date(time.instant).toISOString())}`;
  if (!/^[A-Za-z0-9/_+-]{1,64}$/.test(time.timeZone)) {
    throw new ImipReplyError(name, 'has an unexpected zone name');
  }
  const local = formatLocal(instantToZoned(new Date(time.instant), time.timeZone));
  return `${name};TZID=${time.timeZone}:${compact(local)}`;
}

function address(field: string, email: string): string {
  const checked = calAddress(`mailto:${email}`);
  if (!checked) throw new ImipReplyError(field, 'is not a plain email address');
  return checked;
}

/** C0 and C1 controls, DEL and the Unicode line and paragraph separators. */
function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

/** The invitation as a canonical REQUEST. Throws `ImipReplyError` on a value it cannot write. */
export function canonicalIcs(invite: ParsedInvite, dtstamp: Date): string {
  const { organizer: person, start, end } = invite;
  if (!person) throw new ImipReplyError('organizer', 'is missing');
  if (!start || !end) throw new ImipReplyError('DTSTART', 'is missing');
  if (invite.uid.length === 0 || invite.uid.length > 1000 || hasControl(invite.uid)) {
    throw new ImipReplyError('uid', 'cannot be written');
  }
  const organizer = address('organizer', person.email);
  const lines = [
    'BEGIN:VCALENDAR',
    'PRODID:-//CoPhrase//Calendar//EN',
    'VERSION:2.0',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${invite.uid}`,
    `SEQUENCE:${invite.sequence}`,
    `DTSTAMP:${compact(dtstamp.toISOString())}`,
    timeLine('DTSTART', start),
    timeLine('DTEND', end),
    ...(invite.summary ? [`SUMMARY:${escapeText(invite.summary)}`] : []),
    ...(invite.location ? [`LOCATION:${escapeText(invite.location)}`] : []),
    ...(invite.status === 'tentative' ? ['STATUS:TENTATIVE'] : []),
    `ORGANIZER${person.name ? `;CN=${quoteParam(person.name)}` : ''}:mailto:${organizer}`,
    ...invite.attendees.map((attendee) => {
      const params = [
        `PARTSTAT=${PARTSTAT[attendee.partstat] ?? 'NEEDS-ACTION'}`,
        ...(attendee.optional ? ['ROLE=OPT-PARTICIPANT'] : []),
        ...(attendee.resource ? ['CUTYPE=RESOURCE'] : []),
        ...(attendee.name ? [`CN=${quoteParam(attendee.name)}`] : []),
      ];
      return `ATTENDEE;${params.join(';')}:mailto:${address('attendee', attendee.email)}`;
    }),
    ...invite.recurrence,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}
