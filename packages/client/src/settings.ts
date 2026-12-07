// SPDX-License-Identifier: AGPL-3.0-only

// User settings through the change feed: a synced `user_setting` collection and a small store
// on top of it. Keys never written have no row; reads merge in the contract defaults, so an
// unset key, a partial value or an invalid value all resolve cleanly.
import {
  NOTIFICATION_COMMANDS,
  NOTIFICATION_ENTITIES,
  Notification,
  SETTINGS_COMMANDS,
  SETTINGS_ENTITIES,
  USER_SETTINGS,
  UserSetting,
  defaultUserSetting,
  type Scope,
  type UserSettingKey,
  type UserSettingValue,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from './api.ts';
import { ApiClientError } from './errors.ts';
import {
  createSyncedCollection,
  type SyncedCollection,
  type SyncedCollectionConfig,
} from './sync/synced-collection.ts';

export type UserSettingsCollection = SyncedCollection<UserSetting, UserSettingKey>;
export type NotificationsCollection = SyncedCollection<Notification, Id<'ntf'>>;

/** Settings and notifications are per user: the session's own `user` scope. */
export function ownUserScopes(session: {
  user: { id: string };
  scopes: readonly Scope[];
}): Scope[] {
  return session.scopes.filter((scope) => scope.type === 'user' && scope.id === session.user.id);
}

export function createUserSettingsCollection(
  api: ApiClient,
  scopes: SyncedCollectionConfig<UserSetting, UserSettingKey>['scopes'],
  overrides: Partial<SyncedCollectionConfig<UserSetting, UserSettingKey>> = {},
): UserSettingsCollection {
  const write = (row: UserSetting) => ({
    type: SETTINGS_COMMANDS.update,
    payload: { key: row.key, value: row.value },
  });
  return createSyncedCollection<UserSetting, UserSettingKey>({
    id: SETTINGS_ENTITIES.userSetting,
    api,
    entity: SETTINGS_ENTITIES.userSetting,
    scopes,
    parse: (data) => UserSetting.parse(data),
    getKey: (row) => row.key,
    commands: { insert: write, update: write },
    ...overrides,
  });
}

export function createNotificationsCollection(
  api: ApiClient,
  scopes: SyncedCollectionConfig<Notification, Id<'ntf'>>['scopes'],
  overrides: Partial<SyncedCollectionConfig<Notification, Id<'ntf'>>> = {},
): NotificationsCollection {
  return createSyncedCollection<Notification, Id<'ntf'>>({
    id: NOTIFICATION_ENTITIES.notification,
    api,
    entity: NOTIFICATION_ENTITIES.notification,
    scopes,
    parse: (data) => Notification.parse(data),
    getKey: (row) => row.id,
    ...overrides,
  });
}

/**
 * Claims notifications for this device (first claim wins) and returns the ids it now holds;
 * show an OS notification only for those. Web tabs claim at once, the desktop main process
 * after a 2 s delay, so one device notifies.
 */
export async function claimNotifications(
  api: ApiClient,
  ids: readonly Id<'ntf'>[],
  deviceId: string,
): Promise<Id<'ntf'>[]> {
  const response = await api.commands.send({
    type: NOTIFICATION_COMMANDS.claim,
    payload: { ids, deviceId },
  });
  if (response.status !== 'applied') throw ApiClientError.fromResponse(409, response.error);
  return (response.result as { claimed: Id<'ntf'>[] }).claimed;
}

/** Marks notifications read (dismissed). Unknown or already dismissed ids are ignored. */
export async function dismissNotifications(
  api: ApiClient,
  ids: readonly Id<'ntf'>[],
): Promise<void> {
  const response = await api.commands.send({
    type: NOTIFICATION_COMMANDS.dismiss,
    payload: { ids },
  });
  if (response.status !== 'applied') throw ApiClientError.fromResponse(409, response.error);
}

/**
 * A stored row's value merged with the defaults: absent fields take their default and a value
 * that does not validate falls back to all defaults.
 */
export function resolveUserSetting<K extends UserSettingKey>(
  key: K,
  row: Pick<UserSetting, 'value'> | undefined,
): UserSettingValue<K> {
  if (!row) return defaultUserSetting(key);
  const parsed = USER_SETTINGS[key].safeParse(row.value ?? {});
  return (parsed.success ? parsed.data : defaultUserSetting(key)) as UserSettingValue<K>;
}

export interface UserSettingsStore {
  /**
   * The key's value with defaults merged in (optimistic writes included). The same object is
   * returned until the stored row changes.
   */
  get<K extends UserSettingKey>(key: K): UserSettingValue<K>;
  /** Whether the server has a stored row for the key (false until synced, or when unset). */
  isStored(key: UserSettingKey): boolean;
  /** The first sync finished, so `get` reflects the server. */
  isReady(): boolean;
  /** Calls `listener` on every change to any setting; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  /**
   * Writes the whole value of a key (validated by its schema; throws `ZodError` on an invalid
   * value). Resolves when the server has accepted it; rejects and rolls back otherwise.
   */
  set<K extends UserSettingKey>(key: K, value: UserSettingValue<K>): Promise<void>;
  /** Merges `patch` into the current value of a key, then writes it. */
  patch<K extends UserSettingKey>(key: K, patch: Partial<UserSettingValue<K>>): Promise<void>;
}

export function createUserSettingsStore(
  collection: UserSettingsCollection,
  userId: Id<'usr'>,
): UserSettingsStore {
  // `get` returns the same object until the row changes, so it can back `useSyncExternalStore`.
  const resolved = new Map<UserSettingKey, { row: UserSetting | undefined; value: unknown }>();
  const store: UserSettingsStore = {
    get: <K extends UserSettingKey>(key: K) => {
      const row = collection.get(key);
      const cached = resolved.get(key);
      if (cached && cached.row === row) return cached.value as UserSettingValue<K>;
      const value = resolveUserSetting(key, row);
      resolved.set(key, { row, value });
      return value;
    },
    isStored: (key) => collection.has(key),
    isReady: () => collection.utils.status.get().ready,
    subscribe(listener) {
      const changes = collection.subscribeChanges(listener);
      const status = collection.utils.status.subscribe(listener);
      return () => {
        changes.unsubscribe();
        status();
      };
    },
    async set(key, value) {
      const parsed = USER_SETTINGS[key].parse(value);
      const existing = collection.get(key);
      const transaction = existing
        ? collection.update(key, (draft) => {
            draft.value = parsed;
          })
        : collection.insert({ key, userId, value: parsed, revision: 0 });
      await transaction.when('settled');
    },
    patch: (key, patch) => store.set(key, { ...store.get(key), ...patch }),
  };
  return store;
}

/**
 * Fills an unset `user_settings.appearance` from the color scheme cached in local storage on
 * this device. Runs once the first sync finished; does nothing when the server already holds an
 * appearance row (the server wins) or the cached value is the default or not a valid theme
 * mode. Returns whether it wrote.
 */
export async function adoptCachedColorScheme(
  store: UserSettingsStore,
  cachedThemeMode: unknown,
): Promise<boolean> {
  if (!store.isReady() || store.isStored('appearance')) return false;
  const parsed = USER_SETTINGS.appearance.shape.themeMode.safeParse(cachedThemeMode);
  if (!parsed.success || parsed.data === store.get('appearance').themeMode) return false;
  await store.patch('appearance', { themeMode: parsed.data });
  return true;
}
