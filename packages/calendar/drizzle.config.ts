// SPDX-License-Identifier: AGPL-3.0-only

// drizzle-kit config for the calendar module (schema `calendar` only). Run from the package root:
// `pnpm --filter @cophrase/calendar generate:migrations`.
import { drizzleKitMigrations } from '@cophrase/db';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './src/migrations',
  schemaFilter: ['calendar'],
  migrations: drizzleKitMigrations('calendar'),
});
