// SPDX-License-Identifier: AGPL-3.0-only

// The iMIP REPLY builder: exact content, and no input (from the invite or the user) can add a
// line, a parameter or a property.
import { describe, expect, it } from 'vitest';
import {
  ImipReplyError,
  buildImipReply,
  foldLine,
  lex,
  parseItip,
  replySubject,
  type ImipReplyInput,
} from '../src/ics/index.ts';

const ch = (code: number) => String.fromCharCode(code);
const NEL = ch(0x85);
const LS = ch(0x2028);
const LINE_BREAKS = new RegExp(`[\\r\\n${NEL}${LS}${ch(0x2029)}]`);

const base: ImipReplyInput = {
  uid: 'uid-1@example.com',
  sequence: 3,
  recurrenceId: null,
  organizer: { email: 'olga@example.com', name: 'Olga' },
  attendee: { email: 'me@example.org', name: 'Me Myself' },
  response: 'accepted',
  dtstamp: new Date('2026-11-04T12:34:56.789Z'),
};

/** The unfolded property names of the reply's VEVENT. */
function eventProperties(content: string): string[] {
  const lexed = lex(content);
  if (!lexed.ok) throw new Error(lexed.reason);
  return lexed.calendar.components[0]!.properties.map((p) => p.name);
}

describe('buildImipReply', () => {
  it('writes one ATTENDEE with PARTSTAT and the invite UID, SEQUENCE and a new DTSTAMP', () => {
    const content = buildImipReply({ ...base, summary: 'Planning' });
    expect(content).toBe(
      [
        'BEGIN:VCALENDAR',
        'PRODID:-//CoPhrase//Calendar//EN',
        'VERSION:2.0',
        'METHOD:REPLY',
        'BEGIN:VEVENT',
        'UID:uid-1@example.com',
        'SEQUENCE:3',
        'DTSTAMP:20261104T123456Z',
        'ORGANIZER;CN="Olga":mailto:olga@example.com',
        'ATTENDEE;PARTSTAT=ACCEPTED;CN="Me Myself":mailto:me@example.org',
        'SUMMARY:Planning',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    );
    // It reads back as a REPLY through our own reader.
    const parsed = parseItip(content, { expectedMethod: 'REPLY' });
    expect(parsed.ok && parsed.invite.attendees).toEqual([
      {
        email: 'me@example.org',
        name: 'Me Myself',
        partstat: 'accepted',
        optional: false,
        resource: false,
      },
    ]);
  });

  it('writes RECURRENCE-ID from its parsed form, dates and instants', () => {
    expect(
      buildImipReply({ ...base, recurrenceId: { instant: '2026-11-17T14:00:00.000Z' } }),
    ).toContain('\r\nRECURRENCE-ID:20261117T140000Z\r\n');
    expect(buildImipReply({ ...base, recurrenceId: { date: '2026-11-17' } })).toContain(
      '\r\nRECURRENCE-ID;VALUE=DATE:20261117\r\n',
    );
    expect(() => buildImipReply({ ...base, recurrenceId: { date: '2026-11-17\r\nX:1' } })).toThrow(
      ImipReplyError,
    );
  });

  it("echoes the invitation's DTSTART and DTEND (Google ignores a reply without them)", () => {
    const timed = buildImipReply({
      ...base,
      start: { instant: '2026-12-03T18:00:00.000Z', timeZone: 'America/Vancouver' },
      end: { instant: '2026-12-03T18:30:00.000Z', timeZone: 'America/Vancouver' },
    });
    expect(timed).toContain('\r\nDTSTART:20261203T180000Z\r\nDTEND:20261203T183000Z\r\n');
    const allDay = buildImipReply({
      ...base,
      start: { date: '2026-12-03' },
      end: { date: '2026-12-04' },
    });
    expect(allDay).toContain('\r\nDTSTART;VALUE=DATE:20261203\r\nDTEND;VALUE=DATE:20261204\r\n');
    expect(buildImipReply(base)).not.toContain('DTSTART');
    expect(() =>
      buildImipReply({ ...base, start: { date: '2026-12-03\r\nX:1' }, end: null }),
    ).toThrow(ImipReplyError);
  });

  it('maps tentative and declined', () => {
    expect(buildImipReply({ ...base, response: 'tentative' })).toContain('PARTSTAT=TENTATIVE');
    expect(buildImipReply({ ...base, response: 'declined' })).toContain('PARTSTAT=DECLINED');
  });

  describe('CRLF and parameter injection', () => {
    const injections = [
      'x\r\nATTENDEE:mailto:victim@example.com',
      'x\nMETHOD:CANCEL',
      'x\rEND:VEVENT',
      'x";PARTSTAT=DECLINED;X="',
      'x:mailto:evil@example.com',
      `x${NEL}NEL`,
      `x${LS}LS`,
    ];

    it('refuses a UID with a line break or control character', () => {
      for (const value of injections.slice(0, 3)) {
        expect(() => buildImipReply({ ...base, uid: value })).toThrow(ImipReplyError);
      }
      expect(() => buildImipReply({ ...base, uid: `x${NEL}y` })).toThrow(ImipReplyError);
      expect(() => buildImipReply({ ...base, uid: '' })).toThrow(ImipReplyError);
    });

    it('refuses addresses that are not one plain address', () => {
      for (const email of [
        'me@example.org\r\nATTENDEE:mailto:x@example.com',
        'me@example.org;PARTSTAT=DECLINED',
        '"me"@example.org',
        'me@example.org,other@example.org',
        'me@example.org:mailto:x@example.com',
        'not-an-address',
      ]) {
        expect(() => buildImipReply({ ...base, attendee: { email, name: null } })).toThrow(
          ImipReplyError,
        );
        expect(() => buildImipReply({ ...base, organizer: { email, name: null } })).toThrow(
          ImipReplyError,
        );
      }
    });

    it('keeps names, comments and summaries inside their own value', () => {
      for (const value of injections) {
        const content = buildImipReply({
          ...base,
          attendee: { email: 'me@example.org', name: value },
          organizer: { email: 'olga@example.com', name: value },
          comment: value,
          summary: value,
        });
        // Every physical line ends with CRLF and continuation lines start with a space.
        const physical = content.slice(0, -2).split('\r\n');
        for (const line of physical) {
          expect(line).not.toMatch(LINE_BREAKS);
        }
        expect(content.match(/\r\nATTENDEE/g)).toHaveLength(1);
        expect(content.match(/\r\nMETHOD:/g)).toHaveLength(1);
        // A smuggled address only ever appears escaped inside a TEXT value.
        expect(content).not.toMatch(/\r\n[A-Z-]*[;:]?mailto:victim/);
        expect(eventProperties(content)).toEqual([
          'UID',
          'SEQUENCE',
          'DTSTAMP',
          'ORGANIZER',
          'ATTENDEE',
          'SUMMARY',
          'COMMENT',
        ]);
        const parsed = parseItip(content, { expectedMethod: 'REPLY' });
        expect(parsed.ok).toBe(true);
        expect(parsed.ok && parsed.invite.attendees).toEqual([
          expect.objectContaining({ email: 'me@example.org', partstat: 'accepted' }),
        ]);
      }
    });

    it('escapes TEXT and quotes parameters', () => {
      const content = buildImipReply({
        ...base,
        attendee: { email: 'me@example.org', name: 'A "B" ^C' },
        comment: 'Yes; see you, back\\slash\nnext line',
      });
      expect(content).toContain(`CN="A ^'B^' ^^C"`);
      expect(content).toContain('COMMENT:Yes\\; see you\\, back\\\\slash\\nnext line');
    });
  });

  it('refuses a bad SEQUENCE or DTSTAMP', () => {
    expect(() => buildImipReply({ ...base, sequence: -1 })).toThrow(ImipReplyError);
    expect(() => buildImipReply({ ...base, sequence: 1.5 })).toThrow(ImipReplyError);
    expect(() => buildImipReply({ ...base, dtstamp: new Date('nope') })).toThrow(ImipReplyError);
  });
});

describe('foldLine', () => {
  it('folds at 75 octets without splitting UTF-8 sequences', () => {
    const line = `SUMMARY:${ch(0x20ac).repeat(60)}`;
    const folded = foldLine(line).split('\r\n');
    expect(folded.length).toBeGreaterThan(1);
    for (const part of folded) expect(Buffer.byteLength(part)).toBeLessThanOrEqual(75);
    expect(folded.map((p, i) => (i === 0 ? p : p.slice(1))).join('')).toBe(line);
  });
});

describe('replySubject', () => {
  it('names the answer and the event on one line', () => {
    expect(replySubject('accepted', 'Planning')).toBe('Accepted: Planning');
    expect(replySubject('declined', 'A\nB')).toBe('Declined: A B');
    expect(replySubject('tentative', null)).toBe('Tentative');
  });
});
