// SPDX-License-Identifier: AGPL-3.0-only

import { newId } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../src/database.ts';
import { runMigrations } from '../src/migrations.ts';
import { userSettings } from '../src/schema/platform.ts';
import { ScopeError, scopedQueries } from '../src/scoped.ts';
import { DRIVERS } from './drivers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`scoped queries (${driver.name})`, () => {
    let handle: DatabaseHandle;
    const orgA = newId('org');
    const orgB = newId('org');
    const user = newId('usr');
    const other = newId('usr');

    beforeAll(async () => {
      handle = await driver.create();
      await runMigrations(handle.db, []);
      for (const [organizationId, userId] of [
        [orgA, user],
        [orgA, other],
        [orgB, user],
      ] as const) {
        await handle.db
          .insert(userSettings)
          .values({ organizationId, userId, key: 'k', value: { organizationId, userId } });
      }
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('filters by the scope organization, and by its user for own rows', async () => {
      const scoped = scopedQueries(handle.db, { organizationId: orgA, userId: user });
      const inA = await handle.db.select().from(userSettings).where(scoped.where(userSettings));
      expect(inA.map((row) => row.organizationId)).toEqual([orgA, orgA]);
      const own = await handle.db
        .select()
        .from(userSettings)
        .where(scoped.whereOwn(userSettings, eq(userSettings.key, 'k')));
      expect(own.map((row) => [row.organizationId, row.userId])).toEqual([[orgA, user]]);
    });

    it('stamps inserts with the scope organization and refuses a per-user query without a user', () => {
      const scoped = scopedQueries(handle.db, { organizationId: orgB });
      expect(scoped.values({ organizationId: orgA, key: 'x' })).toEqual({
        organizationId: orgB,
        key: 'x',
      });
      expect(() => scoped.whereOwn(userSettings)).toThrow(ScopeError);
      expect(Object.isFrozen(scoped.scope)).toBe(true);
    });
  });
}
