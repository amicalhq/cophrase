// SPDX-License-Identifier: AGPL-3.0-only

import { defaultTheme } from './default-theme.ts';
import { accentTokens } from './derive.ts';
import { isOklch } from './oklch.ts';
import { BUILT_IN_THEMES } from './presets.ts';
import { THEME_MODES, type Theme } from './schema.ts';

/** Corner radius choices; `default` keeps the theme's own. */
export const RADIUS_VALUES = { none: '0', small: '0.25rem', large: '0.625rem' } as const;
export type RadiusChoice = keyof typeof RADIUS_VALUES | 'default';

/** Bundled fonts. Both app CSPs load fonts only from the app itself, so the list is closed. */
export const FONT_STACKS = {
  inter: defaultTheme.font.sans,
  system:
    'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
} as const;
export type FontChoice = keyof typeof FONT_STACKS;

/** The per-user choices layered over a theme. */
export interface AppearanceOverrides {
  /** An `oklch()` accent for both modes; null keeps the theme's. */
  accent?: string | null;
  radius?: RadiusChoice;
  font?: FontChoice;
}

/** A built-in or custom theme by id; the default theme when the id is gone. */
export function findTheme(id: string, custom: readonly Theme[] = []): Theme {
  return (
    BUILT_IN_THEMES.find((theme) => theme.id === id) ??
    custom.find((theme) => theme.id === id) ??
    defaultTheme
  );
}

/** `theme` with the user's accent, radius and font applied: what the app actually paints. */
export function applyAppearance(theme: Theme, overrides: AppearanceOverrides): Theme {
  let next = theme;
  const { accent, radius, font } = overrides;
  if (typeof accent === 'string' && isOklch(accent)) {
    const colors = { ...next.colors };
    for (const mode of THEME_MODES)
      colors[mode] = { ...colors[mode], ...accentTokens(accent, colors[mode], mode) };
    next = { ...next, colors };
  }
  if (radius && radius !== 'default') next = { ...next, radius: RADIUS_VALUES[radius] };
  if (font === 'system')
    next = { ...next, font: { ...next.font, sans: FONT_STACKS.system, features: undefined } };
  return next;
}

/** The theme to paint for an appearance setting and the user's custom themes. */
export function resolveTheme(
  appearance: AppearanceOverrides & { themeId: string },
  custom: readonly Theme[] = [],
): Theme {
  return applyAppearance(findTheme(appearance.themeId, custom), appearance);
}
