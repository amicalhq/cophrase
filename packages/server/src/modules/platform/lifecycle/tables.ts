// SPDX-License-Identifier: AGPL-3.0-only

// What the platform module puts in a user's data archive: the
// user's settings. The workspace's own settings and the other members stay behind and are only
// counted, so a confirmation before an import can list them.
import { organizationSettings, userSettings, members } from '@cophrase/db';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { TableSpec } from '../../../archive/tables.ts';

export const PLATFORM_TABLES: readonly TableSpec[] = [
  {
    entity: 'user_setting',
    table: userSettings,
    rows: (owner) =>
      and(
        eq(userSettings.organizationId, owner.organizationId),
        eq(userSettings.userId, owner.userId),
      )!,
    userColumns: ['userId'],
    occupies: true,
  },
  {
    // Never exported: the workspace's settings (AI instructions) stay with the workspace.
    entity: 'organization_setting',
    table: organizationSettings,
    rows: () => sql`false`,
    exportOnly: true,
    excluded: {
      reason: 'organization',
      rows: (owner) =>
        and(
          eq(organizationSettings.organizationId, owner.organizationId),
          eq(organizationSettings.key, 'ai.instructions'),
        )!,
    },
  },
  {
    // Never exported: the other members of the workspace, counted so the UI can say what stays.
    entity: 'member',
    table: members,
    rows: () => sql`false`,
    exportOnly: true,
    excluded: {
      reason: 'other_members',
      rows: (owner) =>
        and(eq(members.organizationId, owner.organizationId), ne(members.userId, owner.userId))!,
    },
  },
];
