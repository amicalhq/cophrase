// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod';
import { defaultTheme } from './default-theme.ts';

/**
 * A CSS color value. Kept deliberately permissive (any functional notation or hex) so
 * custom themes can use whatever color space they like; browsers ignore invalid values.
 */
const CSS_COLOR =
  /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([^;{}<>\\()]+\)|transparent|currentColor)$/i;

/** No comment openers or closers: they could swallow the rest of the generated stylesheet. */
const noComments = (value: string) => !value.includes('/*') && !value.includes('*/');

export const CssColor = z
  .string()
  .trim()
  .regex(CSS_COLOR, 'Expected a CSS color')
  .refine(noComments, 'Comments are not allowed in CSS values');

/** A CSS length such as `0.375rem`, `36px` or `0`. */
const CSS_LENGTH = /^(0|-?\d*\.?\d+(px|rem|em))$/;
export const CssLength = z
  .string()
  .trim()
  .regex(CSS_LENGTH, 'Expected a CSS length (px, rem or em)');

/** Font stacks and timing functions: plain text without characters that could break out of a declaration. */
const SafeCssValue = z
  .string()
  .trim()
  .min(1)
  .max(400)
  .regex(/^[^;{}<>\\]+$/, 'Unsafe characters in CSS value')
  .refine(noComments, 'Comments are not allowed in CSS values');

/** Semantic colors for one mode. Every key maps to a CSS variable; see `css.ts`. */
export const ThemeColors = z.object({
  /** Surfaces */
  surfaceApp: CssColor,
  surfaceSidebar: CssColor,
  /** Elevated surfaces: popovers, dialogs, sheets, cards. */
  surfacePanel: CssColor,
  /** Floating surfaces above panels: menus, popovers, tooltips, command palette. */
  surfaceOverlay: CssColor,
  /** Row and item hover. Usually translucent so it works on every surface. */
  surfaceHover: CssColor,
  /** Selected row or active navigation item. */
  surfaceSelected: CssColor,

  /** Text levels, from body text to placeholders. */
  textPrimary: CssColor,
  textSecondary: CssColor,
  textTertiary: CssColor,
  /** Decorative only (icons, dividers, placeholders): not for readable text. */
  textFaint: CssColor,

  border: CssColor,
  /** Inputs and dividers that need a little more weight. */
  borderStrong: CssColor,

  accent: CssColor,
  accentForeground: CssColor,
  /** Accent tint for selected states and badges. */
  accentSoft: CssColor,

  focus: CssColor,

  danger: CssColor,
  dangerForeground: CssColor,
});
export type ThemeColors = z.infer<typeof ThemeColors>;

export const DENSITY_NAMES = ['compact', 'default'] as const;
export const DensityName = z.enum(DENSITY_NAMES);
export type DensityName = z.infer<typeof DensityName>;

export const Density = z.object({
  /** Height of one list row (inbox, notes). */
  rowHeight: CssLength,
  /** Height of one sidebar navigation item. */
  sidebarItemHeight: CssLength,
  /** Default control height (buttons, inputs). */
  controlHeight: CssLength,
  /** Horizontal padding of content areas. */
  gutter: CssLength,
  /** Gap between stacked groups (sections, cards). */
  stackGap: CssLength,
  /** Gap between message cards in a thread, and their inner padding. */
  messageGap: CssLength,
  messagePadding: CssLength,
  /** Minimum height of one settings row. */
  settingRowHeight: CssLength,
  /** Height of one hour in the calendar time grid. */
  hourHeight: CssLength,
});
export type Density = z.infer<typeof Density>;

export const ThemeFont = z.object({
  sans: SafeCssValue,
  mono: SafeCssValue,
  /** Root font size, e.g. `14px`. */
  size: CssLength,
  /** OpenType features for the sans font, e.g. `"cv11", "ss01"`. */
  features: SafeCssValue.optional(),
});
export type ThemeFont = z.infer<typeof ThemeFont>;

export const ThemeMotion = z.object({
  durationFast: z.string().regex(/^\d+ms$/),
  durationBase: z.string().regex(/^\d+ms$/),
  durationSlow: z.string().regex(/^\d+ms$/),
  easing: SafeCssValue,
});
export type ThemeMotion = z.infer<typeof ThemeMotion>;

/**
 * A theme: token values for light and dark plus shape, density, font and motion.
 * This is the JSON format used for built-in presets and for custom themes that users
 * import or export; a change that existing theme files would fail bumps `version`.
 */
export const Theme = z.object({
  version: z.literal(1),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'Lowercase letters, digits and dashes'),
  name: z.string().min(1).max(80),
  colors: z.object({ light: ThemeColors, dark: ThemeColors }),
  /** Base corner radius; component radii are derived from it. */
  radius: CssLength,
  density: z.object({ compact: Density, default: Density }),
  font: ThemeFont,
  motion: ThemeMotion,
});
export type Theme = z.infer<typeof Theme>;

export const THEME_MODES = ['light', 'dark'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];
/** What the user picks; `system` follows `prefers-color-scheme`. */
export type ColorSchemePreference = ThemeMode | 'system';

/**
 * Density is the app's, never the theme's: an imported or stored theme may carry other density
 * sets, so it is replaced before validating instead of failing the whole theme.
 */
export function withAppDensity(input: unknown): unknown {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? { ...input, density: defaultTheme.density }
    : input;
}

/** Validate untrusted theme JSON (imports, stored settings). */
export function parseTheme(input: unknown): Theme {
  return Theme.parse(withAppDensity(input));
}

export function safeParseTheme(input: unknown) {
  return Theme.safeParse(withAppDensity(input));
}

/** JSON Schema for theme files, for editors and external tooling. */
export function themeJsonSchema() {
  return z.toJSONSchema(Theme);
}
