// SPDX-License-Identifier: AGPL-3.0-only

import { defaultTheme } from './default-theme.ts';
import { isOklch } from './oklch.ts';
import { THEME_MODES, Theme, withAppDensity } from './schema.ts';

/** A CSS length in px, with rem and em at 16px. */
function radiusPx(length: string): number {
  const value = Number.parseFloat(length);
  return length.endsWith('px') ? value : value * 16;
}

/** Every color of a theme is `oklch()`, the only form the contrast checks can read. */
export function isOklchTheme(theme: Theme): boolean {
  return THEME_MODES.every((mode) => Object.values(theme.colors[mode]).every(isOklch));
}

/** Theme JSON for export: stable key order, two-space indent. */
export function exportTheme(theme: Theme): string {
  return `${JSON.stringify(theme, null, 2)}\n`;
}

export type ThemeImportResult = { ok: true; theme: Theme } | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first color that is present but not `oklch()`, as `light.accent` and its value. */
function firstNonOklch(colors: unknown): string | null {
  if (!isRecord(colors)) return null;
  for (const mode of THEME_MODES) {
    const tokens = colors[mode];
    if (!isRecord(tokens)) continue;
    for (const [token, value] of Object.entries(tokens)) {
      if (typeof value === 'string' && !isOklch(value))
        return `colors.${mode}.${token} is ${JSON.stringify(value.slice(0, 40))}`;
    }
  }
  return null;
}

/**
 * Read a theme file a user pasted or picked. Refuses anything that is not a valid version 1
 * theme with every color in `oklch()`, with a message that says what to fix. The imported
 * theme keeps its name; `reservedIds` (built-in and existing custom ids) get a fresh id.
 */
export function importTheme(
  text: string,
  options: { reservedIds?: Iterable<string>; newId?: () => string } = {},
): ThemeImportResult {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: 'That isn’t valid JSON. Paste a theme file exported from CoPhrase.',
    };
  }
  if (!isRecord(json))
    return { ok: false, error: 'A theme file is a JSON object with a name and colors.' };
  if (json['version'] !== 1)
    return {
      ok: false,
      error: `Unsupported theme version ${JSON.stringify(json['version'] ?? null)}; expected 1.`,
    };
  const nonOklch = firstNonOklch(json['colors']);
  if (nonOklch)
    return {
      ok: false,
      error: `Colors must be written as oklch(L C H), but ${nonOklch}.`,
    };
  const parsed = Theme.safeParse(withAppDensity(json));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join('.') : 'the file';
    return { ok: false, error: `Invalid theme: ${where}: ${issue?.message ?? 'not a theme'}.` };
  }
  const reserved = new Set(options.reservedIds ?? []);
  // Only the look travels: colors, and a corner radius within reason. Density, type size and
  // motion stay the app's, so a shared file can't make the app unusable.
  const theme: Theme = {
    ...defaultTheme,
    id: parsed.data.id,
    name: parsed.data.name,
    colors: parsed.data.colors,
    radius: radiusPx(parsed.data.radius) <= 16 ? parsed.data.radius : defaultTheme.radius,
  };
  if (reserved.has(theme.id)) theme.id = (options.newId ?? randomThemeId)();
  return { ok: true, theme };
}

/** A fresh custom theme id. */
export function randomThemeId(): string {
  const suffix = Array.from({ length: 12 }, () => Math.floor(Math.random() * 36).toString(36));
  return `custom-${suffix.join('')}`;
}
