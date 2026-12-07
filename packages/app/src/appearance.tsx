// SPDX-License-Identifier: AGPL-3.0-only

import { adoptCachedColorScheme } from '@cophrase/client';
import {
  CustomThemeEntry,
  MAX_CUSTOM_THEMES,
  defaultUserSetting,
  type UserSettingValue,
} from '@cophrase/contracts';
import {
  COLOR_SCHEME_STORAGE_KEY,
  findTheme,
  resolveTheme,
  safeParseTheme,
  type ColorSchemePreference,
  type DensityName,
  type Theme,
} from '@cophrase/theme';
import { ThemeProvider, toast } from '@cophrase/ui';
import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { useUserSetting, useUserSettingsStore } from './settings.ts';
import { UserFacingError } from './errors.ts';

type Appearance = UserSettingValue<'appearance'>;

/** Settings store the theme's density names directly (compact, default). */
export function toThemeDensity(density: Appearance['density']): DensityName {
  return density;
}
export function toSettingDensity(density: DensityName): Appearance['density'] {
  return density;
}

function cachedThemeMode(): string | null {
  try {
    return globalThis.localStorage?.getItem(COLOR_SCHEME_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export const DEFAULT_APPEARANCE = defaultUserSetting('appearance');
const DEFAULT_THEMES = defaultUserSetting('themes');

/** Stored custom themes that pass the theme schema; anything else is skipped, not fatal. */
export function readCustomThemes(stored: readonly unknown[]): Theme[] {
  const themes: Theme[] = [];
  for (const entry of stored) {
    const parsed = safeParseTheme(entry);
    if (parsed.success) themes.push(parsed.data);
  }
  return themes;
}

export type ThemesWritePlan = { ok: true; custom: unknown[] } | { ok: false; error: string };

/**
 * The `themes` value to write for a new list of readable themes. Stored entries this build
 * can't read are kept as they are; when one of them would not pass the server's checks (a
 * newer format), nothing is written rather than dropping it. The cap and unique ids count
 * every entry, readable or not.
 */
export function planThemesWrite(
  themes: readonly Theme[],
  stored: readonly unknown[],
): ThemesWritePlan {
  const unreadable = stored.filter((entry) => !safeParseTheme(entry).success);
  if (unreadable.some((entry) => !CustomThemeEntry.safeParse(entry).success))
    return {
      ok: false,
      error:
        'Some of your themes were saved by a newer version of CoPhrase. Update to change themes.',
    };
  const custom = [...themes, ...unreadable];
  if (custom.length > MAX_CUSTOM_THEMES)
    return {
      ok: false,
      error: `You have ${MAX_CUSTOM_THEMES} custom themes, the most you can keep. Delete one first.`,
    };
  const ids = custom.map((entry) => (entry as { id?: unknown }).id);
  if (new Set(ids).size !== ids.length)
    return { ok: false, error: 'Two themes share an id. Import the theme again.' };
  return { ok: true, custom };
}

/** Every stored theme id, readable or not, so a new or imported theme never reuses one. */
function storedIds(stored: readonly unknown[]): string[] {
  return stored.flatMap((entry) => {
    const id = (entry as { id?: unknown } | null)?.id;
    return typeof id === 'string' ? [id] : [];
  });
}

/** The theme to paint; a stored value that can't be applied falls back instead of throwing. */
function safeResolve(appearance: Appearance, custom: readonly Theme[]): Theme {
  try {
    return resolveTheme(appearance, custom);
  } catch {
    return findTheme(appearance.themeId, custom);
  }
}

export interface AppearanceContextValue {
  appearance: Appearance;
  /** Settings have synced, so `appearance` and `customThemes` reflect the server. */
  ready: boolean;
  patchAppearance: (patch: Partial<Appearance>) => Promise<void>;
  setAppearance: (value: Appearance) => Promise<void>;
  customThemes: readonly Theme[];
  /** Ids a new theme must not take: built-in ones are checked separately. */
  storedThemeIds: readonly string[];
  /**
   * Writes the custom theme list, then (when given) selects a theme. Rejects with a readable
   * message, before writing anything, when the list can't be saved.
   */
  saveThemes: (themes: readonly Theme[], select?: string) => Promise<void>;
  /** The selected theme before the user's accent, radius and font. */
  selectedTheme: Theme;
  /** What the app paints. */
  resolvedTheme: Theme;
}

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

export function useAppearance(): AppearanceContextValue {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error('useAppearance must be used inside <AppearanceProvider>');
  return value;
}

/**
 * The theme provider, driven by `user_settings.appearance` and `user_settings.themes`. Until
 * settings load (or when the server holds neither) the provider's localStorage cache decides,
 * so the first paint already has the right theme; stored values then replace the cache. A
 * color scheme chosen before settings synced is uploaded once.
 */
export function AppearanceProvider({ children }: { children: ReactNode }) {
  const appearanceSetting = useUserSetting('appearance', DEFAULT_APPEARANCE);
  const themesSetting = useUserSetting('themes', DEFAULT_THEMES);
  const { value, stored, ready, patch, set } = appearanceSetting;
  const store = useUserSettingsStore();

  useEffect(() => {
    if (store) void adoptCachedColorScheme(store, cachedThemeMode()).catch(() => {});
  }, [store, ready, stored]);

  const onPreferenceChange = useCallback(
    (themeMode: ColorSchemePreference) =>
      void patch({ themeMode }).catch(() => toast('Couldn’t save the appearance')),
    [patch],
  );
  const onDensityChange = useCallback(
    (density: DensityName) =>
      void patch({ density: toSettingDensity(density) }).catch(() =>
        toast('Couldn’t save the appearance'),
      ),
    [patch],
  );

  const customThemes = useMemo(
    () => readCustomThemes(themesSetting.value.custom),
    [themesSetting.value],
  );
  const selectedTheme = useMemo(
    () => findTheme(value.themeId, customThemes),
    [value.themeId, customThemes],
  );
  const resolvedTheme = useMemo(() => safeResolve(value, customThemes), [value, customThemes]);
  // Once settings have synced the resolved theme wins, even with nothing stored (the default):
  // a theme cached for another account on this device must not linger.
  const synced = ready || stored || themesSetting.stored;

  const setThemes = themesSetting.set;
  const storedThemes = themesSetting.value.custom;
  const storedThemeIds = useMemo(() => storedIds(storedThemes), [storedThemes]);
  // The list first, then the selection, so a theme is never selected before it exists.
  const saveThemes = useCallback(
    async (themes: readonly Theme[], select?: string) => {
      const plan = planThemesWrite(themes, storedThemes);
      if (!plan.ok) throw new UserFacingError(plan.error);
      await setThemes({ custom: plan.custom });
      if (select) await patch({ themeId: select });
    },
    [setThemes, storedThemes, patch],
  );

  // Frosted surfaces are opt-in; Home reads the flag from the root element.
  useEffect(() => {
    const root = document.documentElement;
    if (value.glass) root.dataset['glass'] = '';
    else delete root.dataset['glass'];
  }, [value.glass]);

  const context = useMemo<AppearanceContextValue>(
    () => ({
      appearance: value,
      ready,
      patchAppearance: patch,
      setAppearance: set,
      customThemes,
      storedThemeIds,
      saveThemes,
      selectedTheme,
      resolvedTheme,
    }),
    [
      value,
      ready,
      patch,
      set,
      customThemes,
      storedThemeIds,
      saveThemes,
      selectedTheme,
      resolvedTheme,
    ],
  );

  return (
    <AppearanceContext.Provider value={context}>
      <ThemeProvider
        syncedPreference={stored ? value.themeMode : undefined}
        syncedDensity={stored ? toThemeDensity(value.density) : undefined}
        syncedTheme={synced ? resolvedTheme : undefined}
        onPreferenceChange={onPreferenceChange}
        onDensityChange={onDensityChange}
      >
        {children}
      </ThemeProvider>
    </AppearanceContext.Provider>
  );
}
