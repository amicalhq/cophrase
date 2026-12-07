// SPDX-License-Identifier: AGPL-3.0-only

import { contrastRatio } from './contrast.ts';
import { THEME_MODES, type Theme, type ThemeColors, type ThemeMode } from './schema.ts';

/** WCAG AA for body text. */
export const TEXT_CONTRAST = 4.5;
/** WCAG non-text contrast, for the focus ring. */
export const UI_CONTRAST = 3;

export interface ContrastIssue {
  mode: ThemeMode;
  /** The token that is too faint, e.g. `textTertiary`. */
  token: keyof ThemeColors;
  /** Where it was measured, e.g. `sidebar`. */
  surface: string;
  ratio: number;
  required: number;
}

/** The surfaces text sits on, bottom layer first (translucent layers are composited). */
export function textSurfaces(c: ThemeColors): [string, string[]][] {
  return [
    ['app', [c.surfaceApp]],
    ['sidebar', [c.surfaceSidebar]],
    ['selected on app', [c.surfaceApp, c.surfaceSelected]],
    ['selected on sidebar', [c.surfaceSidebar, c.surfaceSelected]],
    ['hover on app', [c.surfaceApp, c.surfaceHover]],
    ['overlay', [c.surfaceOverlay]],
  ];
}

const TEXT_TOKENS = ['textPrimary', 'textSecondary', 'textTertiary'] as const;

/** The lowest ratio of `color` across every text surface of `colors`. */
export function minTextContrast(color: string, colors: ThemeColors): number {
  return Math.min(...textSurfaces(colors).map(([, stack]) => contrastRatio(color, ...stack)));
}

/**
 * Every place a theme falls below the contrast the default theme guarantees: text levels on
 * each surface, the accent's label, and the focus ring. Empty when the theme reads well.
 * Colors must be `oklch()` (see `isOklch`).
 */
export function themeContrastIssues(theme: Theme): ContrastIssue[] {
  const issues: ContrastIssue[] = [];
  for (const mode of THEME_MODES) {
    const c = theme.colors[mode];
    for (const [surface, stack] of textSurfaces(c)) {
      for (const token of TEXT_TOKENS) {
        const ratio = contrastRatio(c[token], ...stack);
        if (ratio < TEXT_CONTRAST)
          issues.push({ mode, token, surface, ratio, required: TEXT_CONTRAST });
      }
    }
    const accent = contrastRatio(c.accentForeground, c.accent);
    if (accent < TEXT_CONTRAST)
      issues.push({
        mode,
        token: 'accentForeground',
        surface: 'accent',
        ratio: accent,
        required: TEXT_CONTRAST,
      });
    for (const [surface, background] of [
      ['app', c.surfaceApp],
      ['sidebar', c.surfaceSidebar],
    ] as const) {
      const ratio = contrastRatio(c.focus, background);
      if (ratio < UI_CONTRAST)
        issues.push({ mode, token: 'focus', surface, ratio, required: UI_CONTRAST });
    }
  }
  return issues;
}
