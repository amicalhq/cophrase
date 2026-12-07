// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { contrastRatio } from './contrast.ts';
import { themeCssVariables } from './css.ts';
import { defaultTheme } from './default-theme.ts';
import { EVENT_COLOR_NAMES, EVENT_PALETTE, nearestEventColor } from './event-colors.ts';
import { THEME_MODES } from './schema.ts';

describe('event colors', () => {
  for (const mode of THEME_MODES) {
    const surface = defaultTheme.colors[mode].surfaceApp;
    for (const name of EVENT_COLOR_NAMES) {
      const value = EVENT_PALETTE[name][mode];
      it(`${mode}: ${name} text reads on its tint (4.5:1) and the stripe shows (2:1)`, () => {
        expect(contrastRatio(value.text, surface, value.soft)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(value.solid, surface)).toBeGreaterThanOrEqual(2);
      });
    }
  }

  it('emits a solid, soft and text variable per key in both modes', () => {
    for (const mode of THEME_MODES) {
      const vars = themeCssVariables(defaultTheme, mode);
      for (const name of EVENT_COLOR_NAMES) {
        expect(vars[`--cp-event-${name}`]).toBe(EVENT_PALETTE[name][mode].solid);
        expect(vars[`--cp-event-${name}-soft`]).toBe(EVENT_PALETTE[name][mode].soft);
        expect(vars[`--cp-event-${name}-text`]).toBe(EVENT_PALETTE[name][mode].text);
      }
    }
  });

  it('maps provider colors to the nearest key', () => {
    // Google Calendar's own palette and Outlook's hex colors.
    expect(nearestEventColor('#9fc6e7')).toBe('blue');
    expect(nearestEventColor('#d50000')).toBe('red');
    expect(nearestEventColor('#f4511e')).toBe('orange');
    expect(nearestEventColor('#33b679')).toBe('green');
    expect(nearestEventColor('#8e24aa')).toBe('violet');
    expect(nearestEventColor('#e67c73')).toBe('red');
    expect(nearestEventColor('#616161')).toBe('gray');
    expect(nearestEventColor('#fff')).toBe('gray');
    expect(nearestEventColor('#039be5')).toBe('cyan');
    expect(nearestEventColor('#3f51b5')).toBe('indigo');
    expect(nearestEventColor('#f6bf26')).toBe('amber');
    expect(nearestEventColor(null)).toBe('blue');
    expect(nearestEventColor('not a color')).toBe('blue');
  });
});
