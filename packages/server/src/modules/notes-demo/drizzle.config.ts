// SPDX-License-Identifier: AGPL-3.0-only

// drizzle-kit config for the notes-demo example module (schema `notes_demo` only). Run from the
// package root: `pnpm --filter @cophrase/server generate:migrations`.
import { drizzleKitMigrations } from '@cophrase/db';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/notes-demo/schema.ts',
  out: './src/modules/notes-demo/migrations',
  schemaFilter: ['notes_demo'],
  migrations: drizzleKitMigrations('notes-demo'),
});
