// SPDX-License-Identifier: AGPL-3.0-only

// drizzle-kit config for the ai module (schema `ai` only). Run from the package root:
// `pnpm --filter @cophrase/ai generate:migrations`.
import { drizzleKitMigrations } from '@cophrase/db';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './src/migrations',
  schemaFilter: ['ai'],
  migrations: drizzleKitMigrations('ai'),
});
