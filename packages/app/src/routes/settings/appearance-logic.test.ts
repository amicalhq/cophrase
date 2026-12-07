// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting } from '@cophrase/contracts';
import { BUILT_IN_THEMES, defaultTheme, isBuiltInThemeId, type Theme } from '@cophrase/theme';
import { describe, expect, it } from 'vitest';
import { planThemesWrite, readCustomThemes } from '../../appearance.tsx';
import {
  copyName,
  copyTheme,
  editSeed,
  MAX_CUSTOM_THEMES,
  reservedThemeIds,
  resetAppearance,
  summarizeIssues,
  themeFileName,
} from './appearance-logic.ts';

const custom = (id: string, name = id): Theme => ({ ...defaultTheme, id, name });

describe('appearance logic', () => {
  it('names copies uniquely', () => {
    expect(copyName('Paper', [])).toBe('Paper copy');
    expect(copyName('Paper', [custom('a', 'Paper copy')])).toBe('Paper copy 2');
    expect(copyName('Paper copy', [custom('a', 'Paper copy')])).toBe('Paper copy 2');
  });

  it('keeps long names under 80 characters and still unique', () => {
    const long = 'x'.repeat(80);
    const first = copyName(long, [custom('a', long)]);
    const second = copyName(long, [custom('a', long), custom('b', first)]);
    expect(first).toHaveLength(80);
    expect(first.endsWith(' copy')).toBe(true);
    expect(second.endsWith(' copy 2')).toBe(true);
    expect(second).toHaveLength(80);
  });

  it('caps custom themes, counting entries this build cannot read', () => {
    const full = Array.from({ length: MAX_CUSTOM_THEMES - 1 }, (_, i) => custom(`custom-${i}`));
    const newer = { version: 1, id: 'custom-new', name: 'Newer', colors: { light: {}, dark: {} } };
    expect(planThemesWrite(full, [newer])).toMatchObject({ ok: true });
    const over = planThemesWrite([...full, custom('custom-x')], [newer]);
    expect(!over.ok && over.error).toMatch(/Delete one first/);
  });

  it('keeps unreadable entries, and refuses to write over one the server would reject', () => {
    const newer = { version: 1, id: 'custom-new', name: 'Newer', colors: { light: {}, dark: {} } };
    const plan = planThemesWrite([custom('custom-a')], [custom('custom-a'), newer]);
    expect(plan.ok && plan.custom).toEqual([custom('custom-a'), newer]);
    const v2 = planThemesWrite([custom('custom-a')], [{ version: 2, id: 'custom-v2' }]);
    expect(!v2.ok && v2.error).toMatch(/newer version/);
    const dup = planThemesWrite([custom('custom-new')], [newer]);
    expect(!dup.ok && dup.error).toMatch(/share an id/);
  });

  it('puts an edit of a built-in theme on a new copy', () => {
    const edit = editSeed(
      defaultTheme,
      'light',
      'background',
      'oklch(0.97 0.02 90)',
      [],
      () => 'custom-new',
    );
    expect(edit.created).toBe(true);
    expect(edit.theme.id).toBe('custom-new');
    expect(edit.theme.name).toBe('Default copy');
    expect(edit.theme.colors.light.surfaceApp).toBe('oklch(0.97 0.02 90)');
    expect(edit.theme.colors.dark).toEqual(defaultTheme.colors.dark);
    expect(edit.issues).toEqual([]);
    expect(edit.mode).toBe('light');
    expect(isBuiltInThemeId('default')).toBe(true);
  });

  it('edits a custom theme in place and reports contrast problems for that mode', () => {
    const mine = custom('custom-a', 'Mine');
    const edit = editSeed(mine, 'dark', 'foreground', 'oklch(0.3 0 0)', [mine], () => 'unused');
    expect(edit.created).toBe(false);
    expect(edit.theme.id).toBe('custom-a');
    expect(edit.issues.length).toBeGreaterThan(0);
    expect(edit.issues.every((issue) => issue.mode === 'dark')).toBe(true);
    const lines = summarizeIssues(edit.issues);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[0]).toMatch(/:1, needs 4\.5:1$/);
  });

  it('copies keep every token but take a new id', () => {
    const paper = BUILT_IN_THEMES[1]!;
    const copy = copyTheme(paper, [], 'custom-p');
    expect(copy).toEqual({ ...paper, id: 'custom-p', name: 'Paper copy' });
    expect(reservedThemeIds([copy.id])).toEqual([
      'default',
      'paper',
      'contrast',
      'frost',
      'custom-p',
    ]);
  });

  it('reset keeps the mode', () => {
    const defaults = defaultUserSetting('appearance');
    const current = { ...defaults, themeMode: 'dark' as const, themeId: 'paper', glass: true };
    expect(resetAppearance(current, defaults)).toEqual({ ...defaults, themeMode: 'dark' });
  });

  it('skips stored themes that no longer parse', () => {
    expect(readCustomThemes([custom('custom-a'), { id: 'broken' }])).toEqual([custom('custom-a')]);
  });

  it('names export files after the theme', () => {
    expect(themeFileName(custom('x', 'My Night Theme!'))).toBe('my-night-theme.theme.json');
  });
});
