// SPDX-License-Identifier: AGPL-3.0-only

// The invitation reader and Google's import reader never name a different organizer or UID for
// one part: on a hostile corpus each either refuses or they agree. And what "Add to calendar"
// actually hands Google (the canonical form of our parse) reads back as exactly what we verified.
import { icsToGoogleEvent } from '@cophrase/mail-providers/google-calendar';
import { describe, expect, it } from 'vitest';
import { canonicalIcs, parseItip } from '../src/ics/index.ts';
import { resolveTimeZone } from '../src/time/index.ts';

const CRLF = '\r\n';
const resolveZone = (name: string) => resolveTimeZone(name);

function doc(eventLines: string[], before: string[] = []): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'METHOD:REQUEST',
    ...before,
    'BEGIN:VEVENT',
    ...eventLines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join(CRLF);
}

const BASE = [
  'DTSTAMP:20261104T120000Z',
  'DTSTART:20261110T150000Z',
  'DTEND:20261110T160000Z',
  'SUMMARY:Planning',
];

/** Hostile variants around ORGANIZER and UID (the fields verification and linking rely on). */
const CORPUS: Array<[string, string]> = [
  [
    'parameter without a value',
    doc([
      'ORGANIZER;X:mailto:boss@corp.example',
      'ORGANIZER:mailto:attacker@evil.example',
      'UID:u1',
      ...BASE,
    ]),
  ],
  [
    'star in a name',
    doc([
      'ORGANIZER*:mailto:boss@corp.example',
      'ORGANIZER:mailto:attacker@evil.example',
      'UID:u1',
      ...BASE,
    ]),
  ],
  [
    'UID with a parameter without a value',
    doc([
      'UID;X:real-uid@corp.example',
      'UID:attacker-uid',
      'ORGANIZER:mailto:a@evil.example',
      ...BASE,
    ]),
  ],
  ['scheme prefix before mailto', doc(['ORGANIZER:b:mailto:boss@corp.example', 'UID:u1', ...BASE])],
  [
    'unterminated quote',
    doc([
      'ORGANIZER;CN="Boss:mailto:boss@corp.example',
      'ORGANIZER:mailto:a@evil.example',
      'UID:u1',
      ...BASE,
    ]),
  ],
  [
    'quote in a plain parameter value',
    doc([
      'ORGANIZER;CN=a"b":mailto:boss@corp.example',
      'ORGANIZER:mailto:a@evil.example',
      'UID:u1',
      ...BASE,
    ]),
  ],
  [
    'control character in the value',
    doc([
      `ORGANIZER:mailto:boss@corp.example${String.fromCharCode(1)}`,
      'ORGANIZER:mailto:a@evil.example',
      'UID:u1',
      ...BASE,
    ]),
  ],
  [
    'lone CR inside a line',
    doc(['ORGANIZER:mailto:a@evil.example\rORGANIZER:mailto:boss@corp.example', 'UID:u1', ...BASE]),
  ],
  [
    'continuation after an empty line',
    doc(['UID:u1', '', ' -suffix', 'ORGANIZER:mailto:a@evil.example', ...BASE]),
  ],
  ['folded organizer', doc(['ORGANIZER:mailto:a@ev', ' il.example', 'UID:u1', ...BASE])],
  [
    'organizer in a nested alarm only',
    doc(['UID:u1', ...BASE, 'BEGIN:VALARM', 'ORGANIZER:mailto:boss@corp.example', 'END:VALARM']),
  ],
  [
    'percent-encoded address',
    doc(['ORGANIZER:mailto:boss%40corp.example@evil.example', 'UID:u1', ...BASE]),
  ],
  [
    'uppercase scheme and spaces',
    doc(['ORGANIZER:  MAILTO:Boss@Corp.Example  ', 'UID: u1 ', ...BASE]),
  ],
  ['repeated parameter', doc(['ORGANIZER;CN=One;CN=Two:mailto:a@evil.example', 'UID:u1', ...BASE])],
  [
    'property name with an underscore',
    doc([
      'ORGANIZER_X:mailto:boss@corp.example',
      'ORGANIZER:mailto:a@evil.example',
      'UID:u1',
      ...BASE,
    ]),
  ],
];

