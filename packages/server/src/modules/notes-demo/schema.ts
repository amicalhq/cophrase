// SPDX-License-Identifier: AGPL-3.0-only

// The notes example module's tables, in their own Postgres schema. Core tables are imported only for the
// foreign key, so drizzle-kit never generates them into this module's migrations.
import { commands, idColumn, idRef, typeIdColumn } from '@cophrase/db';
import { sql } from 'drizzle-orm';
import { bigint, check, index, pgSchema, text, timestamp } from 'drizzle-orm/pg-core';

export const notesDemo = pgSchema('notes_demo');

export const notes = notesDemo.table(
  'notes',
  {
    id: idColumn('dmn'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    text: text('text').notNull(),
    revision: bigint('revision', { mode: 'number' }).notNull(),
    /** Cross-schema reference into core (`public.commands`). */
    createdByCommand: idRef('created_by_command', 'cmd', () => commands.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .default(sql`now()`),
    /** Tombstone: deleted rows keep their revision so a re-created id can never go backwards. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    index('notes_organization_id_idx').on(table.organizationId, table.id),
    check('notes_id_typeid_check', sql`${table.id} ~ '^dmn_[0-9a-z]{26}$'`),
    check(
      'notes_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('notes_revision_check', sql`${table.revision} >= 1`),
  ],
);
