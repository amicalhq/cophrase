// SPDX-License-Identifier: AGPL-3.0-only

import { contrastRatio } from './contrast.ts';
import { minTextContrast, TEXT_CONTRAST, UI_CONTRAST } from './contrast-check.ts';
import { defaultTheme } from './default-theme.ts';
import { formatOklch, mixOklch, readOklch, type Oklch } from './oklch.ts';
import type { Theme, ThemeColors, ThemeMode } from './schema.ts';

/** The few colors a custom theme is made from; every other token is derived. */
export interface ThemeSeeds {
  accent: string;
  background: string;
  foreground: string;
}

/** A theme's seeds for one mode, read back from its tokens. */
export function themeSeeds(theme: Theme, mode: ThemeMode): ThemeSeeds {
  const c = theme.colors[mode];
  return { accent: c.accent, background: c.surfaceApp, foreground: c.textPrimary };
}

const fmt = formatOklch;
const shift = (color: Oklch, dl: number, chroma = 1): Oklch => ({
  ...color,
  l: Math.min(1, Math.max(0, color.l + dl)),
  c: color.c * chroma,
});
const withAlpha = (color: Oklch, a: number): string => fmt({ ...color, a });

/** A background is dark when its lightness is under the midpoint. */
export function isDarkColor(color: string): boolean {
  return readOklch(color).l < 0.5;
}

/**
 * A text level between the foreground (t = 0) and the background (t = 1), as faint as `t` asks
 * but no fainter than AA allows on every surface of `colors`.
 */
function textLevel(fg: Oklch, bg: Oklch, t: number, colors: ThemeColors): string {
  for (let step = t; step > 0; step -= 0.02) {
    const color = fmt(mixOklch(fg, bg, step));
    if (minTextContrast(color, colors) >= TEXT_CONTRAST + 0.05) return color;
  }
  return fmt(fg);
}

/** The label color for the accent: white or near-black, whichever reads better. */
export function accentLabel(accent: string): string {
  const { h } = readOklch(accent);
  const light = 'oklch(1 0 0)';
  const dark = fmt({ l: 0.17, c: 0.02, h, a: 1 });
  return contrastRatio(light, accent) >= contrastRatio(dark, accent) ? light : dark;
}

/** A focus ring from the accent, moved toward the text until it shows on app and sidebar. */
function focusRing(accent: Oklch, fg: Oklch, colors: ThemeColors): string {
  for (let t = 0; t <= 1; t += 0.05) {
    const color = fmt(mixOklch(accent, fg, t));
    if (
      contrastRatio(color, colors.surfaceApp) >= UI_CONTRAST &&
      contrastRatio(color, colors.surfaceSidebar) >= UI_CONTRAST
    )
      return color;
  }
  return fmt(fg);
}

/** Accent tokens (accent, its label, soft tint, focus) for an accent color on `colors`. */
export function accentTokens(
  accentColor: string,
  colors: ThemeColors,
  mode: ThemeMode,
): Pick<ThemeColors, 'accent' | 'accentForeground' | 'accentSoft' | 'focus'> {
  const accent = readOklch(accentColor);
  const opaque = fmt({ ...accent, a: 1 });
  return {
    accent: opaque,
    accentForeground: accentLabel(opaque),
    accentSoft: withAlpha(accent, mode === 'dark' ? 0.16 : 0.1),
    focus: focusRing(accent, readOklch(colors.textPrimary), colors),
  };
}

/**
 * Every color token for one mode from three seeds. Surfaces step from the background (darker
 * for the sidebar base, lighter for floating layers in dark), hover and selection are
 * translucent ink, and text levels fade toward the background only as far as AA allows. The
 * background's lightness picks the light or dark surface steps.
 */
export function deriveColors(seeds: ThemeSeeds): ThemeColors {
  const bg = { ...readOklch(seeds.background), a: 1 };
  const fg = { ...readOklch(seeds.foreground), a: 1 };
  const darkBase = bg.l < 0.5;
  const danger = defaultTheme.colors[darkBase ? 'dark' : 'light'];

  const surfaces = darkBase
    ? {
        surfaceApp: fmt(bg),
        surfaceSidebar: fmt(shift(bg, -0.034, 0.8)),
        surfacePanel: fmt(shift(bg, 0.018, 1.1)),
        surfaceOverlay: fmt(shift(bg, 0.043, 1.2)),
      }
    : {
        surfaceApp: fmt(bg),
        surfaceSidebar: fmt(shift(bg, -0.032, 1.6)),
        surfacePanel: fmt(shift(bg, 0.005, 0.5)),
        surfaceOverlay: fmt(shift(bg, 0.005, 0.5)),
      };
  const colors: ThemeColors = {
    ...surfaces,
    surfaceHover: withAlpha(fg, 0.05),
    surfaceSelected: withAlpha(fg, 0.085),
    textPrimary: fmt(fg),
    textSecondary: fmt(fg),
    textTertiary: fmt(fg),
    textFaint: fmt(mixOklch(fg, bg, darkBase ? 0.6 : 0.62)),
    border: fmt(mixOklch(bg, fg, darkBase ? 0.09 : 0.08)),
    borderStrong: fmt(mixOklch(bg, fg, darkBase ? 0.16 : 0.14)),
    accent: seeds.accent,
    accentForeground: seeds.accent,
    accentSoft: seeds.accent,
    focus: seeds.accent,
    danger: danger.danger,
    dangerForeground: danger.dangerForeground,
  };
  colors.textSecondary = textLevel(fg, bg, darkBase ? 0.24 : 0.3, colors);
  colors.textTertiary = textLevel(fg, bg, darkBase ? 0.34 : 0.4, colors);
  return { ...colors, ...accentTokens(seeds.accent, colors, darkBase ? 'dark' : 'light') };
}

export interface CustomThemeInput {
  id: string;
  name: string;
  light: ThemeSeeds;
  dark: ThemeSeeds;
  /** Radius, density, font and motion come from here; the default theme when absent. */
  base?: Theme;
}

/** A complete theme from seeds for both modes. */
export function createThemeFromSeeds(input: CustomThemeInput): Theme {
  const base = input.base ?? defaultTheme;
  return {
    ...base,
    version: 1,
    id: input.id,
    name: input.name,
    colors: {
      light: deriveColors(input.light),
      dark: deriveColors(input.dark),
    },
  };
}

/** `theme` with one mode's colors re-derived from new seeds; the other mode is untouched. */
export function withSeeds(theme: Theme, mode: ThemeMode, seeds: ThemeSeeds): Theme {
  return { ...theme, colors: { ...theme.colors, [mode]: deriveColors(seeds) } };
}
