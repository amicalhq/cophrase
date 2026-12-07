// SPDX-License-Identifier: AGPL-3.0-only

import { organizationKeys, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createEnvKeyProvider,
  KeyUnavailableError,
  type KeyProvider,
} from '../src/key-provider.ts';
import {
  OrganizationKeys,
  REWRAP_ORGANIZATION_KEYS_JOB,
  destroyOrganizationKey,
  rewrapOrganizationKeys,
} from '../src/organization-keys.ts';
import { createEventHub } from '../src/events.ts';
import { createPlatformModule } from '../src/modules/platform/index.ts';
import { DRIVERS, createTestDatabase } from './helpers.ts';

const V1 = randomBytes(32);
const V2 = randomBytes(32);
const aad = (organizationId: string) => new Uint8Array(Buffer.from(organizationId, 'utf8'));

/** A provider that counts unwraps (key service calls). */
function counting(provider: KeyProvider) {
  const calls = { wrap: 0, unwrap: 0 };
  const wrapped: KeyProvider = {
    id: provider.id,
    currentVersion: () => provider.currentVersion(),
    wrap: (key, data) => {
      calls.wrap += 1;
      return provider.wrap(key, data);
    },
    unwrap: (key, data) => {
      calls.unwrap += 1;
      return provider.unwrap(key, data);
    },
  };
  return { provider: wrapped, calls };
}

