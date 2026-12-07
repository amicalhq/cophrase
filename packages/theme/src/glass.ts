// SPDX-License-Identifier: AGPL-3.0-only

// Frosted surfaces (Home cards with Appearance's glass on): the panel color at
// `GLASS_PANEL_ALPHA` over whatever the wallpaper shows. Text on them is checked over black and
// white backdrops, the two extremes a blurred wallpaper can reach.
import { contrastRatio } from './contrast.ts';
import { TEXT_CONTRAST } from './contrast-check.ts';
import { formatOklch, readOklch } from './oklch.ts';
import type { ThemeColors } from './schema.ts';

/** The frosted panel's opacity; `home-card` in @cophrase/ui's globals.css uses the same. */
export const GLASS_PANEL_ALPHA = 0.88;

const BACKDROPS = ['oklch(0 0 0)', 'oklch(1 0 0)'] as const;

/** The panel color as the frosted layer. */
export function glassPanel(colors: Pick<ThemeColors, 'surfacePanel'>): string {
  return formatOklch({ ...readOklch(colors.surfacePanel), a: GLASS_PANEL_ALPHA });
}

/** The lowest contrast of `text` on the frosted panel, over either backdrop. */
export function glassContrast(text: string, colors: Pick<ThemeColors, 'surfacePanel'>): number {
  const panel = glassPanel(colors);
  return Math.min(...BACKDROPS.map((backdrop) => contrastRatio(text, backdrop, panel)));
}

/** Text tokens used on frosted cards that fall below AA over some backdrop. */
export function glassContrastIssues(colors: ThemeColors): { token: string; ratio: number }[] {
  return (['textPrimary', 'textSecondary'] as const)
    .map((token) => ({ token, ratio: glassContrast(colors[token], colors) }))
    .filter((issue) => issue.ratio < TEXT_CONTRAST);
}
