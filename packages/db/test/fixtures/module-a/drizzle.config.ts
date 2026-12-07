// SPDX-License-Identifier: AGPL-3.0-only

import { defineConfig } from 'drizzle-kit';
import { drizzleKitMigrations } from '../../../src/migrations.ts';

export default defineConfig({
  dialect: 'postgresql',
  schema: './test/fixtures/module-a/schema.ts',
  out: './test/fixtures/module-a/migrations',
  schemaFilter: ['module_a'],
  migrations: drizzleKitMigrations('module-a'),
});