function google(ics: string): { uid: string; organizer: string | null } | null {
  try {
    const event = icsToGoogleEvent(ics, { resolveZone });
    return { uid: event.iCalUID!, organizer: event.organizer?.email?.toLowerCase() ?? null };
  } catch {
    return null;
  }
}

describe('reader differential', () => {
  for (const [name, ics] of CORPUS) {
    it(`agrees or refuses: ${name}`, () => {
      const ours = parseItip(ics, { expectedMethod: 'REQUEST' });
      const theirs = google(ics);
      expect(!ours.ok || theirs === null || theirs.uid === ours.invite.uid).toBe(true);
      expect(
        !ours.ok || theirs === null || theirs.organizer === (ours.invite.organizer?.email ?? null),
      ).toBe(true);
    });
  }

  it('reads the reproduced attack as the attacker on both sides', () => {
    const ics = CORPUS[0]![1];
    const ours = parseItip(ics, { expectedMethod: 'REQUEST' });
    expect(ours.ok && ours.invite.organizer?.email).toBe('attacker@evil.example');
    expect(google(ics)?.organizer).toBe('attacker@evil.example');
  });

  it('refuses a scheme-prefixed organizer on both sides', () => {
    const ics = CORPUS[3]![1];
    const ours = parseItip(ics, { expectedMethod: 'REQUEST' });
    expect(ours.ok && ours.invite.organizer).toBeNull();
    expect(google(ics)?.organizer).toBeNull();
  });
});

describe('canonicalIcs', () => {
  it('reads back on Google’s side as exactly what was parsed, for every accepted corpus part', () => {
    for (const [, ics] of CORPUS) {
      const ours = parseItip(ics, { expectedMethod: 'REQUEST' });
      if (!ours.ok || !ours.invite.organizer) continue;
      const canonical = canonicalIcs(ours.invite, new Date('2026-11-04T12:00:00Z'));
      expect(google(canonical)).toEqual({
        uid: ours.invite.uid,
        organizer: ours.invite.organizer.email,
      });
      const again = parseItip(canonical, { expectedMethod: 'REQUEST' });
      expect(again.ok && again.invite.uid).toBe(ours.invite.uid);
    }
  });

  it('keeps times, attendees and recurrence', () => {
    const parsed = parseItip(
      doc([
        'UID:series@example.com',
        'SEQUENCE:3',
        'DTSTAMP:20261104T120000Z',
        'DTSTART;TZID=America/New_York:20261110T090000',
        'DTEND;TZID=America/New_York:20261110T100000',
        'SUMMARY:Weekly\\, sync',
        'RRULE:FREQ=WEEKLY;COUNT=5',
        'ORGANIZER;CN=Olga:mailto:olga@example.com',
        'ATTENDEE;PARTSTAT=ACCEPTED;ROLE=OPT-PARTICIPANT:mailto:me@example.org',
      ]),
    );
    if (!parsed.ok) throw new Error(parsed.reason);
    const event = icsToGoogleEvent(canonicalIcs(parsed.invite, new Date()), { resolveZone });
    expect(event).toMatchObject({
      iCalUID: 'series@example.com',
      sequence: 3,
      summary: 'Weekly, sync',
      start: { dateTime: '2026-11-10T09:00:00', timeZone: 'America/New_York' },
      end: { dateTime: '2026-11-10T10:00:00', timeZone: 'America/New_York' },
      recurrence: ['RRULE:FREQ=WEEKLY;COUNT=5'],
      organizer: { email: 'olga@example.com', displayName: 'Olga' },
      attendees: [{ email: 'me@example.org', responseStatus: 'accepted', optional: true }],
    });
  });
});
