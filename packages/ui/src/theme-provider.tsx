// SPDX-License-Identifier: AGPL-3.0-only

import {
  COLOR_SCHEME_STORAGE_KEY,
  colorSchemeScript,
  defaultTheme,
  safeParseTheme,
  themeToCss,
  type ColorSchemePreference,
  type DensityName,
  type Theme,
  type ThemeMode,
} from '@cophrase/theme';
import * as React from 'react';

const DENSITIES: readonly DensityName[] = ['compact', 'default'];
const STYLE_ID = 'cophrase-theme';
export { COLOR_SCHEME_STORAGE_KEY, colorSchemeScript };

/**
 * Write the theme's CSS variables into a `<style>` element in `<head>`. Light values
 * apply to `:root` and `.light`, dark values to `.dark`. Safe to call before React
 * renders (avoids a flash of unthemed content) and again on every change.
 */
export function applyThemeStyles(
  theme: Theme,
  density: DensityName = 'default',
  doc: Document = document,
) {
  let style = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = STYLE_ID;
    doc.head.prepend(style);
  }
  const css = themeToCss(theme, { lightSelector: ':root, .light', darkSelector: '.dark', density });
  if (style.textContent !== css) style.textContent = css;
}

/** Put `.dark` on the root element (never `.light`, see globals.css) and set `color-scheme`. */
export function applyColorMode(mode: ThemeMode, root: HTMLElement = document.documentElement) {
  root.classList.toggle('dark', mode === 'dark');
  root.style.colorScheme = mode;
}

function readPreference(
  storageKey: string,
  fallback: ColorSchemePreference,
): ColorSchemePreference {
  try {
    const value = globalThis.localStorage?.getItem(storageKey);
    return value === 'light' || value === 'dark' || value === 'system' ? value : fallback;
  } catch {
    return fallback;
  }
}

