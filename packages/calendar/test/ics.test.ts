// SPDX-License-Identifier: AGPL-3.0-only

// The iTIP reader on untrusted input: real-world shapes (Google, Outlook), the hard limits, and a
// malformed corpus that must come back as refusals, never exceptions or hangs.
import { describe, expect, it } from 'vitest';
import { ICS_LIMITS, parseItip, type ParseResult } from '../src/ics/index.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;

const CRLF = '\r\n';
const ch = (code: number) => String.fromCharCode(code);

function ics(lines: string[], method = 'REQUEST'): string {
  return [
    'BEGIN:VCALENDAR',
    'PRODID:-//Test//EN',
    'VERSION:2.0',
    `METHOD:${method}`,
    ...lines,
    'END:VCALENDAR',
    '',
  ].join(CRLF);
}

function event(extra: string[] = [], uid = 'uid-1@example.com'): string[] {
  return [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    'DTSTAMP:20261104T120000Z',
    'SEQUENCE:2',
    'DTSTART;TZID=America/New_York:20261110T090000',
    'DTEND;TZID=America/New_York:20261110T100000',
    'SUMMARY:Planning\\, Q1 \\; review',
    'LOCATION:Room 4',
    'ORGANIZER;CN="Olga Organizer":mailto:Olga@Example.com',
    'ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:me@example.org',
    'ATTENDEE;CN=Room;CUTYPE=ROOM;PARTSTAT=ACCEPTED:mailto:room@example.com',
    'ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:opt@example.net',
    ...extra,
    'END:VEVENT',
  ];
}

function ok(result: ParseResult) {
  if (!result.ok) throw new Error(`expected a parse, got ${result.reason}`);
  return result.invite;
}

