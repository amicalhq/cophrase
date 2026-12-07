// SPDX-License-Identifier: AGPL-3.0-only

// The tags example module's table: its own schema with a foreign key into `notes_demo.notes`, so
// it must migrate after notes-demo.
import { idRef, typeIdColumn } from '@cophrase/db';
import { sql } from 'drizzle-orm';
import { bigint, check, pgSchema, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';
import { notes } from '../notes-demo/schema.ts';

export const tagsDemo = pgSchema('tags_demo');

export const tags = tagsDemo.table(
  'tags',
  {
    noteId: idRef('note_id', 'dmn', () => notes.id, { onDelete: 'cascade' }).notNull(),
    tag: text('tag').notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    revision: bigint('revision', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Tombstone: a removed tag keeps its revision; adding it again continues from there. */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.noteId, table.tag] }),
    check('tags_organization_id_typeid_check', sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`),
    check('tags_tag_check', sql`char_length(${table.tag}) between 1 and 64`),
    check('tags_revision_check', sql`${table.revision} >= 1`),
  ],
);
