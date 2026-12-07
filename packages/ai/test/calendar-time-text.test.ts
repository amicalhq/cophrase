// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { timeText } from '../src/tools/calendar.ts';

describe('calendar tool times', () => {
  it('gives an instant in UTC and in the user’s zone, and a date as itself', () => {
    expect(timeText({ instant: '2026-12-02T01:00:00Z' } as never, 'America/New_York')).toBe(
      '2026-12-02T01:00:00Z (Tue, Dec 1, 8:00 PM America/New_York)',
    );
    expect(timeText({ date: '2026-12-01' }, 'America/New_York')).toBe('2026-12-01 (all day)');
  });
});
