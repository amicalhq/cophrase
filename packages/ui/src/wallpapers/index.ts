// SPDX-License-Identifier: AGPL-3.0-only

import { BUNDLED_WALLPAPERS, type BundledWallpaper } from './bundled.ts';
import { GENERATED_WALLPAPERS, type GeneratedWallpaper } from './generated.ts';

export { BUNDLED_WALLPAPERS, GENERATED_WALLPAPERS };
export type { BundledWallpaper, GeneratedWallpaper };

export type Wallpaper = GeneratedWallpaper | BundledWallpaper;

/** The wallpaper used when a stored reference names one that no longer exists. */
export const DEFAULT_WALLPAPER: GeneratedWallpaper = GENERATED_WALLPAPERS[0]!;

/** Every wallpaper: generated ones first, then the photos. */
export const WALLPAPERS: readonly Wallpaper[] = [...GENERATED_WALLPAPERS, ...BUNDLED_WALLPAPERS];

/** Finds a wallpaper by reference, falling back to the default. */
export function findWallpaper(ref: { kind: 'generated' | 'bundled'; id: string }): Wallpaper {
  return WALLPAPERS.find((w) => w.kind === ref.kind && w.id === ref.id) ?? DEFAULT_WALLPAPER;
}

/** CSS `background` for a wallpaper in a color scheme (photos cover the area). */
export function wallpaperBackground(wallpaper: Wallpaper, mode: 'light' | 'dark'): string {
  if (wallpaper.kind === 'generated') return wallpaper.background[mode];
  return `${wallpaper.color} image-set(url("${wallpaper.avif}") type("image/avif"), url("${wallpaper.webp}") type("image/webp")) center / cover no-repeat`;
}
