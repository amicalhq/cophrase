// SPDX-License-Identifier: AGPL-3.0-only

import { USER_SETTINGS, defaultUserSetting } from '@cophrase/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from './api.ts';
import {
  claimNotifications,
  createNotificationsCollection,
  createUserSettingsCollection,
  createUserSettingsStore,
  dismissNotifications,
  adoptCachedColorScheme,
  ownUserScopes,
  resolveUserSetting,
  type NotificationsCollection,
  type UserSettingsCollection,
} from './settings.ts';
import { FakeServer } from './testing/fake-server.ts';

const APPEARANCE = defaultUserSetting('appearance');

const open: (UserSettingsCollection | NotificationsCollection)[] = [];
afterEach(async () => {
  for (const collection of open.splice(0)) await collection.cleanup();
});

async function setup(server = new FakeServer()) {
  const api = createApiClient(server.transport());
  const collection = createUserSettingsCollection(
    api,
    async () => ownUserScopes(await api.session.get()),
    { pollIntervalMs: 0, retryBaseMs: 10, retryMaxMs: 20, confirmTimeoutMs: 1000 },
  );
  open.push(collection);
  await collection.preload();
  return { server, api, collection, store: createUserSettingsStore(collection, server.userId) };
}

describe('resolveUserSetting', () => {
  it('returns contract defaults for an unset key', () => {
    for (const key of Object.keys(USER_SETTINGS) as (keyof typeof USER_SETTINGS)[]) {
      expect(resolveUserSetting(key, undefined)).toEqual(defaultUserSetting(key));
    }
    expect(defaultUserSetting('appearance')).toEqual({
      themeMode: 'system',
      density: 'default',
      themeId: 'default',
      accent: null,
      radius: 'default',
      font: 'inter',
      glass: false,
    });
  });

  it('merges a partial stored value with defaults and survives an invalid one', () => {
    expect(resolveUserSetting('appearance', { value: { themeMode: 'dark' } })).toEqual({
      ...APPEARANCE,
      themeMode: 'dark',
      density: 'default',
    });
    expect(resolveUserSetting('appearance', { value: { themeMode: 'nope' } })).toEqual(
      defaultUserSetting('appearance'),
    );
    expect(resolveUserSetting('home', { value: null })).toEqual(defaultUserSetting('home'));
  });
});

describe('user settings store', () => {
  it('reads defaults before anything is stored', async () => {
    const { store } = await setup();
    expect(store.isReady()).toBe(true);
    expect(store.isStored('appearance')).toBe(false);
    expect(store.get('layout')).toEqual(defaultUserSetting('layout'));
  });

  it('returns a stable object until the row changes', async () => {
    const { store } = await setup();
    expect(store.get('layout')).toBe(store.get('layout'));
    const before = store.get('appearance');
    await store.set('appearance', { ...APPEARANCE, themeMode: 'dark', density: 'default' });
    const after = store.get('appearance');
    expect(after).not.toBe(before);
    expect(store.get('appearance')).toBe(after);
  });

  it('writes through the feed, patches, and notifies subscribers', async () => {
    const { store, server } = await setup();
    let calls = 0;
    const off = store.subscribe(() => (calls += 1));
    await store.set('appearance', { ...APPEARANCE, themeMode: 'dark', density: 'default' });
    expect(store.get('appearance').themeMode).toBe('dark');
    expect(store.isStored('appearance')).toBe(true);
    await store.patch('appearance', { density: 'compact' });
    expect(store.get('appearance')).toEqual({
      ...APPEARANCE,
      themeMode: 'dark',
      density: 'compact',
    });
    expect(calls).toBeGreaterThan(0);
    off();
    expect(server.requests.some((r) => r.path.startsWith('/v1/snapshot?entity=user_setting'))).toBe(
      true,
    );
  });

  it('rejects an invalid value without sending it', async () => {
    const { store, server } = await setup();
    const before = server.requests.length;
    await expect(store.set('appearance', { themeMode: 'plaid' } as never)).rejects.toThrow();
    expect(server.requests.length).toBe(before);
  });

  it('rolls back an optimistic write the server rejects', async () => {
    const { store, server } = await setup();
    server.rejectNextCommand('bad_request', 'nope');
    await expect(
      store.set('appearance', { ...APPEARANCE, themeMode: 'dark', density: 'default' }),
    ).rejects.toThrow();
    expect(store.get('appearance').themeMode).toBe('system');
  });

  it('picks up a write made from another client', async () => {
    const first = await setup();
    const api = createApiClient(first.server.transport());
    const second = createUserSettingsCollection(
      api,
      async () => ownUserScopes(await api.session.get()),
      { pollIntervalMs: 0 },
    );
    open.push(second);
    await second.preload();
    const other = createUserSettingsStore(second, first.server.userId);
    await other.set('layout', { splits: [], showOther: false, sidebar: [] });
    await first.collection.utils.pull();
    expect(first.store.get('layout').showOther).toBe(false);
  });
});

describe('appearance from the cached color scheme', () => {
  it('uploads a cached theme mode once, when the server has none', async () => {
    const { store } = await setup();
    expect(await adoptCachedColorScheme(store, 'dark')).toBe(true);
    expect(store.get('appearance').themeMode).toBe('dark');
    // The server now has a row, so a second run (even with another cached value) is a no-op.
    expect(await adoptCachedColorScheme(store, 'light')).toBe(false);
    expect(store.get('appearance').themeMode).toBe('dark');
  });

  it('keeps the server value when one exists', async () => {
    const { store } = await setup();
    await store.set('appearance', { ...APPEARANCE, themeMode: 'light', density: 'default' });
    expect(await adoptCachedColorScheme(store, 'dark')).toBe(false);
    expect(store.get('appearance').themeMode).toBe('light');
  });

  it('ignores the default, junk and a missing cache', async () => {
    const { store, server } = await setup();
    const before = server.requests.length;
    expect(await adoptCachedColorScheme(store, 'system')).toBe(false);
    expect(await adoptCachedColorScheme(store, 'purple')).toBe(false);
    expect(await adoptCachedColorScheme(store, null)).toBe(false);
    expect(server.requests.length).toBe(before);
  });
});

describe('notifications client helpers', () => {
  it('follows the notification feed', async () => {
    const server = new FakeServer();
    const api = createApiClient(server.transport());
    const collection = createNotificationsCollection(
      api,
      async () => ownUserScopes(await api.session.get()),
      { pollIntervalMs: 0 },
    );
    open.push(collection);
    await collection.preload();
    expect(collection.size).toBe(0);
    const row = server.notify({
      kind: 'snooze_wake',
      threadId: 'thr_00000000000000000000000000',
      subject: 'Back again',
    });
    await vi.waitFor(() => expect(collection.get(row.id)?.data.kind).toBe('snooze_wake'));
    // First claim wins; unknown ids are ignored.
    await expect(
      claimNotifications(api, [row.id, 'ntf_00000000000000000000000000'], 'client-0001'),
    ).resolves.toEqual([row.id]);
    await expect(claimNotifications(api, [row.id], 'client-0002')).resolves.toEqual([]);
    await dismissNotifications(api, [row.id]);
    await vi.waitFor(() => expect(collection.get(row.id)?.dismissedAt).not.toBeNull());
  });
});
