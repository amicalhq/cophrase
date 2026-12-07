// SPDX-License-Identifier: AGPL-3.0-only

// Deleting an organization's rows across every schema: the tables come from the catalog (every
// table with an `organization_id` column), so a module's tables are covered without a list to
// keep up to date. Children go before the tables they reference, so a batch delete never trips a
// foreign key.
import type { Database, Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';

/** Rows deleted per statement. */
const PURGE_BATCH = 500;

export interface OrganizationTable {
  oid: number;
  schema: string;
  table: string;
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows?: T[] }).rows ?? [];
}

function affectedRows(result: unknown): number {
  const r = result as { rowCount?: number | null; affectedRows?: number };
  return r.rowCount ?? r.affectedRows ?? 0;
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Every table with an `organization_id` column, children before the tables they reference, from
 * the catalog.
 */
export async function organizationTables(db: Executor): Promise<OrganizationTable[]> {
  const tables = rowsOf<{ oid: number; schema: string; table: string }>(
    await db.execute(sql`
      select c.oid::int as oid, n.nspname as schema, c.relname as table
      from pg_attribute a
      join pg_class c on c.oid = a.attrelid
      join pg_namespace n on n.oid = c.relnamespace
      where a.attname = 'organization_id' and not a.attisdropped and a.attnum > 0
        and c.relkind = 'r'
        and n.nspname not in ('pg_catalog', 'information_schema', 'drizzle')
      order by n.nspname, c.relname`),
  ).map((row) => ({ ...row, oid: Number(row.oid) }));
  const edges = rowsOf<{ child: number; parent: number }>(
    await db.execute(sql`
      select conrelid::int as child, confrelid::int as parent
      from pg_constraint where contype = 'f' and conrelid <> confrelid`),
  ).map((row) => ({ child: Number(row.child), parent: Number(row.parent) }));
  const known = new Set(tables.map((table) => table.oid));
  // Depth-first: a table goes after every table referencing it.
  const referencedBy = new Map<number, number[]>();
  for (const { child, parent } of edges) {
    if (!known.has(child) || !known.has(parent)) continue;
    referencedBy.set(parent, [...(referencedBy.get(parent) ?? []), child]);
  }
  const ordered: OrganizationTable[] = [];
  const seen = new Set<number>();
  const byOid = new Map(tables.map((table) => [table.oid, table]));
  const visit = (oid: number) => {
    if (seen.has(oid)) return;
    seen.add(oid);
    for (const child of referencedBy.get(oid) ?? []) visit(child);
    ordered.push(byOid.get(oid)!);
  };
  for (const table of tables) visit(table.oid);
  return ordered;
}

/**
 * Tables `purgeOrganizationRows` always leaves alone, as `schema.table`: the job queue (the job
 * running the purge is one of its rows, and the organization's other jobs may still be
 * running). The caller deletes what it no longer needs of it once the purge is done.
 */
export const PURGE_KEPT_TABLES: ReadonlySet<string> = new Set(['public.jobs']);

/**
 * One pass over every organization table except `PURGE_KEPT_TABLES` and `keep` (more tables, as
 * `schema.table`): deletes the organization's rows a batch at a time. Answers how many rows it
 * deleted; a caller racing other writers passes again until a pass deletes nothing.
 */
export async function purgeOrganizationRows(
  db: Database,
  organizationId: Id<'org'>,
  signal: AbortSignal,
  keep: Iterable<string> = [],
): Promise<number> {
  const kept = new Set([...PURGE_KEPT_TABLES, ...keep]);
  let deleted = 0;
  for (const table of await organizationTables(db)) {
    if (kept.has(`${table.schema}.${table.table}`)) continue;
    const name = sql.raw(`${quoted(table.schema)}.${quoted(table.table)}`);
    for (;;) {
      signal.throwIfAborted();
      const result = await db.execute(sql`
        delete from ${name} where ctid in (
          select ctid from ${name} where organization_id = ${organizationId} limit ${PURGE_BATCH})`);
      const count = affectedRows(result);
      deleted += count;
      if (count < PURGE_BATCH) break;
    }
  }
  return deleted;
}
