// SPDX-License-Identifier: AGPL-3.0-only

// Runs a suite on every available driver: PGlite always, Postgres when TEST_DATABASE_URL is
// set (required in CI).
import type { DatabaseHandle } from '../src/database.ts';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '../src/testing.ts';

export interface TestDriver {
  name: 'pglite' | 'postgres';
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}

export const postgresEnabled = testPostgresUrl() !== undefined;

export const DRIVERS: TestDriver[] = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: postgresEnabled, create: createTestPostgres },
];
