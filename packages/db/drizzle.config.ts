// SPDX-License-Identifier: AGPL-3.0-only

// drizzle-kit config for the core migrations (schema `public`, written to `migrations/core`):
// the identity and platform tables of this package. Only the tables declared in these schema
// files are generated; drizzle-kit ignores any other table in `public` (`tablesFilter`). Run from
// the package root: `pnpm --filter @cophrase/db generate:migrations`.
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { defineConfig } from 'drizzle-kit';
import { drizzleKitMigrations } from './src/migrations.ts';
import * as schema from './src/schema/index.ts';

const tables = Object.values(schema)
  .filter((value) => is(value, PgTable))
  .map((table) => getTableConfig(table).name);

export default defineConfig({
  dialect: 'postgresql',
  schema: ['./src/schema/identity.ts', './src/schema/platform.ts'],
  out: './migrations/core',
  schemaFilter: ['public'],
  tablesFilter: tables,
  migrations: drizzleKitMigrations('core'),
});
