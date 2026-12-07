// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { checkpoint, type CheckInSchedule } from './index.ts';

const schedule = (overrides: Partial<CheckInSchedule> = {}): CheckInSchedule => ({
  enabled: true,
  times: ['09:00', '18:00'],
  timeZone: 'Europe/Berlin',
  manualCheckInAt: null,
  ...overrides,
});

describe('checkpoint', () => {
  it('is null when check-ins are off', () => {
    expect(checkpoint(new Date('2026-06-01T12:00:00Z'), schedule({ enabled: false }))).toBeNull();
  });

  it('returns the latest past check-in in the schedule time zone', () => {
    // 12:00 UTC is 14:00 in Berlin (CEST): the last check-in was 09:00 local = 07:00 UTC.
    expect(checkpoint(new Date('2026-06-01T12:00:00Z'), schedule())?.toISOString()).toBe(
      '2026-06-01T07:00:00.000Z',
    );
    // 05:00 UTC is 07:00 local: yesterday's 18:00 local = 16:00 UTC.
    expect(checkpoint(new Date('2026-06-01T05:00:00Z'), schedule())?.toISOString()).toBe(
      '2026-05-31T16:00:00.000Z',
    );
  });

  it('handles DST changes', () => {
    // Winter (CET, UTC+1): 09:00 local = 08:00 UTC.
    expect(checkpoint(new Date('2026-01-15T12:00:00Z'), schedule())?.toISOString()).toBe(
      '2026-01-15T08:00:00.000Z',
    );
    // 2026-03-29 02:30 does not exist in Berlin: it moves forward to 03:30 CEST = 01:30 UTC.
    expect(
      checkpoint(new Date('2026-03-29T02:00:00Z'), schedule({ times: ['02:30'] }))?.toISOString(),
    ).toBe('2026-03-29T01:30:00.000Z');
  });

  it('uses a manual check-in when it is later', () => {
    const manual = '2026-06-01T10:30:00.000Z';
    expect(
      checkpoint(
        new Date('2026-06-01T12:00:00Z'),
        schedule({ manualCheckInAt: manual }),
      )?.toISOString(),
    ).toBe(manual);
    expect(
      checkpoint(
        new Date('2026-06-01T12:00:00Z'),
        schedule({ times: [], manualCheckInAt: '2026-06-01T13:00:00Z' }),
      ),
    ).toBeNull();
  });
});