describe('parseItip: valid invitations', () => {
  it('reads a REQUEST with zoned times, organizer, attendees and TEXT escapes', () => {
    const invite = ok(parseItip(ics(event())));
    expect(invite).toMatchObject({
      method: 'REQUEST',
      uid: 'uid-1@example.com',
      sequence: 2,
      dtstamp: '2026-11-04T12:00:00.000Z',
      recurrenceId: null,
      organizer: { email: 'olga@example.com', name: 'Olga Organizer', sentBy: null },
      summary: 'Planning, Q1 ; review',
      location: 'Room 4',
      start: { instant: '2026-11-10T14:00:00.000Z', timeZone: 'America/New_York' },
      end: { instant: '2026-11-10T15:00:00.000Z', timeZone: 'America/New_York' },
      overrides: 0,
    });
    expect(invite.attendees).toEqual([
      {
        email: 'me@example.org',
        name: 'Me',
        partstat: 'needsAction',
        optional: false,
        resource: false,
      },
      {
        email: 'room@example.com',
        name: 'Room',
        partstat: 'accepted',
        optional: false,
        resource: true,
      },
      {
        email: 'opt@example.net',
        name: null,
        partstat: 'tentative',
        optional: true,
        resource: false,
      },
    ]);
  });

  it('reads Outlook-style Windows zone names, folded lines and a bare-LF part', () => {
    const lines = event([
      'DESCRIPTION:A long description that Outlook folds across several physical lines so th',
      ' at the reader has to unfold it before it can be read',
    ]).map((line) =>
      line.startsWith('DTSTART')
        ? 'DTSTART;TZID="W. Europe Standard Time":20261110T090000'
        : line.startsWith('DTEND')
          ? 'DTEND;TZID="W. Europe Standard Time":20261110T093000'
          : line,
    );
    const invite = ok(parseItip(ics(lines).replace(/\r\n/g, '\n')));
    expect(invite.start).toEqual({
      instant: '2026-11-10T08:00:00.000Z',
      timeZone: 'Europe/Berlin',
    });
    expect(invite.end).toEqual({ instant: '2026-11-10T08:30:00.000Z', timeZone: 'Europe/Berlin' });
  });

  it('reads all-day events, DURATION, UTC times and a missing DTEND', () => {
    const allDay = ok(
      parseItip(
        ics(
          event(['DTSTART;VALUE=DATE:20261110']).filter(
            (l) => !l.startsWith('DTSTART;TZID') && !l.startsWith('DTEND'),
          ),
        ),
      ),
    );
    expect(allDay.start).toEqual({ date: '2026-11-10' });
    expect(allDay.end).toEqual({ date: '2026-11-11' });
    const timed = ok(
      parseItip(
        ics(
          event(['DTSTART:20261110T090000Z', 'DURATION:PT1H30M']).filter(
            (l) => !l.startsWith('DTSTART;TZID') && !l.startsWith('DTEND'),
          ),
        ),
      ),
    );
    expect(timed.start).toEqual({ instant: '2026-11-10T09:00:00.000Z', timeZone: null });
    expect(timed.end).toEqual({ instant: '2026-11-10T10:30:00.000Z', timeZone: null });
  });

  it('reads CANCEL, REPLY, a RECURRENCE-ID occurrence and an updated SEQUENCE', () => {
    const cancel = ok(parseItip(ics(event(['STATUS:CANCELLED']), 'CANCEL')));
    expect(cancel).toMatchObject({ method: 'CANCEL', status: 'cancelled' });
    const reply = ok(parseItip(ics(event(), 'REPLY')));
    expect(reply.method).toBe('REPLY');
    const occurrence = ok(
      parseItip(ics(event(['RECURRENCE-ID;TZID=America/New_York:20261117T090000']))),
    );
    expect(occurrence.recurrenceId).toEqual({ instant: '2026-11-17T14:00:00.000Z' });
    const dated = ok(parseItip(ics(event(['RECURRENCE-ID;VALUE=DATE:20261117']))));
    expect(dated.recurrenceId).toEqual({ date: '2026-11-17' });
  });

  it('takes the series VEVENT as the main one and counts overrides', () => {
    const master = event(['RRULE:FREQ=WEEKLY;COUNT=10']);
    const override = event(['RECURRENCE-ID;TZID=America/New_York:20261117T090000']);
    const invite = ok(parseItip(ics([...override, ...master])));
    expect(invite.recurrenceId).toBeNull();
    expect(invite.recurrence).toEqual(['RRULE:FREQ=WEEKLY;COUNT=10']);
    expect(invite.overrides).toBe(1);
  });

  it('keeps names, summaries and locations on one line (they reach headers)', () => {
    const invite = ok(
      parseItip(
        ics(
          event([]).map((line) =>
            line.startsWith('ORGANIZER')
              ? 'ORGANIZER;CN="Olga^nBcc: victim@example.com\tX":mailto:olga@example.com'
              : line.startsWith('SUMMARY')
                ? 'SUMMARY:Line one\\nLine two\\n\\nthree'
                : line.startsWith('LOCATION')
                  ? 'LOCATION:Room\\n4'
                  : line,
          ),
        ),
      ),
    );
    expect(invite.organizer?.name).toBe('Olga Bcc: victim@example.com X');
    expect(invite.summary).toBe('Line one Line two three');
    expect(invite.location).toBe('Room 4');
  });

  it('decodes RFC 6868 caret escapes in CN and strips bidi overrides from text', () => {
    const invite = ok(
      parseItip(
        ics(
          event([]).map((line) =>
            line.startsWith('ORGANIZER')
              ? `ORGANIZER;CN="Olga ^'O^' ^^":mailto:olga@example.com`
              : line.startsWith('SUMMARY')
                ? `SUMMARY:Pay ${ch(0x202e)}exe.evil${ch(0x202c)} now${ch(0x200b)}`
                : line,
          ),
        ),
      ),
    );
    expect(invite.organizer?.name).toBe('Olga "O" ^');
    expect(invite.summary).toBe('Pay exe.evil now');
  });

  it('ignores ATTACH, URL, IMAGE and CONFERENCE (nothing to fetch is kept)', () => {
    const invite = ok(
      parseItip(
        ics(
          event([
            'ATTACH:https://attacker.example/payload.exe',
            'URL:https://attacker.example/track',
            'IMAGE;VALUE=URI:https://attacker.example/pixel.png',
            'CONFERENCE;VALUE=URI:https://attacker.example/join',
          ]),
        ),
      ),
    );
    expect(JSON.stringify(invite)).not.toContain('attacker.example');
  });
});

