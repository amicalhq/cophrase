// SPDX-License-Identifier: AGPL-3.0-only

import { DEFAULT_WORKING_HOURS } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import {
  orderedWeekdays,
  setDayEnabled,
  setDayRange,
  workingHoursSummary,
} from './working-hours.ts';

describe('working hours', () => {
  it('orders weekdays from the week start', () => {
    expect(orderedWeekdays(1)[0]).toBe('mon');
    expect(orderedWeekdays(0)).toEqual(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
    expect(orderedWeekdays(6)[0]).toBe('sat');
  });

  it('turns days on with 9–5 (or the remembered range) and off', () => {
    const on = setDayEnabled(DEFAULT_WORKING_HOURS, 'sat', true);
    expect(on.sat).toEqual([{ start: '09:00', end: '17:00' }]);
    const remembered = setDayEnabled({}, 'sun', true, { start: '10:00', end: '12:00' });
    expect(remembered.sun).toEqual([{ start: '10:00', end: '12:00' }]);
    const off = setDayEnabled(DEFAULT_WORKING_HOURS, 'mon', false);
    expect(off.mon).toBeUndefined();
    expect(off.tue).toEqual(DEFAULT_WORKING_HOURS.tue);
  });

  it('changes the first range, keeps the others, and refuses an end before the start', () => {
    const hours = {
      mon: [
        { start: '09:00', end: '12:00' },
        { start: '13:00', end: '17:00' },
      ],
    };
    expect(setDayRange(hours, 'mon', { start: '08:30' })?.mon).toEqual([
      { start: '08:30', end: '12:00' },
      { start: '13:00', end: '17:00' },
    ]);
    expect(setDayRange(hours, 'mon', { end: '08:00' })).toBeNull();
    expect(setDayRange(hours, 'mon', { end: '25:00' })).toBeNull();
    expect(setDayRange(hours, 'mon', { start: '' })).toBeNull();
  });

  it('takes both edges as shown (an unsaved start counts when the end changes)', () => {
    const hours = { mon: [{ start: '09:00', end: '17:00' }] };
    expect(setDayRange(hours, 'mon', { start: '18:00' })).toBeNull();
    expect(setDayRange(hours, 'mon', { start: '18:00', end: '19:00' })?.mon).toEqual([
      { start: '18:00', end: '19:00' },
    ]);
  });

  it('summarizes', () => {
    expect(workingHoursSummary(DEFAULT_WORKING_HOURS)).toBe('5 days a week');
    expect(workingHoursSummary({})).toBe('No working hours set');
  });
});
