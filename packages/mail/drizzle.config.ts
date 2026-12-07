// SPDX-License-Identifier: AGPL-3.0-only

// drizzle-kit config for the mail module (schema `mail` only). Run from the package root:
// `pnpm --filter @cophrase/mail generate:migrations`.
import { drizzleKitMigrations } from '@cophrase/db';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema.ts',
  out: './src/migrations',
  schemaFilter: ['mail'],
  migrations: drizzleKitMigrations('mail'),
});
