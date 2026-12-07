// SPDX-License-Identifier: AGPL-3.0-only

// drizzle-kit config for the tags-demo example module (schema `tags_demo` only).
import { drizzleKitMigrations } from '@cophrase/db';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/tags-demo/schema.ts',
  out: './src/modules/tags-demo/migrations',
  schemaFilter: ['tags_demo'],
  migrations: drizzleKitMigrations('tags-demo'),
});
