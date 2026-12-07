// SPDX-License-Identifier: AGPL-3.0-only

import { CapabilitiesResponse, defaultFeatureFlags, featureEnabled } from '@cophrase/contracts';
import { featureFlagOverrides, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createFeatureFlags,
  featureFlagOverride,
  listFeatureFlagOverrides,
  setFeatureFlagOverride,
  unsetFeatureFlagOverride,
} from '../src/feature-flags.ts';
import { DRIVERS, createTestApp, createTestDatabase, getJson } from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`feature flags on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    const workspace = newId('org');
    const other = newId('org');

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      await handle.db.delete(featureFlagOverrides);
    });

    it('takes the workspace override, then the server-wide one, then the default', async () => {
      const flags = createFeatureFlags(handle.db, { ttlMs: 0 });
      expect(await flags.values(workspace)).toEqual(defaultFeatureFlags());
      expect(await flags.enabled('mailLinkGmail', workspace)).toBe(true);

      await setFeatureFlagOverride(handle.db, {
        key: 'mailLinkGmail',
        organizationId: null,
        enabled: false,
      });
      expect(await flags.enabled('mailLinkGmail', null)).toBe(false);
      expect(await flags.enabled('mailLinkGmail', workspace)).toBe(false);

      await setFeatureFlagOverride(handle.db, {
        key: 'mailLinkGmail',
        organizationId: workspace,
        enabled: true,
      });
      expect(await flags.enabled('mailLinkGmail', workspace)).toBe(true);
      expect(await flags.enabled('mailLinkGmail', other)).toBe(false);
      expect(await flags.enabled('mailLinkGmail', null)).toBe(false);
      // Other flags keep their defaults.
      expect(await flags.enabled('mailLinkOutlook', workspace)).toBe(true);
    });

    it('keeps one row per flag and workspace, the server-wide one included', async () => {
      for (const enabled of [false, true, false]) {
        await setFeatureFlagOverride(handle.db, {
          key: 'mailLinkOutlook',
          organizationId: null,
          enabled,
          updatedBy: 'test',
        });
      }
      const rows = await listFeatureFlagOverrides(handle.db);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        key: 'mailLinkOutlook',
        organizationId: null,
        enabled: false,
        updatedBy: 'test',
        known: true,
      });
      // A second server-wide row is refused by the table itself (nulls are not distinct).
      await expect(
        handle.db
          .insert(featureFlagOverrides)
          .values({ key: 'mailLinkOutlook', organizationId: null, enabled: true }),
      ).rejects.toThrow();
      expect(await featureFlagOverride(handle.db, 'mailLinkOutlook', null)).toBe(false);
      expect(await unsetFeatureFlagOverride(handle.db, 'mailLinkOutlook', null)).toBe(true);
      expect(await unsetFeatureFlagOverride(handle.db, 'mailLinkOutlook', null)).toBe(false);
      expect(await featureFlagOverride(handle.db, 'mailLinkOutlook', null)).toBeNull();
    });

    it('ignores keys the registry does not have', async () => {
      await handle.db
        .insert(featureFlagOverrides)
        .values({ key: 'retiredFlag', organizationId: null, enabled: false });
      const flags = createFeatureFlags(handle.db, { ttlMs: 0 });
      const values = await flags.values(workspace);
      expect(values).toEqual(defaultFeatureFlags());
      expect(Object.keys(values)).not.toContain('retiredFlag');
      expect((await listFeatureFlagOverrides(handle.db))[0]).toMatchObject({
        key: 'retiredFlag',
        known: false,
      });
    });

    it('reads the table once per cache period', async () => {
      let now = 1_000;
      const flags = createFeatureFlags(handle.db, { ttlMs: 30_000, now: () => now });
      expect(await flags.enabled('mailLinkGmail', null)).toBe(true);
      await setFeatureFlagOverride(handle.db, {
        key: 'mailLinkGmail',
        organizationId: null,
        enabled: false,
      });
      // Still cached.
      now += 29_000;
      expect(await flags.enabled('mailLinkGmail', null)).toBe(true);
      // Expired: read again.
      now += 2_000;
      expect(await flags.enabled('mailLinkGmail', null)).toBe(false);
      // `invalidate` drops it at once.
      await unsetFeatureFlagOverride(handle.db, 'mailLinkGmail', null);
      flags.invalidate();
      expect(await flags.enabled('mailLinkGmail', null)).toBe(true);
    });

    it('reports the workspace values in capabilities', async () => {
      const { app, identity } = await createTestApp(handle, {
        featureFlags: createFeatureFlags(handle.db, { ttlMs: 0 }),
      });
      try {
        const before = await getJson<CapabilitiesResponse>(app, '/v1/capabilities');
        expect(before.body.features).toEqual({ mailLinkGmail: true, mailLinkOutlook: true });
        await setFeatureFlagOverride(handle.db, {
          key: 'mailLinkGmail',
          organizationId: null,
          enabled: false,
        });
        await setFeatureFlagOverride(handle.db, {
          key: 'mailLinkOutlook',
          organizationId: null,
          enabled: false,
        });
        await setFeatureFlagOverride(handle.db, {
          key: 'mailLinkOutlook',
          organizationId: identity.organizationId,
          enabled: true,
        });
        const after = await getJson<CapabilitiesResponse>(app, '/v1/capabilities');
        expect(CapabilitiesResponse.parse(after.body).features).toEqual({
          mailLinkGmail: false,
          mailLinkOutlook: true,
        });
      } finally {
        await app.close();
      }
    });
  });
}

describe('featureEnabled', () => {
  it('reads a payload, taking missing keys and payloads at their default', () => {
    expect(featureEnabled({ mailLinkGmail: false }, 'mailLinkGmail')).toBe(false);
    expect(featureEnabled({ mailLinkGmail: false }, 'mailLinkOutlook')).toBe(true);
    expect(featureEnabled(undefined, 'mailLinkGmail')).toBe(true);
  });
});
