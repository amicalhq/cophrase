// SPDX-License-Identifier: AGPL-3.0-only

import {
  createUserSettingsCollection,
  createUserSettingsStore,
  ownUserScopes,
  type UserSettingsStore,
} from '@cophrase/client';
import { HOME_SETTING_KEYS, type UserSettingKey, type UserSettingValue } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useCallback, useSyncExternalStore } from 'react';
import { useSettingsScope, type SettingsScope } from './workspace/scope.tsx';
import { homeApi } from './workspace/set.ts';
import { useSession } from './data.ts';

let store: { userId: Id<'usr'>; settings: UserSettingsStore } | undefined;

/** The settings store for this page and user, created on first use. */
export function settingsStore(userId: Id<'usr'>): UserSettingsStore {
  if (store?.userId === userId) return store.settings;
  // UI settings live in the home (with several workspaces, the home's own client).
  const api = homeApi();
  const collection = createUserSettingsCollection(
    api,
    async () => ownUserScopes(await api.session.get()),
    { gcTime: 0 },
  );
  void collection.preload();
  store = { userId, settings: createUserSettingsStore(collection, userId) };
  return store.settings;
}

/**
 * A workspace's own settings store (several workspaces): keys that stay per workspace
 * (`general`, `screener`, `compose`, `privacy`, `calendar`, `ai`) as its settings pages edit them.
 */
const workspaceSettings = new Map<string, UserSettingsStore>();
function workspaceSettingsStore(scope: SettingsScope, userId: Id<'usr'>): UserSettingsStore {
  let found = workspaceSettings.get(scope.key);
  if (!found) {
    const collection = createUserSettingsCollection(
      scope.api,
      async () => ownUserScopes(await scope.api.session.get()),
      { id: `user-setting:${scope.key}`, gcTime: 0 },
    );
    void collection.preload();
    found = createUserSettingsStore(collection, userId);
    workspaceSettings.set(scope.key, found);
  }
  return found;
}

const HOME_KEYS: ReadonlySet<string> = new Set(HOME_SETTING_KEYS);

/**
 * The settings store once the session is known; undefined while it loads. On a workspace's
 * settings pages, its own store for the keys kept per workspace (UI settings stay the home's).
 */
export function useUserSettingsStore(key?: UserSettingKey): UserSettingsStore | undefined {
  const session = useSession();
  const scope = useSettingsScope();
  if (!session.data) return undefined;
  if (scope.key && key !== undefined && !HOME_KEYS.has(key))
    return workspaceSettingsStore(scope, session.data.user.id);
  return settingsStore(session.data.user.id);
}

const noopSubscribe = () => () => {};

export interface UserSettingHandle<K extends UserSettingKey> {
  /** The synced value with defaults merged in; the defaults until the first sync. */
  value: UserSettingValue<K>;
  /** The first sync finished, so `value` reflects the server. */
  ready: boolean;
  /** The server holds a value for this key (otherwise `value` is all defaults). */
  stored: boolean;
  /** Merges into the current value and saves it. */
  patch: (patch: Partial<UserSettingValue<K>>) => Promise<void>;
  set: (value: UserSettingValue<K>) => Promise<void>;
}

/** Reads and writes one user setting through the change feed. */
export function useUserSetting<K extends UserSettingKey>(
  key: K,
  defaults: UserSettingValue<K>,
): UserSettingHandle<K> {
  const settings = useUserSettingsStore(key);
  const subscribe = useCallback(
    (listener: () => void) => (settings ? settings.subscribe(listener) : noopSubscribe()),
    [settings],
  );
  const value = useSyncExternalStore(
    subscribe,
    () => (settings ? settings.get(key) : defaults),
    () => defaults,
  );
  const ready = useSyncExternalStore(
    subscribe,
    () => settings?.isReady() ?? false,
    () => false,
  );
  const stored = useSyncExternalStore(
    subscribe,
    () => settings?.isStored(key) ?? false,
    () => false,
  );
  const patch = useCallback(
    (next: Partial<UserSettingValue<K>>) =>
      settings ? settings.patch(key, next) : Promise.reject(new Error('Settings are not loaded')),
    [settings, key],
  );
  const set = useCallback(
    (next: UserSettingValue<K>) =>
      settings ? settings.set(key, next) : Promise.reject(new Error('Settings are not loaded')),
    [settings, key],
  );
  return { value, ready, stored, patch, set };
}
