// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_THEMES,
  contrastRatio,
  createThemeFromSeeds,
  deriveColors,
  exportTheme,
  formatOklch,
  mixOklch,
  hexToOklch,
  importTheme,
  isOklch,
  isOklchTheme,
  parseTheme,
  safeParseTheme,
  readOklch,
  resolveTheme,
  themeContrastIssues,
  themeSeeds,
  withSeeds,
  defaultTheme,
} from './index.ts';

describe('built-in themes', () => {
  it('ship the default plus three presets with distinct ids', () => {
    expect(BUILT_IN_THEMES.map((theme) => theme.id)).toEqual([
      'default',
      'paper',
      'contrast',
      'frost',
    ]);
  });

  for (const theme of BUILT_IN_THEMES) {
    it(`${theme.id}: is a valid oklch-only theme`, () => {
      expect(parseTheme(theme)).toEqual(theme);
      expect(isOklchTheme(theme)).toBe(true);
    });
    it(`${theme.id}: passes every contrast check in light and dark`, () => {
      expect(themeContrastIssues(theme)).toEqual([]);
    });
  }

  for (const theme of BUILT_IN_THEMES) {
    it(`${theme.id}: link text and danger read on app, sidebar and panels`, () => {
      // --cp-accent-text in globals.css: the accent mixed toward the text, 18% light, 40% dark.
      for (const [mode, t] of [
        ['light', 0.18],
        ['dark', 0.4],
      ] as const) {
        const c = theme.colors[mode];
        const link = formatOklch(mixOklch(readOklch(c.accent), readOklch(c.textPrimary), t));
        for (const surface of [c.surfaceApp, c.surfaceSidebar, c.surfacePanel]) {
          expect(contrastRatio(link, surface), `${mode} link`).toBeGreaterThanOrEqual(4.5);
          expect(contrastRatio(c.danger, surface), `${mode} danger`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrastRatio(c.dangerForeground, c.danger)).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it('contrast reads crisper than the default', () => {
    const contrast = BUILT_IN_THEMES.find((theme) => theme.id === 'contrast')!;
    for (const mode of ['light', 'dark'] as const) {
      const c = contrast.colors[mode];
      const d = defaultTheme.colors[mode];
      expect(contrastRatio(c.textTertiary, c.surfaceApp)).toBeGreaterThan(
        contrastRatio(d.textTertiary, d.surfaceApp),
      );
    }
  });
});

describe('deriveColors', () => {
  const seeds = [
    {
      background: 'oklch(0.98 0.02 100)',
      foreground: 'oklch(0.3 0.03 100)',
      accent: 'oklch(0.6 0.2 150)',
    },
    {
      background: 'oklch(0.15 0.02 300)',
      foreground: 'oklch(0.9 0.02 300)',
      accent: 'oklch(0.7 0.15 30)',
    },
    { background: 'oklch(0.9 0 0)', foreground: 'oklch(0.2 0 0)', accent: 'oklch(0.85 0.1 90)' },
  ];
  for (const seed of seeds) {
    it(`keeps text readable from seeds on ${seed.background}`, () => {
      const colors = deriveColors(seed);
      const theme = { ...defaultTheme, colors: { light: colors, dark: colors } };
      expect(themeContrastIssues(theme)).toEqual([]);
      expect(colors.surfaceApp).toBe(seed.background);
      expect(colors.textPrimary).toBe(seed.foreground);
    });
  }

  it('warns when the seeds themselves are too close', () => {
    const theme = createThemeFromSeeds({
      id: 'murky',
      name: 'Murky',
      light: {
        background: 'oklch(0.7 0 0)',
        foreground: 'oklch(0.5 0 0)',
        accent: 'oklch(0.6 0.1 250)',
      },
      dark: themeSeeds(defaultTheme, 'dark'),
    });
    const issues = themeContrastIssues(theme);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.every((issue) => issue.mode === 'light')).toBe(true);
  });

  it('re-derives one mode and leaves the other alone', () => {
    const next = withSeeds(defaultTheme, 'light', {
      ...themeSeeds(defaultTheme, 'light'),
      accent: 'oklch(0.55 0.2 30)',
    });
    expect(next.colors.dark).toBe(defaultTheme.colors.dark);
    expect(next.colors.light.accent).toBe('oklch(0.55 0.2 30)');
  });
});

describe('isOklch', () => {
  it('accepts well-formed numbers only', () => {
    expect(isOklch('oklch(0.5 0.1 120)')).toBe(true);
    expect(isOklch('oklch(50% .1 120 / 0.5)')).toBe(true);
    expect(isOklch('oklch(1.2.3 0 0)')).toBe(false);
    expect(isOklch('oklch(. . .)')).toBe(false);
    expect(isOklch('oklch(0.5 1000000000000000000000 20)')).toBe(false);
    expect(isOklch('oklch(1.5 0.1 20)')).toBe(false);
    expect(isOklch('oklch(0.5 0.1 400)')).toBe(false);
  });
});

describe('hexToOklch', () => {
  it('converts white, black and a primary', () => {
    expect(readOklch(hexToOklch('#ffffff')!).l).toBeCloseTo(1, 2);
    expect(hexToOklch('#000')).toBe('oklch(0 0 0)');
    const red = readOklch(hexToOklch('#ff0000')!);
    expect(red.l).toBeCloseTo(0.628, 2);
    expect(red.h).toBeCloseTo(29.2, 0);
  });
  it('refuses anything else', () => {
    expect(hexToOklch('red')).toBeNull();
  });
});

const errorOf = (result: { ok: boolean; error?: string }) => (result.ok ? null : result.error);

describe('importTheme', () => {
  const paper = BUILT_IN_THEMES[1]!;

  it('round-trips an export', () => {
    const result = importTheme(exportTheme({ ...paper, id: 'mine' }));
    expect(result).toEqual({ ok: true, theme: { ...paper, id: 'mine' } });
  });

  it('gives a reserved id a fresh one and keeps the name', () => {
    const result = importTheme(exportTheme(paper), {
      reservedIds: ['paper'],
      newId: () => 'custom-x',
    });
    expect(result.ok && result.theme.id).toBe('custom-x');
    expect(result.ok && result.theme.name).toBe('Paper');
  });

  it('takes only colors and a sane radius from a file', () => {
    const odd = {
      ...paper,
      id: 'odd',
      radius: '5000px',
      font: { ...paper.font, size: '0' },
      density: { ...paper.density, default: { ...paper.density.default, rowHeight: '5000px' } },
    };
    const result = importTheme(JSON.stringify(odd));
    expect(result.ok && result.theme.radius).toBe(defaultTheme.radius);
    expect(result.ok && result.theme.font).toEqual(defaultTheme.font);
    expect(result.ok && result.theme.density).toEqual(defaultTheme.density);
    expect(result.ok && result.theme.colors).toEqual(paper.colors);
  });

  it('accepts a file or stored theme with another density shape', () => {
    const other = {
      ...paper,
      id: 'other',
      density: { compact: { rowHeight: '32px' }, comfortable: { rowHeight: '44px' } },
    };
    const result = importTheme(JSON.stringify(other));
    expect(result.ok && result.theme.density).toEqual(defaultTheme.density);
    const stored = safeParseTheme(other);
    expect(stored.success && stored.data.density).toEqual(defaultTheme.density);
  });

  it('refuses invalid JSON', () => {
    expect(errorOf(importTheme('{nope'))).toMatch(/valid JSON/);
  });

  it('refuses colors that are not oklch()', () => {
    const bad = structuredClone(paper);
    bad.colors.light.accent = '#ff0000';
    const result = importTheme(JSON.stringify(bad));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(
      /oklch\(L C H\).*colors\.light\.accent is "#ff0000"/,
    );
  });

  it('refuses a missing token or another version', () => {
    const missing = structuredClone(paper) as unknown as {
      colors: { dark: Record<string, unknown> };
    };
    delete missing.colors.dark['textPrimary'];
    expect(errorOf(importTheme(JSON.stringify(missing)))).toMatch(/colors\.dark\.textPrimary/);
    expect(errorOf(importTheme(JSON.stringify({ ...paper, version: 2 })))).toMatch(/version 2/);
  });
});

describe('resolveTheme', () => {
  it('falls back to the default for an unknown id', () => {
    expect(resolveTheme({ themeId: 'gone' })).toBe(defaultTheme);
  });

  it('finds custom themes and layers accent, radius and font over them', () => {
    const custom = { ...BUILT_IN_THEMES[3]!, id: 'custom-a', name: 'Mine' };
    const theme = resolveTheme(
      { themeId: 'custom-a', accent: 'oklch(0.55 0.2 30)', radius: 'none', font: 'system' },
      [custom],
    );
    expect(theme.name).toBe('Mine');
    expect(theme.radius).toBe('0');
    expect(theme.font.sans).toMatch(/^ui-sans-serif/);
    for (const mode of ['light', 'dark'] as const) {
      expect(theme.colors[mode].accent).toBe('oklch(0.55 0.2 30)');
      expect(
        contrastRatio(theme.colors[mode].accentForeground, theme.colors[mode].accent),
      ).toBeGreaterThanOrEqual(4.5);
    }
    expect(themeContrastIssues(theme)).toEqual([]);
  });
});
