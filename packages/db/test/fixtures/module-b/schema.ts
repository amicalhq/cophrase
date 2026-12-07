// SPDX-License-Identifier: AGPL-3.0-only

// Fixture module B: its own schema with a foreign key into module A, so B must migrate after A.
import { pgSchema, primaryKey, text } from 'drizzle-orm/pg-core';
import { idRef } from '../../../src/columns.ts';
import { items } from '../module-a/schema.ts';

export const moduleB = pgSchema('module_b');

export const itemTags = moduleB.table(
  'item_tags',
  {
    itemId: idRef('item_id', 'dmn', () => items.id, { onDelete: 'cascade' }).notNull(),
    tag: text('tag').notNull(),
  },
  (table) => [primaryKey({ columns: [table.itemId, table.tag] })],
);
