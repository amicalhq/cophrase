// SPDX-License-Identifier: AGPL-3.0-only

// Identity tables in the `public` schema: people (`users`), workspaces (`organizations`) and who
// belongs to which (`members`). Other modules may reference these tables.
import { sql } from 'drizzle-orm';
import { boolean, check, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { collatedText } from '../columns.ts';

export const users = pgTable(
  'users',
  {
    id: collatedText('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: boolean('email_verified').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [check('users_id_typeid_check', sql`${table.id} ~ '^usr_[0-9a-z]{26}$'`)],
);

export const organizations = pgTable(
  'organizations',
  {
    id: collatedText('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    logo: text('logo'),
    createdAt: timestamp('created_at').notNull(),
  },
  (table) => [check('organizations_id_typeid_check', sql`${table.id} ~ '^org_[0-9a-z]{26}$'`)],
);

export const members = pgTable(
  'members',
  {
    id: collatedText('id').primaryKey(),
    organizationId: collatedText('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: collatedText('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').default('member').notNull(),
    createdAt: timestamp('created_at').notNull(),
  },
  (table) => [
    index('members_organizationId_idx').on(table.organizationId),
    index('members_userId_idx').on(table.userId),
    check('members_id_typeid_check', sql`${table.id} ~ '^mem_[0-9a-z]{26}$'`),
  ],
);
