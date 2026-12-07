// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { AVATAR_PALETTE, AVATAR_PLATE, AVATAR_TONES } from './avatar-colors.ts';
import { contrastRatio } from './contrast.ts';
import { themeCssVariables } from './css.ts';
import { defaultTheme } from './default-theme.ts';
import { THEME_MODES } from './schema.ts';

describe('avatar colors', () => {
  it('has one value per tone', () => {
    expect(AVATAR_PALETTE).toHaveLength(AVATAR_TONES);
  });

  for (const mode of THEME_MODES) {
    AVATAR_PALETTE.forEach((tone, index) => {
      it(`${mode}: tone ${index + 1} initials read on their background (4.5:1)`, () => {
        expect(contrastRatio(tone[mode].text, tone[mode].background)).toBeGreaterThanOrEqual(4.5);
      });
    });
  }

  it('keeps the tones apart (no two backgrounds alike in a mode)', () => {
    for (const mode of THEME_MODES) {
      const backgrounds = AVATAR_PALETTE.map((tone) => tone[mode].background);
      expect(new Set(backgrounds).size).toBe(AVATAR_TONES);
    }
  });

  it('keeps the brand plate light in both modes', () => {
    // Dark marks (a logo drawn for white) read on the plate in either mode.
    for (const mode of THEME_MODES) {
      expect(contrastRatio('oklch(0.2 0 0)', AVATAR_PLATE[mode])).toBeGreaterThanOrEqual(10);
    }
  });

  it('emits a background, text and plate variable per tone in both modes', () => {
    for (const mode of THEME_MODES) {
      const vars = themeCssVariables(defaultTheme, mode);
      AVATAR_PALETTE.forEach((tone, index) => {
        expect(vars[`--cp-avatar-${index + 1}`]).toBe(tone[mode].background);
        expect(vars[`--cp-avatar-${index + 1}-text`]).toBe(tone[mode].text);
      });
      expect(vars['--cp-avatar-plate']).toBe(AVATAR_PLATE[mode]);
    }
  });
});
