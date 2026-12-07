// SPDX-License-Identifier: AGPL-3.0-only

import { defaultTheme } from './default-theme.ts';
import { createThemeFromSeeds } from './derive.ts';
import { formatOklch, mixOklch, readOklch } from './oklch.ts';
import type { Theme, ThemeColors } from './schema.ts';

/** Warm paper: cream pages, brown-black ink and a terracotta accent; warm charcoal in dark. */
export const paperTheme: Theme = createThemeFromSeeds({
  id: 'paper',
  name: 'Paper',
  light: {
    background: 'oklch(0.978 0.011 85)',
    foreground: 'oklch(0.27 0.022 60)',
    accent: 'oklch(0.55 0.15 42)',
  },
  dark: {
    background: 'oklch(0.205 0.009 70)',
    foreground: 'oklch(0.93 0.016 85)',
    accent: 'oklch(0.6 0.14 45)',
  },
  base: { ...defaultTheme, radius: '0.5rem' },
});

/** Text levels closer to the ink and heavier lines, for a crisp, high-contrast look. */
function crisp(colors: ThemeColors): ThemeColors {
  const fg = readOklch(colors.textPrimary);
  const bg = readOklch(colors.surfaceApp);
  const mix = (t: number) => formatOklch(mixOklch(fg, bg, t));
  return {
    ...colors,
    textSecondary: mix(0.14),
    textTertiary: mix(0.24),
    textFaint: mix(0.5),
    border: formatOklch(mixOklch(bg, fg, 0.16)),
    borderStrong: formatOklch(mixOklch(bg, fg, 0.32)),
    surfaceHover: formatOklch({ ...fg, a: 0.07 }),
    surfaceSelected: formatOklch({ ...fg, a: 0.12 }),
  };
}

const contrastBase = createThemeFromSeeds({
  id: 'contrast',
  name: 'Contrast',
  light: {
    background: 'oklch(1 0 0)',
    foreground: 'oklch(0.16 0 0)',
    accent: 'oklch(0.48 0.2 262)',
  },
  dark: {
    background: 'oklch(0.135 0 0)',
    foreground: 'oklch(0.985 0 0)',
    accent: 'oklch(0.56 0.2 262)',
  },
  base: { ...defaultTheme, radius: '0.25rem' },
});

/** Crisp: pure white or near-black, near-full-strength text and visible lines. */
export const contrastTheme: Theme = {
  ...contrastBase,
  colors: { light: crisp(contrastBase.colors.light), dark: crisp(contrastBase.colors.dark) },
};

/** Frost: cool, airy blue-gray tones with a glacier accent, made for frosted surfaces. */
export const frostTheme: Theme = createThemeFromSeeds({
  id: 'frost',
  name: 'Frost',
  light: {
    background: 'oklch(0.978 0.008 230)',
    foreground: 'oklch(0.26 0.026 245)',
    accent: 'oklch(0.54 0.12 225)',
  },
  dark: {
    background: 'oklch(0.195 0.016 245)',
    foreground: 'oklch(0.94 0.012 230)',
    accent: 'oklch(0.58 0.12 225)',
  },
  base: { ...defaultTheme, radius: '0.625rem' },
});

/** The built-in themes, in the order the theme picker lists them. */
export const BUILT_IN_THEMES: readonly Theme[] = [
  defaultTheme,
  paperTheme,
  contrastTheme,
  frostTheme,
];

export function isBuiltInThemeId(id: string): boolean {
  return BUILT_IN_THEMES.some((theme) => theme.id === id);
}
