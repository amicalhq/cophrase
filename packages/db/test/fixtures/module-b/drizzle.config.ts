// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from 'drizzle-kit';
import { drizzleKitMigrations } from '../../../src/migrations.ts';

export default defineConfig({
  dialect: 'postgresql',
  schema: './test/fixtures/module-b/schema.ts',
  out: './test/fixtures/module-b/migrations',
  schemaFilter: ['module_b'],
  migrations: drizzleKitMigrations('module-b'),
});
