// SPDX-License-Identifier: AGPL-3.0-only

// Recurrence examples from RFC 5545 section 3.8.5.3, all with DTSTART;TZID=America/New_York.
// `expected` lists wall-clock starts in New York (`YYYY-MM-DDTHH:MM`); `total` is the full count
// for bounded rules whose list is abbreviated.

export interface RfcExample {
  readonly name: string;
  readonly dtstart: string;
  readonly lines: readonly string[];
  /** The window to expand, as wall-clock dates in New York (end exclusive). */
  readonly window: readonly [string, string];
  readonly expected?: readonly string[];
  readonly total?: number;
  readonly first?: readonly string[];
  readonly last?: string;
}

export const RFC5545_EXAMPLES: readonly RfcExample[] = [
  {
    name: 'Daily for 10 occurrences',
    dtstart: '1997-09-02T09:00',
    lines: ['RRULE:FREQ=DAILY;COUNT=10'],
    window: ['1997-09-01', '1998-01-01'],
    expected: [
      '1997-09-02T09:00',
      '1997-09-03T09:00',
      '1997-09-04T09:00',
      '1997-09-05T09:00',
      '1997-09-06T09:00',
      '1997-09-07T09:00',
      '1997-09-08T09:00',
      '1997-09-09T09:00',
      '1997-09-10T09:00',
      '1997-09-11T09:00',
    ],
  },
  {
    name: 'Daily until December 24, 1997',
    dtstart: '1997-09-02T09:00',
    lines: ['RRULE:FREQ=DAILY;UNTIL=19971224T000000Z'],
    window: ['1997-09-01', '1998-01-01'],
    total: 113,
    first: ['1997-09-02T09:00', '1997-09-03T09:00'],
    last: '1997-12-23T09:00',
  },
  {
    name: 'Every 10 days, 5 occurrences',
    dtstart: '1997-09-02T09:00',
    lines: ['RRULE:FREQ=DAILY;INTERVAL=10;COUNT=5'],
    window: ['1997-09-01', '1998-01-01'],
    expected: [
      '1997-09-02T09:00',
      '1997-09-12T09:00',
      '1997-09-22T09:00',
      '1997-10-02T09:00',
      '1997-10-12T09:00',
    ],
  },
  {
    name: 'Every day in January, for 3 years',
    dtstart: '1998-01-01T09:00',
    lines: ['RRULE:FREQ=YEARLY;UNTIL=20000131T140000Z;BYMONTH=1;BYDAY=SU,MO,TU,WE,TH,FR,SA'],
    window: ['1997-12-01', '2001-01-01'],
    total: 93,
    first: ['1998-01-01T09:00', '1998-01-02T09:00'],
    last: '2000-01-31T09:00',
  },
  {
    name: 'Weekly for 10 occurrences',
    dtstart: '1997-09-02T09:00',
    lines: ['RRULE:FREQ=WEEKLY;COUNT=10'],
    window: ['1997-09-01', '1998-01-01'],
    expected: [
      '1997-09-02T09:00',
      '1997-09-09T09:00',
      '1997-09-16T09:00',
      '1997-09-23T09:00',
      '1997-09-30T09:00',
      '1997-10-07T09:00',
      '1997-10-14T09:00',
      '1997-10-21T09:00',
      '1997-10-28T09:00',
      '1997-11-04T09:00',
    ],
  },
  {
    name: 'Weekly on Tuesday and Thursday for five weeks',
    dtstart: '1997-09-02T09:00',
    lines: ['RRULE:FREQ=WEEKLY;UNTIL=19971007T000000Z;WKST=SU;BYDAY=TU,TH'],
    window: ['1997-09-01', '1998-01-01'],
    expected: [
      '1997-09-02T09:00',
      '1997-09-04T09:00',
      '1997-09-09T09:00',
      '1997-09-11T09:00',
      '1997-09-16T09:00',
      '1997-09-18T09:00',
      '1997-09-23T09:00',
      '1997-09-25T09:00',
      '1997-09-30T09:00',
      '1997-10-02T09:00',
    ],
  },
  {
    name: 'Every other week on Monday, Wednesday and Friday until December 24, 1997',
    dtstart: '1997-09-01T09:00',
    lines: ['RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=19971224T000000Z;WKST=SU;BYDAY=MO,WE,FR'],
    window: ['1997-09-01', '1998-01-01'],
    total: 25,
    first: ['1997-09-01T09:00', '1997-09-03T09:00', '1997-09-05T09:00', '1997-09-15T09:00'],
    last: '1997-12-22T09:00',
  },
  {
    name: 'Monthly on the first Friday for 10 occurrences',
    dtstart: '1997-09-05T09:00',
    lines: ['RRULE:FREQ=MONTHLY;COUNT=10;BYDAY=1FR'],
    window: ['1997-09-01', '1999-01-01'],
    expected: [
      '1997-09-05T09:00',
      '1997-10-03T09:00',
      '1997-11-07T09:00',
      '1997-12-05T09:00',
      '1998-01-02T09:00',
      '1998-02-06T09:00',
      '1998-03-06T09:00',
      '1998-04-03T09:00',
      '1998-05-01T09:00',
      '1998-06-05T09:00',
    ],
  },
  {
    name: 'Every other month on the first and last Sunday for 10 occurrences',
    dtstart: '1997-09-07T09:00',
    lines: ['RRULE:FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1SU,-1SU'],
    window: ['1997-09-01', '1999-01-01'],
    expected: [
      '1997-09-07T09:00',
      '1997-09-28T09:00',
      '1997-11-02T09:00',
      '1997-11-30T09:00',
      '1998-01-04T09:00',
      '1998-01-25T09:00',
      '1998-03-01T09:00',
      '1998-03-29T09:00',
      '1998-05-03T09:00',
      '1998-05-31T09:00',
    ],
  },
  {
    name: 'Monthly on the third-to-the-last day of the month',
    dtstart: '1997-09-28T09:00',
    lines: ['RRULE:FREQ=MONTHLY;BYMONTHDAY=-3'],
    window: ['1997-09-01', '1998-03-01'],
    expected: [
      '1997-09-28T09:00',
      '1997-10-29T09:00',
      '1997-11-28T09:00',
      '1997-12-29T09:00',
      '1998-01-29T09:00',
      '1998-02-26T09:00',
    ],
  },
  {
    name: 'Every Friday the 13th (DTSTART excluded)',
    dtstart: '1997-09-02T09:00',
    lines: [
      'EXDATE;TZID=America/New_York:19970902T090000',
      'RRULE:FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13',
    ],
    window: ['1997-09-01', '2000-12-31'],
    expected: [
      '1998-02-13T09:00',
      '1998-03-13T09:00',
      '1998-11-13T09:00',
      '1999-08-13T09:00',
      '2000-10-13T09:00',
    ],
  },
  {
    name: 'Third instance of Tuesday, Wednesday or Thursday, for the next 3 months',
    dtstart: '1997-09-04T09:00',
    lines: ['RRULE:FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3'],
    window: ['1997-09-01', '1998-03-01'],
    expected: ['1997-09-04T09:00', '1997-10-07T09:00', '1997-11-06T09:00'],
  },
  {
    name: 'Second-to-last weekday of the month',
    dtstart: '1997-09-29T09:00',
    lines: ['RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2'],
    window: ['1997-09-01', '1998-04-01'],
    expected: [
      '1997-09-29T09:00',
      '1997-10-30T09:00',
      '1997-11-27T09:00',
      '1997-12-30T09:00',
      '1998-01-29T09:00',
      '1998-02-26T09:00',
      '1998-03-30T09:00',
    ],
  },
  {
    // The RFC lists 09:00, 12:00 and 15:00, but its UNTIL (17:00 UTC) is 13:00 EDT, so 15:00 is
    // past it; this example is a known erratum. UNTIL wins here.
    name: 'Every 3 hours until 17:00 UTC on one day',
    dtstart: '1997-09-02T09:00',
    lines: ['RRULE:FREQ=HOURLY;INTERVAL=3;UNTIL=19970902T170000Z'],
    window: ['1997-09-01', '1997-09-04'],
    expected: ['1997-09-02T09:00', '1997-09-02T12:00'],
  },
  {
    name: 'Every 3 hours from 09:00 to 17:00 local on one day',
    dtstart: '1997-09-02T09:00',
    lines: ['RRULE:FREQ=HOURLY;INTERVAL=3;UNTIL=19970902T210000Z'],
    window: ['1997-09-01', '1997-09-04'],
    expected: ['1997-09-02T09:00', '1997-09-02T12:00', '1997-09-02T15:00'],
  },
  {
    name: 'WKST=MO changes which days an every-other-week rule picks',
    dtstart: '1997-08-05T09:00',
    lines: ['RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO'],
    window: ['1997-08-01', '1997-10-01'],
    expected: ['1997-08-05T09:00', '1997-08-10T09:00', '1997-08-19T09:00', '1997-08-24T09:00'],
  },
  {
    name: 'WKST=SU changes which days an every-other-week rule picks',
    dtstart: '1997-08-05T09:00',
    lines: ['RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU'],
    window: ['1997-08-01', '1997-10-01'],
    expected: ['1997-08-05T09:00', '1997-08-17T09:00', '1997-08-19T09:00', '1997-08-31T09:00'],
  },
  {
    name: 'Invalid dates (the 30th of February) are skipped',
    dtstart: '2007-01-15T09:00',
    lines: ['RRULE:FREQ=MONTHLY;BYMONTHDAY=15,30;COUNT=5'],
    window: ['2007-01-01', '2008-01-01'],
    expected: [
      '2007-01-15T09:00',
      '2007-01-30T09:00',
      '2007-02-15T09:00',
      '2007-03-15T09:00',
      '2007-03-30T09:00',
    ],
  },
  {
    name: 'RDATE adds occurrences outside the rule',
    dtstart: '1997-07-14T12:30',
    lines: [
      'RRULE:FREQ=YEARLY;COUNT=2',
      'RDATE;TZID=America/New_York:19970714T083000,19971225T083000',
      'RDATE:19970101T170000Z',
    ],
    window: ['1997-01-01', '1999-01-01'],
    expected: [
      '1997-01-01T12:00',
      '1997-07-14T08:30',
      '1997-07-14T12:30',
      '1997-12-25T08:30',
      '1998-07-14T12:30',
    ],
  },
];
