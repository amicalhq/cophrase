// SPDX-License-Identifier: AGPL-3.0-only

// Feature flags (`flags.ts` in the contracts): a workspace's override, else the server-wide
// override, else the registry default. The whole `feature_flag_overrides` table (a handful of
// rows) is read at once and kept for `ttlMs`, so a change reaches every server process within
// that time without any notice between them. `setFeatureFlagOverride` writes the rows.
import {
  FEATURE_FLAG_KEYS,
  FEATURE_FLAGS,
  isFeatureFlagKey,
  type FeatureFlagKey,
  type FeatureFlags,
} from '@cophrase/contracts';
import { featureFlagOverrides, type Database, organizations } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, isNull, sql } from 'drizzle-orm';

/** How long the overrides are kept before the next read. */
export const FEATURE_FLAG_CACHE_MS = 30_000;

export interface FeatureFlagReader {
  /** One flag in `organizationId` (null: server-wide, no workspace override). */
  enabled(key: FeatureFlagKey, organizationId: Id<'org'> | null): Promise<boolean>;
  /** Every flag in `organizationId` (null: server-wide values). */
  values(organizationId: Id<'org'> | null): Promise<FeatureFlags>;
  /** Drops the cache, so the next call reads the table (after this process wrote it). */
  invalidate(): void;
}

interface Overrides {
  global: Map<FeatureFlagKey, boolean>;
  byWorkspace: Map<string, Map<FeatureFlagKey, boolean>>;
}

export function createFeatureFlags(
  db: Database,
  options: { ttlMs?: number; now?: () => number } = {},
): FeatureFlagReader {
  const ttlMs = options.ttlMs ?? FEATURE_FLAG_CACHE_MS;
  const now = options.now ?? Date.now;
  let cached: { at: number; overrides: Overrides } | undefined;
  let loading: Promise<Overrides> | undefined;
  // Bumped by `invalidate`, so a read that started before it never refills the cache.
  let generation = 0;

  async function load(): Promise<Overrides> {
    if (cached && now() - cached.at < ttlMs) return cached.overrides;
    if (loading) return loading;
    const started = generation;
    loading = (async () => {
      try {
        const overrides = parseRows(await db.select().from(featureFlagOverrides));
        if (started === generation) cached = { at: now(), overrides };
        return overrides;
      } finally {
        loading = undefined;
      }
    })();
    return loading;
  }

  function resolve(overrides: Overrides, key: FeatureFlagKey, organizationId: string | null) {
    const workspace = organizationId
      ? overrides.byWorkspace.get(organizationId)?.get(key)
      : undefined;
    return workspace ?? overrides.global.get(key) ?? FEATURE_FLAGS[key].default;
  }

  return {
    async enabled(key, organizationId) {
      return resolve(await load(), key, organizationId);
    },
    async values(organizationId) {
      const overrides = await load();
      return Object.fromEntries(
        FEATURE_FLAG_KEYS.map((key) => [key, resolve(overrides, key, organizationId)]),
      ) as FeatureFlags;
    },
    invalidate() {
      generation += 1;
      cached = undefined;
      // A read in flight began before the change: the next call reads again.
      loading = undefined;
    },
  };
}

function parseRows(rows: (typeof featureFlagOverrides.$inferSelect)[]): Overrides {
  const overrides: Overrides = { global: new Map(), byWorkspace: new Map() };
  for (const row of rows) {
    // A flag the registry no longer has (removed, or from a newer build) changes nothing.
    if (!isFeatureFlagKey(row.key)) continue;
    if (row.organizationId === null) {
      overrides.global.set(row.key, row.enabled);
      continue;
    }
    let workspace = overrides.byWorkspace.get(row.organizationId);
    if (!workspace)
      overrides.byWorkspace.set(
        row.organizationId,
        (workspace = new Map<FeatureFlagKey, boolean>()),
      );
    workspace.set(row.key, row.enabled);
  }
  return overrides;
}

// ---------------------------------------------------------------------------------------------
// The `flags` command's operations

export interface FeatureFlagOverrideRow {
  key: string;
  organizationId: string | null;
  enabled: boolean;
  updatedAt: string;
  updatedBy: string | null;
  /** False for a key the registry doesn't have (ignored when flags are read). */
  known: boolean;
}

/** Every override row, server-wide ones first. */
export async function listFeatureFlagOverrides(db: Database): Promise<FeatureFlagOverrideRow[]> {
  const rows = await db
    .select()
    .from(featureFlagOverrides)
    .orderBy(
      sql`${featureFlagOverrides.organizationId} is not null`,
      featureFlagOverrides.organizationId,
      featureFlagOverrides.key,
    );
  return rows.map((row) => ({
    key: row.key,
    organizationId: row.organizationId,
    enabled: row.enabled,
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
    known: isFeatureFlagKey(row.key),
  }));
}

function scopeOf(key: string, organizationId: Id<'org'> | null) {
  return and(
    eq(featureFlagOverrides.key, key),
    organizationId === null
      ? isNull(featureFlagOverrides.organizationId)
      : eq(featureFlagOverrides.organizationId, organizationId),
  );
}

/** The override for `key` in `organizationId` (null: server-wide), or null when there is none. */
export async function featureFlagOverride(
  db: Database,
  key: string,
  organizationId: Id<'org'> | null,
): Promise<boolean | null> {
  const [row] = await db
    .select({ enabled: featureFlagOverrides.enabled })
    .from(featureFlagOverrides)
    .where(scopeOf(key, organizationId));
  return row?.enabled ?? null;
}

/** Sets the override for `key` in `organizationId` (null: server-wide). */
export async function setFeatureFlagOverride(
  db: Database,
  input: {
    key: FeatureFlagKey;
    organizationId: Id<'org'> | null;
    enabled: boolean;
    updatedBy?: string;
  },
): Promise<void> {
  await db
    .insert(featureFlagOverrides)
    .values({
      key: input.key,
      organizationId: input.organizationId,
      enabled: input.enabled,
      updatedBy: input.updatedBy ?? null,
    })
    .onConflictDoUpdate({
      target: [featureFlagOverrides.key, featureFlagOverrides.organizationId],
      set: {
        enabled: input.enabled,
        updatedAt: sql`now()`,
        updatedBy: input.updatedBy ?? null,
      },
    });
}

/** Removes the override for `key` in `organizationId` (null: server-wide); true when one went. */
export async function unsetFeatureFlagOverride(
  db: Database,
  key: string,
  organizationId: Id<'org'> | null,
): Promise<boolean> {
  const removed = await db
    .delete(featureFlagOverrides)
    .where(scopeOf(key, organizationId))
    .returning({ key: featureFlagOverrides.key });
  return removed.length > 0;
}

/** Whether a workspace exists (the `flags` command checks `--workspace` before setting). */
export async function workspaceExists(db: Database, organizationId: Id<'org'>): Promise<boolean> {
  const [row] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row !== undefined;
}
