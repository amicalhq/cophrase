// SPDX-License-Identifier: AGPL-3.0-only

// Fixture module A: its own Postgres schema with a foreign key to a core table. Core tables
// are imported for the reference only and are not exported, so drizzle-kit never generates
// them into this module's migrations. (A real module imports them from `@cophrase/db/schema`.)
import { pgSchema, text } from 'drizzle-orm/pg-core';
import { idColumn, idRef, typeIdColumn } from '../../../src/columns.ts';
import { commands } from '../../../src/schema/platform.ts';

export const moduleA = pgSchema('module_a');

export const items = moduleA.table('items', {
  id: idColumn('dmn'),
  organizationId: typeIdColumn('organization_id', 'org').notNull(),
  commandId: idRef('command_id', 'cmd', () => commands.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
});
