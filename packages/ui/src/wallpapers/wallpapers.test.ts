// SPDX-License-Identifier: AGPL-3.0-only

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUNDLED_WALLPAPERS,
  DEFAULT_WALLPAPER,
  GENERATED_WALLPAPERS,
  WALLPAPERS,
  findWallpaper,
  wallpaperBackground,
} from './index.ts';

const assets = fileURLToPath(new URL('../../assets/wallpapers/', import.meta.url));
const KB = 1024;

describe('wallpaper catalog', () => {
  it('has unique ids that fit the settings contract', () => {
    const keys = WALLPAPERS.map((w) => `${w.kind}:${w.id}`);
    expect(new Set(keys).size).toBe(keys.length);
    // The `WallpaperRef` id pattern in the contracts package.
    for (const w of WALLPAPERS) expect(w.id).toMatch(/^[a-z0-9-]{1,40}$/);
  });

  it('ships 6–8 generated wallpapers with light and dark variants, including the default', () => {
    expect(GENERATED_WALLPAPERS.length).toBeGreaterThanOrEqual(6);
    expect(GENERATED_WALLPAPERS.length).toBeLessThanOrEqual(8);
    expect(GENERATED_WALLPAPERS.some((w) => w.id === 'dawn')).toBe(true);
    for (const w of GENERATED_WALLPAPERS) {
      expect(w.background.light).not.toBe(w.background.dark);
      expect(w.background.light).not.toMatch(/url\(/);
    }
  });

  it('falls back to the default for unknown references', () => {
    expect(findWallpaper({ kind: 'bundled', id: 'gone' })).toBe(DEFAULT_WALLPAPER);
    expect(findWallpaper({ kind: 'generated', id: 'dusk' }).id).toBe('dusk');
  });

  it('bundles 20 photos, each credited and within the size budget', () => {
    expect(BUNDLED_WALLPAPERS).toHaveLength(20);
    const credits = readFileSync(`${assets}CREDITS.md`, 'utf8');
    for (const w of BUNDLED_WALLPAPERS) {
      const avif = statSync(`${assets}${w.id}.avif`).size;
      const webp = statSync(`${assets}${w.id}.webp`).size;
      expect(avif, w.id).toBeLessThanOrEqual(400 * KB);
      expect(webp, w.id).toBeLessThanOrEqual(400 * KB);
      expect(credits).toContain(`\`${w.id}\``);
      expect(credits).toContain(w.credit.source);
      expect(w.credit.source).toMatch(/^https:\/\/commons\.wikimedia\.org\/wiki\/File:/);
      expect(w.credit.license).toMatch(/^(CC0 1\.0|Public domain)/);
      expect(w.avif).toMatch(new RegExp(`${w.id}\\.avif$`));
      expect(wallpaperBackground(w, 'dark')).toContain(w.avif);
    }
  });

  it('keeps every wallpaper file listed, and all of them under 6 MB', () => {
    const files = readdirSync(assets).filter((f) => f !== 'CREDITS.md');
    const listed = new Set(BUNDLED_WALLPAPERS.flatMap((w) => [`${w.id}.avif`, `${w.id}.webp`]));
    expect(new Set(files)).toEqual(listed);
    const total = files.reduce((sum, f) => sum + statSync(`${assets}${f}`).size, 0);
    expect(total).toBeLessThanOrEqual(6 * 1024 * KB);
  });
});
