// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  colorSchemeScript,
  defaultTheme,
  parseTheme,
  SHADCN_MAPPING,
  safeParseTheme,
  themeCssVariables,
  themeJsonSchema,
  themeToCss,
} from './index.ts';

describe('default theme', () => {
  it('validates against the theme schema', () => {
    expect(parseTheme(defaultTheme)).toEqual(defaultTheme);
  });

  it('round-trips through JSON', () => {
    expect(parseTheme(JSON.parse(JSON.stringify(defaultTheme)))).toEqual(defaultTheme);
  });

  it('is pure neutral gray, from the Tailwind neutral scale', () => {
    expect(defaultTheme.colors.light.surfaceSidebar).toBe('oklch(0.97 0 0)');
    expect(defaultTheme.colors.light.surfaceApp).toBe('oklch(0.985 0 0)');
    expect(defaultTheme.colors.dark.surfaceApp).toBe('oklch(0.183 0.004 286)');
    expect(defaultTheme.radius).toBe('0.5rem');
  });
});

describe('theme schema', () => {
  it('rejects values that could break out of a CSS declaration', () => {
    const evil = structuredClone(defaultTheme);
    evil.colors.light.accent = 'red; } body { display: none';
    expect(safeParseTheme(evil).success).toBe(false);

    const evilFont = structuredClone(defaultTheme);
    evilFont.font.sans = 'Inter; } * { color: red }';
    expect(safeParseTheme(evilFont).success).toBe(false);
  });

  it('rejects markup, comments and escapes in colors and fonts', () => {
    const cases: [string, (t: typeof defaultTheme, v: string) => void][] = [
      ['color', (t, v) => (t.colors.dark.accent = v)],
      ['font', (t, v) => (t.font.sans = v)],
    ];
    for (const [, set] of cases) {
      for (const value of [
        'oklch(0.5 0.1 200 </style><script>alert(1)</script>)',
        'oklch(0.5 0.1 200 /* unterminated)',
        'oklch(0.5 0.1 200 \\3c)',
        'Inter */ x',
      ]) {
        const evil = structuredClone(defaultTheme);
        set(evil, value);
        expect(safeParseTheme(evil).success, value).toBe(false);
      }
    }
    // Alpha with `/` stays allowed.
    const alpha = structuredClone(defaultTheme);
    alpha.colors.light.accent = 'oklch(0.5 0.1 200 / 0.4)';
    expect(safeParseTheme(alpha).success).toBe(true);
  });

  it('refuses to emit unsafe values that skipped validation', () => {
    const evil = structuredClone(defaultTheme);
    evil.colors.light.accent = 'red</style>';
    expect(() => themeToCss(evil)).toThrow(/Unsafe CSS value/);
    evil.colors.light.accent = 'red /* open';
    expect(() => themeToCss(evil)).toThrow(/Unsafe CSS value/);
  });

  it('builds the no-flash color scheme script for a storage key', () => {
    expect(colorSchemeScript('k')).toContain('localStorage.getItem("k")');
    expect(colorSchemeScript()).toContain('"cophrase.color-scheme"');
  });

  it('rejects missing tokens and unknown versions', () => {
    const { focus: _focus, ...colors } = defaultTheme.colors.light;
    expect(
      safeParseTheme({ ...defaultTheme, colors: { ...defaultTheme.colors, light: colors } })
        .success,
    ).toBe(false);
    expect(safeParseTheme({ ...defaultTheme, version: 2 }).success).toBe(false);
  });

  it('exports a JSON schema', () => {
    const schema = themeJsonSchema() as { type: string; required: string[] };
    expect(schema.type).toBe('object');
    expect(schema.required).toContain('colors');
  });
});

describe('css variables', () => {
  it('maps every shadcn variable for both modes', () => {
    for (const mode of ['light', 'dark'] as const) {
      const vars = themeCssVariables(defaultTheme, mode);
      for (const name of Object.keys(SHADCN_MAPPING)) {
        expect(vars[name as `--${string}`], name).toBeTruthy();
      }
      expect(vars['--background']).toBe(defaultTheme.colors[mode].surfaceApp);
      expect(vars['--primary']).toBe(defaultTheme.colors[mode].accent);
      expect(vars['--cp-surface-selected']).toBe(defaultTheme.colors[mode].surfaceSelected);
    }
  });

  it('applies density', () => {
    expect(
      themeCssVariables(defaultTheme, 'light', { density: 'compact' })['--cp-row-height'],
    ).toBe('36px');
    expect(themeCssVariables(defaultTheme, 'light')['--cp-row-height']).toBe('40px');
  });

  it('renders a stylesheet with light and dark blocks', () => {
    const css = themeToCss(defaultTheme);
    expect(css).toContain(':root {');
    expect(css).toContain('.dark {');
    expect(css).toContain(`--background: ${defaultTheme.colors.dark.surfaceApp};`);
    expect(css).toContain('color-scheme: dark;');
  });
});
