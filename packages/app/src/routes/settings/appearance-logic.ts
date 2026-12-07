// SPDX-License-Identifier: AGPL-3.0-only

// Pure helpers behind the Appearance page: copying and editing custom themes, the theme cap,
// and how contrast problems are described.
import { MAX_CUSTOM_THEMES, type UserSettingValue } from '@cophrase/contracts';
import {
  BUILT_IN_THEMES,
  isBuiltInThemeId,
  randomThemeId,
  themeContrastIssues,
  themeSeeds,
  withSeeds,
  type ContrastIssue,
  type Theme,
  type ThemeMode,
  type ThemeSeeds,
} from '@cophrase/theme';

type Appearance = UserSettingValue<'appearance'>;

export { MAX_CUSTOM_THEMES };

/** Ids an imported or new theme must not take: built-in ones and every stored one. */
export function reservedThemeIds(stored: readonly string[]): string[] {
  return [...BUILT_IN_THEMES.map((theme) => theme.id), ...stored];
}

/** A fresh custom theme id that no built-in or stored theme uses. */
export function uniqueThemeId(stored: readonly string[]): string {
  const taken = new Set(reservedThemeIds(stored));
  let id = randomThemeId();
  while (taken.has(id)) id = randomThemeId();
  return id;
}

/** "Paper copy", then "Paper copy 2", … so names stay unique. */
export function copyName(name: string, custom: readonly Theme[]): string {
  const taken = new Set(custom.map((theme) => theme.name));
  const stem = name.replace(/ copy( \d+)?$/, '');
  // Names are at most 80 characters: shorten the stem, never the suffix, so each try differs.
  const withSuffix = (suffix: string) => `${stem.slice(0, 80 - suffix.length)}${suffix}`;
  for (let n = 1; ; n++) {
    const next = withSuffix(n === 1 ? ' copy' : ` copy ${n}`);
    if (!taken.has(next)) return next;
  }
}

/** A custom copy of `source` with a fresh id. */
export function copyTheme(source: Theme, custom: readonly Theme[], id: string): Theme {
  return { ...structuredClone(source), id, name: copyName(source.name, custom) };
}

export function replaceTheme(custom: readonly Theme[], theme: Theme): Theme[] {
  return custom.map((existing) => (existing.id === theme.id ? theme : existing));
}

export interface SeedEdit {
  /** The theme to save: the edited custom theme, or a new copy of a built-in one. */
  theme: Theme;
  /** True when `theme` is a new copy (the selected theme was built in). */
  created: boolean;
  /** The mode whose colors changed. */
  mode: ThemeMode;
  /** Contrast problems in the edited mode; saving waits for confirmation when non-empty. */
  issues: ContrastIssue[];
}

/**
 * Changing a background or foreground color: one mode's colors are re-derived from the new
 * seed. Built-in themes are never changed; the edit lands on a new custom copy.
 */
export function editSeed(
  selected: Theme,
  mode: ThemeMode,
  seed: keyof ThemeSeeds,
  value: string,
  custom: readonly Theme[],
  newId: () => string,
): SeedEdit {
  const created = isBuiltInThemeId(selected.id);
  const base = created ? copyTheme(selected, custom, newId()) : selected;
  const theme = withSeeds(base, mode, { ...themeSeeds(base, mode), [seed]: value });
  const issues = themeContrastIssues(theme).filter((issue) => issue.mode === mode);
  return { theme, created, mode, issues };
}

const TOKEN_LABELS: Partial<Record<ContrastIssue['token'], string>> = {
  textPrimary: 'Body text',
  textSecondary: 'Secondary text',
  textTertiary: 'Muted text',
  accentForeground: 'Button labels',
  focus: 'The focus ring',
};

const SURFACE_LABELS: Record<string, string> = {
  app: 'the page',
  sidebar: 'the sidebar',
  'selected on app': 'a selected row',
  'selected on sidebar': 'a selected sidebar item',
  'hover on app': 'a hovered row',
  overlay: 'menus',
  accent: 'the accent',
};

/** "Muted text on the sidebar: 3.9:1, needs 4.5:1". */
export function describeIssue(issue: ContrastIssue): string {
  const what = TOKEN_LABELS[issue.token] ?? issue.token;
  const where = SURFACE_LABELS[issue.surface] ?? issue.surface;
  return `${what} on ${where}: ${issue.ratio.toFixed(1)}:1, needs ${issue.required}:1`;
}

/** The worst few issues, one per token, for a short warning. */
export function summarizeIssues(issues: readonly ContrastIssue[], limit = 3): string[] {
  const worst = new Map<string, ContrastIssue>();
  for (const issue of issues) {
    const key = `${issue.mode}:${issue.token}`;
    const current = worst.get(key);
    if (!current || issue.ratio < current.ratio) worst.set(key, issue);
  }
  return [...worst.values()]
    .sort((a, b) => a.ratio / a.required - b.ratio / b.required)
    .slice(0, limit)
    .map(describeIssue);
}

/** Reset keeps the light/dark choice and the custom themes; everything else goes back. */
export function resetAppearance(current: Appearance, defaults: Appearance): Appearance {
  return { ...defaults, themeMode: current.themeMode };
}

/** A file name for an exported theme. */
export function themeFileName(theme: Theme): string {
  const slug = theme.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return `${slug || 'theme'}.theme.json`;
}
