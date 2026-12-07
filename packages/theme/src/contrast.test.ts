// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { contrastRatio, defaultTheme, THEME_MODES } from './index.ts';

describe('contrastRatio', () => {
  it('matches known WCAG values', () => {
    expect(contrastRatio('oklch(0 0 0)', 'oklch(1 0 0)')).toBeCloseTo(21, 0);
    expect(contrastRatio('oklch(1 0 0)', 'oklch(1 0 0)')).toBeCloseTo(1, 5);
  });
});

describe('default theme text contrast', () => {
  for (const mode of THEME_MODES) {
    const c = defaultTheme.colors[mode];
    const surfaces: [string, string[]][] = [
      ['app', [c.surfaceApp]],
      ['sidebar', [c.surfaceSidebar]],
      ['selected on app', [c.surfaceApp, c.surfaceSelected]],
      ['selected on sidebar', [c.surfaceSidebar, c.surfaceSelected]],
      ['hover on app', [c.surfaceApp, c.surfaceHover]],
      ['overlay', [c.surfaceOverlay]],
    ];
    const texts = {
      textPrimary: c.textPrimary,
      textSecondary: c.textSecondary,
      textTertiary: c.textTertiary,
    };
    for (const [surface, stack] of surfaces) {
      for (const [name, color] of Object.entries(texts)) {
        it(`${mode}: ${name} on ${surface} meets AA (4.5:1)`, () => {
          expect(contrastRatio(color, ...stack)).toBeGreaterThanOrEqual(4.5);
        });
      }
    }

    it(`${mode}: accent foreground reads on the accent (4.5:1)`, () => {
      expect(contrastRatio(c.accentForeground, c.accent)).toBeGreaterThanOrEqual(4.5);
    });

    it(`${mode}: focus ring has at least 3:1 against app and sidebar`, () => {
      expect(contrastRatio(c.focus, c.surfaceApp)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(c.focus, c.surfaceSidebar)).toBeGreaterThanOrEqual(3);
    });
  }
});