describe('parseItip: limits', () => {
  it('refuses a part over 256 KB before reading it', () => {
    const padding = Array.from({ length: 4000 }, (_, i) => `X-PAD-${i}:${'a'.repeat(70)}`);
    const big = ics(event(padding));
    expect(Buffer.byteLength(big)).toBeGreaterThan(ICS_LIMITS.maxBytes);
    expect(parseItip(big)).toEqual({ ok: false, reason: 'too_large' });
    expect(parseItip(new TextEncoder().encode(big))).toEqual({ ok: false, reason: 'too_large' });
    // Multi-byte characters count as bytes, not code units.
    const wide = ics(event([`X-WIDE:${'€'.repeat(90_000)}`]));
    expect(wide.length).toBeLessThan(ICS_LIMITS.maxBytes);
    expect(parseItip(wide).ok).toBe(false);
  });

  it('refuses more than 50 components', () => {
    const alarms = Array.from({ length: 60 }, () => [
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'END:VALARM',
    ]).flat();
    expect(parseItip(ics(event(alarms)))).toEqual({ ok: false, reason: 'too_many_components' });
  });

  it('refuses deep nesting without recursion', () => {
    const open = Array.from({ length: 10 }, (_, i) => `BEGIN:X-N${i}`);
    const close = Array.from({ length: 10 }, (_, i) => `END:X-N${9 - i}`);
    expect(parseItip(ics([...open, ...close]))).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('refuses more than 500 attendees', () => {
    const attendees = Array.from(
      { length: 501 },
      (_, i) => `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:a${i}@example.com`,
    );
    expect(parseItip(ics(event(attendees)))).toEqual({ ok: false, reason: 'too_many_attendees' });
  });

  it('refuses an unfolded line over the line limit, even when built from many folds', () => {
    const folds = Array.from({ length: 300 }, () => ` ${'b'.repeat(70)}`);
    const lines = event([`DESCRIPTION:${'a'.repeat(60)}`, ...folds]);
    expect(parseItip(ics(lines))).toEqual({ ok: false, reason: 'line_too_long' });
  });

  it('refuses too many content lines', () => {
    const many = Array.from({ length: ICS_LIMITS.maxProperties + 10 }, () => 'X-A:1');
    expect(parseItip(ics(event(many)))).toEqual({ ok: false, reason: 'too_many_properties' });
  });

  it('keeps huge RRULE counts as text and never expands them', () => {
    const started = performance.now();
    const invite = ok(
      parseItip(ics(event(['RRULE:FREQ=SECONDLY;COUNT=2000000000', 'RDATE:20261111T090000Z']))),
    );
    expect(performance.now() - started).toBeLessThan(500 * TIMING_SCALE);
    expect(invite.recurrence).toEqual([
      'RRULE:FREQ=SECONDLY;COUNT=2000000000',
      'RDATE:20261111T090000Z',
    ]);
    const lines = Array.from({ length: 100 }, () => 'RRULE:FREQ=DAILY');
    expect(ok(parseItip(ics(event(lines)))).recurrence).toHaveLength(20);
  });

  it('caps text fields and rejects out-of-range DURATION', () => {
    const invite = ok(
      parseItip(
        ics(
          event([`X-NOTE:1`]).map((l) =>
            l.startsWith('SUMMARY') ? `SUMMARY:${'s'.repeat(5000)}` : l,
          ),
        ),
      ),
    );
    expect(invite.summary).toHaveLength(1024);
    const long = ok(
      parseItip(
        ics(
          event(['DTSTART:20261110T090000Z', 'DURATION:P999999W']).filter(
            (l) => !l.startsWith('DTSTART;TZID') && !l.startsWith('DTEND'),
          ),
        ),
      ),
    );
    expect(long.end).toEqual(long.start);
  });
});

describe('parseItip: malformed and hostile input', () => {
  const corpus: Array<[string, string | Uint8Array]> = [
    ['empty', ''],
    ['not a calendar', 'BEGIN:VCARD\r\nEND:VCARD\r\n'],
    ['no END', 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:x\r\n'],
    ['mismatched END', ics(['BEGIN:VEVENT', 'UID:x', 'END:VTODO'])],
    ['continuation first', ' folded\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'],
    ['NUL byte', ics(event(['X-A:a\u0000b']))],
    ['binary', new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x42])],
    ['property before calendar', 'UID:x\r\nBEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'],
    ['no method', ics(event()).replace('METHOD:REQUEST\r\n', '')],
    ['unknown method', ics(event(), 'DESTROY')],
    ['no event', ics([])],
    ['no UID', ics(event()).replace('UID:uid-1@example.com\r\n', '')],
    ['mixed UID', ics([...event(), ...event([], 'other@example.com')])],
    ['bad RECURRENCE-ID', ics(event(['RECURRENCE-ID:yesterday']))],
    ['many malformed lines', ics(event(Array.from({ length: 30 }, () => '::::')))],
    ['component name injection', ics(['BEGIN:VEVENT\u0007', 'END:VEVENT'])],
    ['oversized UID', ics(event([], 'u'.repeat(2000)))],
  ];
  for (const [name, input] of corpus) {
    it(`refuses ${name} without throwing`, () => {
      const result = parseItip(input);
      expect(result.ok).toBe(false);
    });
  }

  it('drops attendees and organizers that are not plain mailto addresses', () => {
    const invite = ok(
      parseItip(
        ics(
          event([
            'ATTENDEE:https://attacker.example/x',
            'ATTENDEE:mailto:two@example.com, three@example.com',
            'ATTENDEE:mailto:"quoted"@example.com',
            'ATTENDEE:mailto:x@example.com%0d%0aBCC:victim@example.com',
            'ATTENDEE:mailto:pay%01pal@example.com',
            `ATTENDEE:mailto:pay${ch(0x202e)}pal@example.com`,
            `ATTENDEE:mailto:pay${ch(0x200b)}pal@example.com`,
            `ATTENDEE:mailto:p${ch(0x430)}ypal@example.com`,
            'ATTENDEE:mailto:.dot@example.com',
            'ATTENDEE:mailto:nodomain@example',
            'ATTENDEE;CN="unterminated:mailto:quote@example.com',
          ]).map((l) =>
            l.startsWith('ORGANIZER') ? 'ORGANIZER:mailto:bad address@example.com' : l,
          ),
        ),
      ),
    );
    expect(invite.organizer).toBeNull();
    // Percent escapes are never decoded: `%01` stays three printable characters.
    expect(invite.attendees.map((a) => a.email)).toEqual([
      'me@example.org',
      'room@example.com',
      'opt@example.net',
      'pay%01pal@example.com',
    ]);
  });

  it('skips a property whose value carries a control character (no smuggled line breaks)', () => {
    const invite = ok(
      parseItip(
        ics(event(['X-A:ok']).map((l) => (l.startsWith('SUMMARY') ? 'SUMMARY:a\u000bb' : l))),
      ),
    );
    expect(invite.summary).toBeNull();
  });

  it('refuses a METHOD that differs from the Content-Type method', () => {
    expect(parseItip(ics(event(), 'CANCEL'), { expectedMethod: 'REQUEST' })).toEqual({
      ok: false,
      reason: 'method_mismatch',
    });
  });

  it('leaves times null for an unknown zone instead of guessing', () => {
    const invite = ok(
      parseItip(
        ics(
          event().map((l) =>
            l.startsWith('DTSTART')
              ? 'DTSTART;TZID=Mars/Olympus:20261110T090000'
              : l.startsWith('DTEND')
                ? 'DTEND;TZID=Mars/Olympus:20261110T100000'
                : l,
          ),
        ),
      ),
    );
    expect(invite).toMatchObject({ start: null, end: null, unknownTimeZone: true });
  });

  it('survives a seeded fuzz of mutations without throwing', () => {
    let seed = 42;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const base = ics(event(['RRULE:FREQ=WEEKLY', 'RECURRENCE-ID:20261117T140000Z']));
    const alphabet = [
      '\r\n',
      '\n ',
      ':',
      ';',
      '"',
      ',',
      '\\',
      '^',
      '=',
      'BEGIN:',
      'END:',
      '\u0000',
      'é',
      'Z',
    ];
    for (let round = 0; round < 500; round += 1) {
      let text = base;
      const edits = 1 + Math.floor(random() * 8);
      for (let e = 0; e < edits; e += 1) {
        const at = Math.floor(random() * text.length);
        const kind = random();
        if (kind < 0.4)
          text =
            text.slice(0, at) + alphabet[Math.floor(random() * alphabet.length)] + text.slice(at);
        else if (kind < 0.7)
          text = text.slice(0, at) + text.slice(at + 1 + Math.floor(random() * 10));
        else text = text.slice(0, at) + text.slice(at, at + 40) + text.slice(at);
      }
      expect(() => parseItip(text)).not.toThrow();
    }
  });
});