describe('environment key provider', () => {
  const provider = createEnvKeyProvider([
    { version: 2, key: V2 },
    { version: 1, key: V1 },
  ]);

  it('wraps under the first key and unwraps by the version it names', async () => {
    const dataKey = new Uint8Array(randomBytes(32));
    const org = newId('org');
    const wrapped = await provider.wrap(dataKey, aad(org));
    expect(wrapped.masterKeyVersion).toBe(2);
    expect(provider.currentVersion()).toBe(2);
    expect(Buffer.from(wrapped.wrapped).includes(Buffer.from(dataKey))).toBe(false);
    expect(Buffer.from(await provider.unwrap(wrapped, aad(org)))).toEqual(Buffer.from(dataKey));
    const old = await createEnvKeyProvider([{ version: 1, key: V1 }]).wrap(dataKey, aad(org));
    expect(Buffer.from(await provider.unwrap(old, aad(org)))).toEqual(Buffer.from(dataKey));
  });

  it('refuses another organization, a wrong key and an unknown version without key material', async () => {
    const dataKey = new Uint8Array(randomBytes(32));
    const org = newId('org');
    const wrapped = await provider.wrap(dataKey, aad(org));
    const errors = [
      await provider.unwrap(wrapped, aad(newId('org'))).catch((e: unknown) => e),
      await createEnvKeyProvider([{ version: 2, key: randomBytes(32) }])
        .unwrap(wrapped, aad(org))
        .catch((e: unknown) => e),
      await createEnvKeyProvider([{ version: 1, key: V1 }])
        .unwrap(wrapped, aad(org))
        .catch((e: unknown) => e),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(KeyUnavailableError);
      const message = (error as Error).message;
      for (const secret of [V1, V2, Buffer.from(dataKey)]) {
        expect(message).not.toContain(secret.toString('base64'));
        expect(message).not.toContain(secret.toString('hex'));
      }
    }
    expect((errors[2] as Error).message).toBe('Master key version 2 is not configured');
    const tampered = { ...wrapped, wrapped: Uint8Array.from(wrapped.wrapped) };
    tampered.wrapped[20]! ^= 1;
    await expect(provider.unwrap(tampered, aad(org))).rejects.toBeInstanceOf(KeyUnavailableError);
  });

  it('uses the first master key as current, and refuses bad keys', () => {
    const provider = createEnvKeyProvider([
      { version: 3, key: V2 },
      { version: 1, key: V1 },
    ]);
    expect(provider.currentVersion()).toBe(3);
    expect(() => createEnvKeyProvider([])).toThrow();
    expect(() => createEnvKeyProvider([{ version: 1, key: randomBytes(16) }])).toThrow();
    expect(() =>
      createEnvKeyProvider([
        { version: 1, key: V1 },
        { version: 1, key: V2 },
      ]),
    ).toThrow();
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`organization keys on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    const v1 = createEnvKeyProvider([{ version: 1, key: V1 }]);
    const v2 = createEnvKeyProvider([
      { version: 2, key: V2 },
      { version: 1, key: V1 },
    ]);

    const rowOf = async (organizationId: Id<'org'>) =>
      (
        await handle.db
          .select()
          .from(organizationKeys)
          .where(eq(organizationKeys.organizationId, organizationId))
      )[0];

    beforeAll(async () => {
      handle = await createTestDatabase(driver, []);
    });
    beforeEach(async () => {
      await handle.db.delete(organizationKeys);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('creates one data key per organization, wrapped with the organization as AAD', async () => {
      const keys = new OrganizationKeys({ provider: v1 });
      keys.attach(handle.db);
      const org = newId('org');
      expect(await keys.find(org)).toBeUndefined();
      const created = await keys.current(org);
      expect(created.generation).toBe(1);
      expect(created.key.byteLength).toBe(32);
      const row = await rowOf(org);
      expect(row?.masterKeyVersion).toBe(1);
      expect(Buffer.from(row!.wrappedKey).includes(Buffer.from(created.key))).toBe(false);
      // Another process reads the same key.
      const other = new OrganizationKeys({ provider: v1 });
      other.attach(handle.db);
      expect(Buffer.from((await other.current(org)).key)).toEqual(Buffer.from(created.key));
      expect(Buffer.from((await other.find(org))!.key)).toEqual(Buffer.from(created.key));
      // A second organization has its own key.
      const second = await keys.current(newId('org'));
      expect(Buffer.from(second.key)).not.toEqual(Buffer.from(created.key));
    });

    it('a wrapped key moved to another organization does not open', async () => {
      const keys = new OrganizationKeys({ provider: v1 });
      keys.attach(handle.db);
      const a = newId('org');
      const b = newId('org');
      await keys.current(a);
      await keys.current(b);
      const rowA = await rowOf(a);
      await handle.db
        .update(organizationKeys)
        .set({ wrappedKey: rowA!.wrappedKey })
        .where(eq(organizationKeys.organizationId, b));
      const fresh = new OrganizationKeys({ provider: v1 });
      fresh.attach(handle.db);
      await expect(fresh.find(b)).rejects.toBeInstanceOf(KeyUnavailableError);
      await expect(fresh.current(b)).rejects.toBeInstanceOf(KeyUnavailableError);
    });

    it('concurrent first uses agree on one key', async () => {
      const org = newId('org');
      const instances = Array.from({ length: 6 }, () => {
        const keys = new OrganizationKeys({ provider: v1 });
        keys.attach(handle.db);
        return keys;
      });
      const results = await Promise.all(
        instances.flatMap((keys) => [keys.current(org), keys.current(org)]),
      );
      const first = Buffer.from(results[0]!.key);
      for (const result of results) expect(Buffer.from(result.key)).toEqual(first);
      const rows = await handle.db
        .select()
        .from(organizationKeys)
        .where(eq(organizationKeys.organizationId, org));
      expect(rows).toHaveLength(1);
      // The key the database holds is the one everyone uses.
      const later = new OrganizationKeys({ provider: v1 });
      later.attach(handle.db);
      expect(Buffer.from((await later.find(org))!.key)).toEqual(first);
    });

    it('caches unwrapped keys briefly, and drops them on destroy', async () => {
      const { provider, calls } = counting(v1);
      const clock = { now: 1_000 };
      const keys = new OrganizationKeys({ provider, cacheTtlMs: 60_000, now: () => clock.now });
      keys.attach(handle.db);
      const org = newId('org');
      const created = await keys.current(org);
      expect(calls).toEqual({ wrap: 1, unwrap: 0 });
      await keys.current(org);
      await keys.find(org);
      expect(calls.unwrap).toBe(0);
      clock.now += 60_001;
      expect(Buffer.from((await keys.find(org))!.key)).toEqual(Buffer.from(created.key));
      expect(calls.unwrap).toBe(1);
      await keys.find(org);
      expect(calls.unwrap).toBe(1);
      // Concurrent misses share a lookup (one for find, one for current).
      keys.forget(org);
      await Promise.all([keys.find(org), keys.find(org), keys.current(org)]);
      expect(calls.unwrap).toBe(3);
      expect(await keys.destroy(org)).toBe(true);
      expect(await rowOf(org)).toBeUndefined();
      expect(await keys.find(org)).toBeUndefined();
      expect(await keys.destroy(org)).toBe(false);
      // The cache holds at most `maxCached` keys.
      const small = new OrganizationKeys({ provider, maxCached: 1 });
      small.attach(handle.db);
      const [x, y] = [newId('org'), newId('org')];
      await small.current(x);
      await small.current(y);
      const before = calls.unwrap;
      await small.find(x);
      expect(calls.unwrap).toBe(before + 1);
    });

    it('a key read while it is destroyed is not cached', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slow: KeyProvider = {
        ...v1,
        currentVersion: () => v1.currentVersion(),
        wrap: (key, data) => v1.wrap(key, data),
        unwrap: async (key, data) => {
          await gate;
          return v1.unwrap(key, data);
        },
      };
      const org = newId('org');
      const writer = new OrganizationKeys({ provider: v1 });
      writer.attach(handle.db);
      await writer.current(org);
      const keys = new OrganizationKeys({ provider: slow });
      keys.attach(handle.db);
      const reading = keys.find(org);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await keys.destroy(org);
      release();
      expect(await reading).toBeDefined();
      expect(await keys.find(org)).toBeUndefined();
    });

    it('does not cache a key read inside a transaction', async () => {
      const { provider, calls } = counting(v1);
      const keys = new OrganizationKeys({ provider });
      keys.attach(handle.db);
      const org = newId('org');
      await handle.db
        .transaction(async (tx) => {
          await keys.current(org, tx);
          throw new Error('rollback');
        })
        .catch(() => {});
      expect(await rowOf(org)).toBeUndefined();
      expect(await keys.find(org)).toBeUndefined();
      const created = await keys.current(org);
      expect(calls.wrap).toBe(2);
      expect(Buffer.from((await keys.find(org))!.key)).toEqual(Buffer.from(created.key));
    });

    it('destroyOrganizationKey removes only that organization', async () => {
      const keys = new OrganizationKeys({ provider: v1 });
      keys.attach(handle.db);
      const [a, b] = [newId('org'), newId('org')];
      await keys.current(a);
      await keys.current(b);
      expect(await destroyOrganizationKey(handle.db, a)).toBe(true);
      expect(await rowOf(a)).toBeUndefined();
      expect(await rowOf(b)).toBeDefined();
    });

    it('re-wrap asks a provider to refresh its current version first', async () => {
      const keys = new OrganizationKeys({ provider: v1 });
      keys.attach(handle.db);
      const org = newId('org');
      const original = Buffer.from((await keys.current(org)).key);
      // A key service whose primary version moved since the process learned it.
      let current = 1;
      const refreshing: KeyProvider = {
        id: 'service',
        currentVersion: () => current,
        refresh: () => {
          current = 2;
          return Promise.resolve();
        },
        wrap: (key, data) => v2.wrap(key, data),
        unwrap: (key, data) => v2.unwrap(key, data),
      };
      expect(await rewrapOrganizationKeys(handle.db, refreshing)).toEqual({
        rewrapped: 1,
        failed: 0,
        remaining: 0,
      });
      const row = await rowOf(org);
      expect(row?.masterKeyVersion).toBe(2);
      const fresh = new OrganizationKeys({ provider: v2 });
      fresh.attach(handle.db);
      expect(Buffer.from((await fresh.find(org))!.key)).toEqual(original);
    });

    it('master key rotation re-wraps data keys, resumably, and keeps them the same', async () => {
      const before = new OrganizationKeys({ provider: v1 });
      before.attach(handle.db);
      const orgs = Array.from({ length: 5 }, () => newId('org'));
      const original = new Map<Id<'org'>, Buffer>();
      for (const org of orgs) original.set(org, Buffer.from((await before.current(org)).key));

      // A run stopped part way leaves the rest for the next one.
      const controller = new AbortController();
      let unwraps = 0;
      const stopping: KeyProvider = {
        ...v2,
        id: 'env',
        currentVersion: () => v2.currentVersion(),
        wrap: (key, data) => v2.wrap(key, data),
        unwrap: (key, data) => {
          unwraps += 1;
          if (unwraps === 3) controller.abort();
          return v2.unwrap(key, data);
        },
      };
      await expect(
        rewrapOrganizationKeys(handle.db, stopping, { batchSize: 2, signal: controller.signal }),
      ).rejects.toThrow();
      const partial = await handle.db.select().from(organizationKeys);
      expect(partial.filter((row) => row.masterKeyVersion === 2)).toHaveLength(3);

      const after = new OrganizationKeys({ provider: v2 });
      after.attach(handle.db);
      expect(await after.rewrap({ batchSize: 2 })).toEqual({
        rewrapped: 2,
        failed: 0,
        remaining: 0,
      });
      expect(await after.rewrap()).toEqual({ rewrapped: 0, failed: 0, remaining: 0 });
      // Only the new master key is needed now, and every data key is unchanged.
      const onlyV2 = new OrganizationKeys({
        provider: createEnvKeyProvider([{ version: 2, key: V2 }]),
      });
      onlyV2.attach(handle.db);
      for (const org of orgs) {
        expect(Buffer.from((await onlyV2.find(org))!.key)).toEqual(original.get(org));
        expect((await rowOf(org))!.generation).toBe(1);
      }
    });

    it('rotation leaves keys it cannot open and reports them', async () => {
      const keys = new OrganizationKeys({ provider: v1 });
      keys.attach(handle.db);
      const org = newId('org');
      await keys.current(org);
      const v3 = createEnvKeyProvider([{ version: 3, key: randomBytes(32) }]);
      expect(await rewrapOrganizationKeys(handle.db, v3)).toEqual({
        rewrapped: 0,
        failed: 1,
        remaining: 1,
      });
      expect((await rowOf(org))!.masterKeyVersion).toBe(1);
    });

    it('the platform module registers rotation only with organization keys', () => {
      const keys = new OrganizationKeys({ provider: v1 });
      expect(Object.keys(createPlatformModule({ organizationKeys: keys }).jobs ?? {})).toContain(
        REWRAP_ORGANIZATION_KEYS_JOB,
      );
      expect(Object.keys(createPlatformModule().jobs ?? {})).not.toContain(
        REWRAP_ORGANIZATION_KEYS_JOB,
      );
    });
  });
}

describe('a destroyed data key across processes', () => {
  it('drops every process’s cached key at once', async () => {
    const database = await createTestDatabase(DRIVERS[0]!, []);
    try {
      const provider = createEnvKeyProvider([{ version: 1, key: randomBytes(32) }]);
      // Two processes: their own caches, one fan-out between them.
      const hub = createEventHub();
      const first = new OrganizationKeys({ provider });
      const second = new OrganizationKeys({ provider });
      for (const keys of [first, second]) {
        keys.attach(database.db);
        keys.announceThrough(hub);
      }
      const org = newId('org');
      await first.current(org);
      expect(await second.find(org)).toBeDefined();
      await first.destroy(org);
      // The second process's cache (5 minutes by default) no longer answers with the key.
      expect(await second.find(org)).toBeUndefined();
      hub.close();
    } finally {
      await database.close();
    }
  });
});
