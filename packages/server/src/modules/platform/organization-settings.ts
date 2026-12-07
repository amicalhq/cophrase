// SPDX-License-Identifier: AGPL-3.0-only

// Organization settings: one `organization_setting` feed entity per key (scope `organization`,
// entity id = key), and `loadOrganizationSetting` for the modules that apply them. Every member
// reads them. This module has no command that writes them: a host that lets people change them
// adds its own (`ORGANIZATION_SETTING_WRITE_ROLE`). Unset keys have no row; clients and readers
// fill in defaults.
import {
  ORGANIZATION_SETTINGS,
  ORGANIZATION_SETTINGS_ENTITIES,
  OrganizationSetting,
  defaultOrganizationSetting,
  type OrganizationSettingKey,
  type OrganizationSettingValue,
} from '@cophrase/contracts';
import {
  organizationSettings,
  type Executor,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import { asc, eq, gt } from 'drizzle-orm';
import { defineEntity, type SnapshotPage } from '../../module.ts';

type Row = typeof organizationSettings.$inferSelect;

export function toOrganizationSetting(row: Row): OrganizationSetting {
  return {
    key: row.key as OrganizationSettingKey,
    organizationId: row.organizationId,
    value: row.value,
    revision: row.revision,
  };
}

const isKnownKey = (key: string): key is OrganizationSettingKey => key in ORGANIZATION_SETTINGS;

/**
 * One organization setting's value, validated by its schema; the default when unset or when the
 * stored value no longer parses (a newer build wrote it).
 */
export async function loadOrganizationSetting<K extends OrganizationSettingKey>(
  db: Executor,
  organizationId: ScopeOrganizationId,
  key: K,
): Promise<OrganizationSettingValue<K>> {
  const [row] = await db
    .select({ value: organizationSettings.value })
    .from(organizationSettings)
    .where(
      organizationScope(organizationId).where(
        organizationSettings,
        eq(organizationSettings.key, key),
      ),
    );
  if (!row) return defaultOrganizationSetting(key);
  const parsed = ORGANIZATION_SETTINGS[key].safeParse(row.value);
  return parsed.success ? parsed.data : defaultOrganizationSetting(key);
}

export const organizationSettingEntity = defineEntity({
  name: ORGANIZATION_SETTINGS_ENTITIES.organizationSetting,
  schema: OrganizationSetting,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'organization' || scope.id !== ctx.organizationId) {
      return { rows: [], hasMore: false };
    }
    const rows = await tx
      .select()
      .from(organizationSettings)
      .where(
        organizationScope(ctx.organizationId).where(
          organizationSettings,
          cursor ? gt(organizationSettings.key, cursor) : undefined,
        ),
      )
      .orderBy(asc(organizationSettings.key))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    // The cursor is the page's last row, known to this build or not, so paging never repeats
    // or skips a row.
    const page = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: page
        .filter((row) => isKnownKey(row.key))
        .map((row) => ({
          entityId: row.key,
          revision: row.revision,
          data: toOrganizationSetting(row),
        })),
      ...(hasMore ? { cursor: page.at(-1)!.key } : {}),
      hasMore,
    };
  },
});