function readDensity(storageKey: string, fallback: DensityName): DensityName {
  try {
    const value = globalThis.localStorage?.getItem(`${storageKey}.density`);
    return DENSITIES.includes(value as DensityName) ? (value as DensityName) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The resolved theme (built-in or custom, with the user's accent, radius and font) as last
 * synced on this device, from `<storageKey>.theme`. Validated, because a bad cache must never
 * break startup; undefined when absent or invalid.
 */
export function readCachedTheme(storageKey: string = COLOR_SCHEME_STORAGE_KEY): Theme | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(`${storageKey}.theme`);
    if (!raw) return undefined;
    const parsed = safeParseTheme(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The cached density, for painting before the provider mounts. */
export function readCachedDensity(
  storageKey: string = COLOR_SCHEME_STORAGE_KEY,
  fallback: DensityName = 'default',
): DensityName {
  return readDensity(storageKey, fallback);
}

/**
 * Paint the cached theme and density before anything renders: the first frame already has the
 * user's colors, font and radius. The inline color-scheme script has set light or dark.
 */
export function applyCachedTheme(storageKey: string = COLOR_SCHEME_STORAGE_KEY, doc?: Document) {
  applyThemeStyles(
    readCachedTheme(storageKey) ?? defaultTheme,
    readDensity(storageKey, 'default'),
    doc,
  );
}

function writeCache(key: string, value: string) {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode); the choice still applies for this session.
  }
}

function systemMode(): ThemeMode {
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export interface ThemeContextValue {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  /** What the user chose. */
  preference: ColorSchemePreference;
  setPreference: (preference: ColorSchemePreference) => void;
  /** What is shown: the preference with `system` resolved. */
  mode: ThemeMode;
  density: DensityName;
  setDensity: (density: DensityName) => void;
}

const ThemeContext = React.createContext<ThemeContextValue | null>(null);

export interface ThemeProviderProps {
  children: React.ReactNode;
  theme?: Theme;
  defaultPreference?: ColorSchemePreference;
  density?: DensityName;
  /**
   * localStorage key for the light/dark/system choice (density uses `<key>.density`, the
   * resolved theme `<key>.theme`). It is the startup cache: the first paint reads it before
   * settings have synced. Set to `null` to not persist.
   */
  storageKey?: string | null;
  /**
   * The synced choice. When defined it replaces the cached value (and refreshes the cache);
   * leave it undefined until settings have loaded.
   */
  syncedPreference?: ColorSchemePreference | undefined;
  syncedDensity?: DensityName | undefined;
  /**
   * The synced theme, already resolved (built-in or custom, with the user's accent, radius and
   * font applied). When defined it replaces the current theme; leave it undefined until loaded.
   */
  syncedTheme?: Theme | undefined;
  /** Called when the user changes the choice, to save it to the synced setting. */
  onPreferenceChange?: (preference: ColorSchemePreference) => void;
  onDensityChange?: (density: DensityName) => void;
}

/** Applies a theme and light/dark/system mode at runtime as CSS variables. */
export function ThemeProvider({
  children,
  theme: initialTheme = defaultTheme,
  defaultPreference = 'system',
  density: initialDensity = 'default',
  storageKey = COLOR_SCHEME_STORAGE_KEY,
  syncedPreference,
  syncedDensity,
  syncedTheme,
  onPreferenceChange,
  onDensityChange,
}: ThemeProviderProps) {
  const [theme, setTheme] = React.useState(
    () => syncedTheme ?? (storageKey ? readCachedTheme(storageKey) : undefined) ?? initialTheme,
  );
  // The synced theme wins over the cache once it arrives, and refreshes the cache.
  React.useEffect(() => {
    if (!syncedTheme) return;
    setTheme(syncedTheme);
    if (storageKey) writeCache(`${storageKey}.theme`, JSON.stringify(syncedTheme));
  }, [syncedTheme, storageKey]);
  const [density, setDensityState] = React.useState<DensityName>(
    () => syncedDensity ?? (storageKey ? readDensity(storageKey, initialDensity) : initialDensity),
  );
  const [preference, setPreferenceState] = React.useState<ColorSchemePreference>(
    () =>
      syncedPreference ??
      (storageKey ? readPreference(storageKey, defaultPreference) : defaultPreference),
  );

  // The synced value wins over the cache once it arrives, and refreshes the cache.
  React.useEffect(() => {
    if (syncedPreference === undefined) return;
    setPreferenceState(syncedPreference);
    if (storageKey) writeCache(storageKey, syncedPreference);
  }, [syncedPreference, storageKey]);
  React.useEffect(() => {
    if (syncedDensity === undefined) return;
    setDensityState(syncedDensity);
    if (storageKey) writeCache(`${storageKey}.density`, syncedDensity);
  }, [syncedDensity, storageKey]);
  const [system, setSystem] = React.useState<ThemeMode>(systemMode);

  React.useEffect(() => {
    const query = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    if (!query) return;
    const onChange = () => setSystem(query.matches ? 'dark' : 'light');
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  const mode: ThemeMode = preference === 'system' ? system : preference;

  React.useInsertionEffect(() => {
    applyThemeStyles(theme, density);
  }, [theme, density]);

  React.useLayoutEffect(() => {
    applyColorMode(mode);
  }, [mode]);

  const setPreference = React.useCallback(
    (next: ColorSchemePreference) => {
      setPreferenceState(next);
      if (storageKey) writeCache(storageKey, next);
      onPreferenceChange?.(next);
    },
    [storageKey, onPreferenceChange],
  );

  const setDensity = React.useCallback(
    (next: DensityName) => {
      setDensityState(next);
      if (storageKey) writeCache(`${storageKey}.density`, next);
      onDensityChange?.(next);
    },
    [storageKey, onDensityChange],
  );

  const value = React.useMemo<ThemeContextValue>(
    () => ({ theme, setTheme, preference, setPreference, mode, density, setDensity }),
    [theme, preference, setPreference, mode, density, setDensity],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = React.useContext(ThemeContext);
  if (!value) throw new Error('useTheme must be used inside <ThemeProvider>');
  return value;
}
