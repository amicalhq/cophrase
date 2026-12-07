// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { calendarColor, defaultCalendarColor } from './display.ts';

const nearest = () => 'red' as const;

describe('calendar colors', () => {
  it('prefers the user’s color, then the provider color, then a stable key per calendar', () => {
    const calendar = { id: 'cal_01m6n3ktvcfertjkjknd789y77', providerColor: null } as const;
    expect(calendarColor(calendar, { color: 'teal' }, nearest)).toBe('teal');
    expect(calendarColor({ ...calendar, providerColor: '#d50000' }, undefined, nearest)).toBe(
      'red',
    );
    expect(calendarColor(calendar, undefined, nearest)).toBe(defaultCalendarColor(calendar.id));
    expect(defaultCalendarColor(calendar.id)).toBe(defaultCalendarColor(calendar.id));
  });

  it('spreads calendars without colors over the palette (never gray)', () => {
    const keys = new Set(
      Array.from({ length: 40 }, (_, i) =>
        defaultCalendarColor(`cal_${String(i).padStart(26, '0')}`),
      ),
    );
    expect(keys.size).toBeGreaterThan(5);
    expect(keys.has('gray')).toBe(false);
  });
});
