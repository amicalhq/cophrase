// SPDX-License-Identifier: AGPL-3.0-only

// Local-data backup for the embedded database. Data that
// exists only on this device (settings, the local identity, and whatever tables modules
// declare local-only) is written as a compressed JSON snapshot every 15 minutes when it
// changed and on quit. If the database is ever found damaged, it is rebuilt, mail re-syncs
// from the providers, and the latest snapshot is restored (`restoreLocalBackup`).
//
// Provider credentials (`secrets`) are backed up as the ciphertext the database already holds
// (OS-keychain `safeStorage` in the desktop app; plaintext never reaches the database), so a
// rebuild re-syncs mail without re-linking accounts. The backup stays in the app's local data
// folder. Server-side keys are never backed up, nor any table a caller names in
// `neverBackedUp`. Mail, bodies, search indexes and embeddings are not backed up either; they
// re-sync or rebuild.
//
// Restore writes rows with foreign-key checks off (`session_replication_role = replica`), so a
// local-only row keeps a reference into a table that is not backed up (a mail thread, a
// command) and the reference resolves once that table re-syncs. Local-only tables should still
// reference mail by provider identities (mailbox id + provider message/thread id), which
// survive a re-sync, rather than by local row ids, which do not. `dangling` reports how many
// references point at missing rows right after the restore.
import { is, sql } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { createHash } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import type { Database, Executor, Transaction } from './database.ts';
import { embeddedRuntime, runInBackground, writeBatch } from './lanes.ts';
import { computeSchemaHash } from './integrity.ts';
import { MIGRATIONS_SCHEMA } from './migrations.ts';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

export interface LocalTable {
  schema: string;
  name: string;
  /**
   * Only rows matching this SQL predicate are local-only (e.g. `source = 'app'`: app labels in a
   * table that also holds re-synced provider labels). Module code, never user input.
   */
  where?: string;
}

/** A local-only table: a Drizzle table, a `schema.table` name, or `{ schema, name }`. */
export type LocalTableRef = PgTable | string | LocalTable;

/**
 * Core's local-only tables: the local identity (so restored rows keep their owner ids), the
 * settings tables, `secrets` (ciphertext only, see the file comment) and blob metadata (the
 * blob files live outside the database directory and survive a rebuild). Unfinished uploads
 * are deliberately not included.
 */
export const CORE_LOCAL_ONLY_TABLES: readonly LocalTableRef[] = [
  'public.users',
  'public.organizations',
  'public.members',
  'public.user_settings',
  'public.organization_settings',
  'public.secrets',
  'public.blobs',
];

/**
 * Core tables that may never be backed up (server-side keys), as `schema.table`. Callers add
 * their own with the `neverBackedUp` options.
 */
export const NEVER_BACKED_UP: readonly string[] = [
  'public.command_id_keys',
  'public.organization_keys',
];

/** `NEVER_BACKED_UP` and the caller's names. */
function deniedTables(extra: Iterable<string> = []): Set<string> {
  return new Set([...NEVER_BACKED_UP, ...extra]);
}

export function localTable(ref: LocalTableRef): LocalTable {
  if (is(ref, PgTable)) {
    const config = getTableConfig(ref);
    return { schema: config.schema ?? 'public', name: config.name };
  }
  if (typeof ref !== 'string') {
    return { schema: ref.schema, name: ref.name, ...(ref.where ? { where: ref.where } : {}) };
  }
  const [schema, name] = ref.includes('.') ? ref.split('.', 2) : ['public', ref];
  if (!schema || !name) throw new Error(`Invalid local-only table "${ref}"`);
  return { schema, name };
}

/**
 * Normalizes, de-duplicates and validates a list of local-only tables: none may be in
 * `NEVER_BACKED_UP` or `neverBackedUp` (more `schema.table` names).
 */
export function localTables(
  refs: readonly LocalTableRef[],
  neverBackedUp: Iterable<string> = [],
): LocalTable[] {
  const denied = deniedTables(neverBackedUp);
  const seen = new Set<string>();
  const tables: LocalTable[] = [];
  for (const ref of refs) {
    const table = localTable(ref);
    const key = qualifiedName(table);
    if (denied.has(key)) throw new Error(`${key} must never be backed up`);
    if (seen.has(key)) continue;
    seen.add(key);
    tables.push(table);
  }
  return tables;
}

const qualifiedName = (table: LocalTable) => `${table.schema}.${table.name}`;
const quoted = (table: LocalTable) => `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;

export const LOCAL_BACKUP_FORMAT = 'cophrase.local-backup';
export const LOCAL_BACKUP_VERSION = 1;

export interface LocalBackupTable {
  /** `schema.table`. */
  table: string;
  columns: string[];
  rowCount: number;
  /** The rows as a JSON array text (`jsonb_agg(to_jsonb(row))`), kept as text so 64-bit values stay exact. */
  rows: string;
}

export interface LocalBackup {
  format: typeof LOCAL_BACKUP_FORMAT;
  version: typeof LOCAL_BACKUP_VERSION;
  createdAt: string;
  /** The schema the rows were read from: its hash and the last applied migration per module. */
  schemaHash: string;
  migrations: Record<string, string | null>;
  /** sha256 over the tables' rows; equal hashes mean equal data. */
  contentHash: string;
  tables: LocalBackupTable[];
}

async function tableExists(db: Executor, table: LocalTable): Promise<boolean> {
  const [row] = rowsOf<{ name: string | null }>(
    await db.execute(sql`select to_regclass(${quoted(table)}) as name`),
  );
  return row?.name != null;
}

async function primaryKey(db: Executor, table: LocalTable): Promise<string[]> {
  return rowsOf<{ name: string }>(
    await db.execute(sql`
      select a.attname as name
        from pg_index i
        join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
       where i.indrelid = ${quoted(table)}::regclass and i.indisprimary
       order by array_position(i.indkey::int2[], a.attnum)`),
  ).map((row) => row.name);
}

interface ColumnInfo {
  name: string;
  generated: boolean;
  identity: boolean;
  sequence: string | null;
}

async function columnsOf(db: Executor, table: LocalTable): Promise<ColumnInfo[]> {
  return rowsOf<{ name: string; generated: string; identity: string; sequence: string | null }>(
    await db.execute(sql`
      select a.attname as name, a.attgenerated as generated, a.attidentity as identity,
             pg_get_serial_sequence(${quoted(table)}, a.attname) as sequence
        from pg_attribute a
       where a.attrelid = ${quoted(table)}::regclass and a.attnum > 0 and not a.attisdropped
       order by a.attnum`),
  ).map((row) => ({
    name: row.name,
    generated: row.generated !== '',
    identity: row.identity !== '',
    sequence: row.sequence,
  }));
}

/** Single-column foreign keys from `table` into tables outside the backup. */
async function outsideReferences(
  db: Executor,
  table: LocalTable,
  backedUp: ReadonlySet<string>,
): Promise<Map<string, { parent: string; name: string; column: string }>> {
  const found = rowsOf<{
    child: string;
    parent_schema: string;
    parent_table: string;
    column: string;
  }>(
    await db.execute(sql`
      select ca.attname as child, pn.nspname as parent_schema, p.relname as parent_table,
             pa.attname as column
        from pg_constraint k
        join pg_attribute ca on ca.attrelid = k.conrelid and ca.attnum = k.conkey[1]
        join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
        join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[1]
       where k.contype = 'f' and k.conrelid = ${quoted(table)}::regclass
         and array_length(k.conkey, 1) = 1`),
  );
  const references = new Map<string, { parent: string; name: string; column: string }>();
  for (const row of found) {
    const parent = { schema: row.parent_schema, name: row.parent_table };
    if (backedUp.has(qualifiedName(parent))) continue;
    references.set(row.child, {
      parent: quoted(parent),
      name: qualifiedName(parent),
      column: row.column,
    });
  }
  return references;
}

async function isSuperuser(db: Executor): Promise<boolean> {
  const [row] = rowsOf<{ superuser: boolean }>(
    await db.execute(sql`select rolsuper as superuser from pg_roles where rolname = current_user`),
  );
  return row?.superuser === true;
}

async function lastMigrations(db: Executor): Promise<Record<string, string | null>> {
  const tables = rowsOf<{ name: string }>(
    await db.execute(sql`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = ${MIGRATIONS_SCHEMA} and c.relkind = 'r' and c.relname like '\\_\\_migrations\\_%'
       order by 1`),
  );
  const result: Record<string, string | null> = {};
  for (const { name } of tables) {
    const [row] = rowsOf<{ tag: string | null }>(
      await db.execute(
        sql.raw(
          `select tag from ${quoteIdent(MIGRATIONS_SCHEMA)}.${quoteIdent(name)} order by id desc limit 1`,
        ),
      ),
    );
    result[name.replace(/^__migrations_/, '')] = row?.tag ?? null;
  }
  return result;
}

export interface SnapshotOptions {
  /** Rows per read transaction. Default 500, which keeps each read near or under 50 ms. */
  chunkRows?: number;
  /** Aborts the snapshot between chunks (the quit backup's deadline). */
  signal?: AbortSignal;
  /** More tables that may never be backed up, as `schema.table` (see `NEVER_BACKED_UP`). */
  neverBackedUp?: readonly string[];
}

/** Thrown when a snapshot passes its deadline. */
export class BackupDeadlineError extends Error {
  constructor() {
    super('The local data backup did not finish before its deadline');
    this.name = 'BackupDeadlineError';
  }
}

interface ChunkRow {
  count: string | number;
  rows: string;
  last: string | null;
}

/** The inner elements of a JSON array text (`[a, b]` → `a, b`). */
const arrayItems = (text: string) => text.slice(1, -1).trim();

/**
 * Reads the local-only tables in short read-only transactions in the background lane: one per
 * chunk of `chunkRows` rows, in primary-key order, so a UI read never waits behind the whole
 * snapshot. Each chunk is consistent on its own; the backup as a whole is not one snapshot,
 * which is fine for settings-like data written by one user. Tables that do not exist are
 * skipped.
 */
export async function snapshotLocalData(
  db: Database,
  refs: readonly LocalTableRef[],
  now: () => Date = () => new Date(),
  options: SnapshotOptions = {},
): Promise<LocalBackup> {
  const tables = localTables(refs, options.neverBackedUp);
  const chunkRows = Math.max(1, options.chunkRows ?? 500);
  const read = <T>(fn: (tx: Transaction) => Promise<T>) => {
    if (options.signal?.aborted) throw new BackupDeadlineError();
    return runInBackground(() =>
      db.transaction(fn, { isolationLevel: 'repeatable read', accessMode: 'read only' }),
    );
  };
  const meta = await read(async (tx) => ({
    schemaHash: await computeSchemaHash(tx),
    migrations: await lastMigrations(tx),
  }));
  const entries: LocalBackupTable[] = [];
  for (const table of tables) {
    const shape = await read(async (tx) => {
      if (!(await tableExists(tx, table))) return undefined;
      return {
        key: await primaryKey(tx, table),
        columns: (await columnsOf(tx, table)).map((column) => column.name),
      };
    });
    if (!shape) continue;
    const { key, columns } = shape;
    const items: string[] = [];
    let rowCount = 0;
    if (key.length === 0) {
      const [row] = await read(async (tx) =>
        rowsOf<{ count: string | number; rows: string }>(
          await tx.execute(
            sql.raw(
              `select count(*) as count, coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), '[]'::jsonb)::text as rows from ${quoted(table)} t${table.where ? ` where (${table.where})` : ''}`,
            ),
          ),
        ),
      );
      rowCount = Number(row?.count ?? 0);
      if (rowCount > 0) items.push(arrayItems(row!.rows));
    } else {
      const order = key.map((column) => `t.${quoteIdent(column)}`).join(', ');
      const keyObject = `jsonb_build_object(${key
        .map((column) => `'${column.replace(/'/g, "''")}', t.${quoteIdent(column)}`)
        .join(', ')})`;
      const after = `(${key.map((column) => `r.${quoteIdent(column)}`).join(', ')})`;
      let last: string | null = null;
      for (;;) {
        const cursor: string | null = last;
        const chunk: ChunkRow[] = await read(async (tx) =>
          rowsOf<ChunkRow>(
            await tx.execute(sql`
              select count(*) as count,
                     coalesce(jsonb_agg(to_jsonb(t) order by ${sql.raw(order)}), '[]'::jsonb)::text as rows,
                     (jsonb_agg(${sql.raw(keyObject)} order by ${sql.raw(order)} desc) -> 0)::text as last
                from (select * from ${sql.raw(quoted(table))} t
                       where ${sql.raw(table.where ? `(${table.where})` : 'true')}
                       ${
                         cursor === null
                           ? sql``
                           : sql`and (${sql.raw(order)}) > (select ${sql.raw(after.slice(1, -1))} from jsonb_populate_record(null::${sql.raw(quoted(table))}, ${cursor}::jsonb) r)`
                       }
                       order by ${sql.raw(order)} limit ${chunkRows}) t`),
          ),
        );
        const [row] = chunk;
        const count = Number(row?.count ?? 0);
        if (count === 0) break;
        rowCount += count;
        items.push(arrayItems(row!.rows));
        last = row!.last;
        if (count < chunkRows) break;
      }
    }
    entries.push({
      table: qualifiedName(table),
      columns,
      rowCount,
      rows: `[${items.join(', ')}]`,
    });
  }
  const content = createHash('sha256');
  for (const entry of entries) content.update(`${entry.table}\n${entry.rows}\n`);
  return {
    format: LOCAL_BACKUP_FORMAT,
    version: LOCAL_BACKUP_VERSION,
    createdAt: now().toISOString(),
    ...meta,
    contentHash: content.digest('hex'),
    tables: entries,
  } satisfies LocalBackup;
}

const BACKUP_PREFIX = 'local-backup-';
const BACKUP_SUFFIX = '.json.gz';

export interface LocalBackupFile {
  /** Absolute path. */
  path: string;
  name: string;
}

/** Backup files in `dir`, newest first. */
export async function listLocalBackups(dir: string): Promise<LocalBackupFile[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.startsWith(BACKUP_PREFIX) && name.endsWith(BACKUP_SUFFIX))
    .sort()
    .reverse()
    .map((name) => ({ name, path: join(dir, name) }));
}

export async function readLocalBackup(path: string): Promise<LocalBackup> {
  const parsed = JSON.parse((await gunzipAsync(await readFile(path))).toString('utf8')) as
    Partial<LocalBackup> | undefined;
  if (parsed?.format !== LOCAL_BACKUP_FORMAT || parsed.version !== LOCAL_BACKUP_VERSION) {
    throw new Error(`${path} is not a local backup this version can read`);
  }
  if (!Array.isArray(parsed.tables)) throw new Error(`${path} has no tables`);
  return parsed as LocalBackup;
}

async function fsyncDirectory(dir: string) {
  // Windows cannot open a directory for fsync; renames there are durable once they return.
  if (process.platform === 'win32') return;
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function timestampName(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace('.', '');
}

export interface WriteBackupResult {
  path: string;
  bytes: number;
  /** Older backups removed by rotation. */
  removed: string[];
}

/**
 * Writes a backup durably: to a temporary file, fsync, rename into place, fsync the
 * directory. Keeps the newest `keep` backups.
 */
export async function writeLocalBackup(
  dir: string,
  backup: LocalBackup,
  options: { keep?: number } = {},
): Promise<WriteBackupResult> {
  const keep = Math.max(1, options.keep ?? 5);
  await mkdir(dir, { recursive: true });
  const data = await gzipAsync(Buffer.from(JSON.stringify(backup), 'utf8'));
  const existing = new Set((await listLocalBackups(dir)).map((file) => file.name));
  let name = `${BACKUP_PREFIX}${timestampName(new Date(backup.createdAt))}${BACKUP_SUFFIX}`;
  for (let n = 1; existing.has(name); n += 1) {
    name = `${BACKUP_PREFIX}${timestampName(new Date(backup.createdAt))}-${n}${BACKUP_SUFFIX}`;
  }
  const temporary = join(dir, `.tmp-${name}`);
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const path = join(dir, name);
  await rename(temporary, path);
  await fsyncDirectory(dir);

  const removed: string[] = [];
  for (const file of (await listLocalBackups(dir)).slice(keep)) {
    await rm(file.path, { force: true });
    removed.push(file.path);
  }
  // Leftovers of a write that was interrupted.
  for (const entry of await readdir(dir)) {
    if (entry.startsWith('.tmp-') && entry !== `.tmp-${name}`) {
      await rm(join(dir, entry), { force: true });
    }
  }
  return { path, bytes: data.length, removed };
}

export interface RestoreResult {
  restored: { table: string; rows: number }[];
  /** Tables not restored, with the reason (missing in this schema, or the insert failed). */
  skipped: { table: string; reason: string }[];
  /** References into tables outside the backup that point at rows missing after restore. */
  dangling: { table: string; column: string; references: string; rows: number }[];
}

/** Orders tables so that tables referenced by foreign keys come first. */
async function dependencyOrder(db: Executor, tables: LocalTable[]): Promise<LocalTable[]> {
  const byName = new Map(tables.map((table) => [qualifiedName(table), table]));
  const edges = rowsOf<{ child: string; parent: string }>(
    await db.execute(sql`
      select cn.nspname || '.' || c.relname as child, pn.nspname || '.' || p.relname as parent
        from pg_constraint k
        join pg_class c on c.oid = k.conrelid join pg_namespace cn on cn.oid = c.relnamespace
        join pg_class p on p.oid = k.confrelid join pg_namespace pn on pn.oid = p.relnamespace
       where k.contype = 'f'`),
  );
  const parents = new Map<string, Set<string>>();
  for (const { child, parent } of edges) {
    if (child === parent || !byName.has(child) || !byName.has(parent)) continue;
    if (!parents.has(child)) parents.set(child, new Set());
    parents.get(child)!.add(parent);
  }
  const ordered: LocalTable[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (name: string) => {
    if (state.get(name)) return;
    state.set(name, 'visiting');
    for (const parent of parents.get(name) ?? []) visit(parent);
    state.set(name, 'done');
    ordered.push(byName.get(name)!);
  };
  for (const table of tables) visit(qualifiedName(table));
  return ordered;
}

/**
 * Loads a backup into a database whose schema is already migrated: idempotent upserts by
 * primary key, parents before children, only the columns both the backup and the current
 * schema have (newer columns take their defaults). Each table is its own transaction; a table
 * that fails is reported in `skipped` and the others still restore.
 */
export async function restoreLocalBackup(
  db: Database,
  backup: LocalBackup,
  options: { neverBackedUp?: readonly string[] } = {},
): Promise<RestoreResult> {
  const denied = deniedTables(options.neverBackedUp);
  const result: RestoreResult = { restored: [], skipped: [], dangling: [] };
  const entries = new Map(backup.tables.map((entry) => [entry.table, entry]));
  const present: LocalTable[] = [];
  for (const entry of backup.tables) {
    const table = localTable(entry.table);
    if (denied.has(entry.table)) {
      result.skipped.push({ table: entry.table, reason: 'never restored' });
    } else if (await tableExists(db, table)) present.push(table);
    else result.skipped.push({ table: entry.table, reason: 'table does not exist' });
  }
  const backedUp = new Set(present.map(qualifiedName));
  for (const table of await dependencyOrder(db, present)) {
    const entry = entries.get(qualifiedName(table))!;
    try {
      const rows = await writeBatch(
        db,
        async (tx) => {
          const current = await columnsOf(tx, table);
          const saved = new Set(entry.columns);
          const columns = current.filter((column) => !column.generated && saved.has(column.name));
          if (columns.length === 0 || entry.rowCount === 0) return 0;
          const key = await primaryKey(tx, table);
          // Foreign keys are checked by triggers; replica mode skips them for this transaction.
          if (await isSuperuser(tx)) {
            await tx.execute(sql`set local session_replication_role = replica`);
          }
          const list = columns.map((column) => quoteIdent(column.name)).join(', ');
          const values = columns.map((column) => `r.${quoteIdent(column.name)}`).join(', ');
          const updates = columns
            .filter((column) => !key.includes(column.name))
            .map((column) => `${quoteIdent(column.name)} = excluded.${quoteIdent(column.name)}`);
          const conflict = key.length
            ? `on conflict (${key.map(quoteIdent).join(', ')}) ${updates.length ? `do update set ${updates.join(', ')}` : 'do nothing'}`
            : 'on conflict do nothing';
          const overriding = columns.some((column) => column.identity)
            ? 'overriding system value'
            : '';
          const inserted = await tx.execute(
            sql`${sql.raw(`insert into ${quoted(table)} (${list}) ${overriding} select ${values} from jsonb_populate_recordset(null::${quoted(table)}, `)}${entry.rows}::jsonb${sql.raw(`) r ${conflict}`)}`,
          );
          for (const column of columns.filter((c) => c.sequence)) {
            await tx.execute(
              sql.raw(
                `select setval('${column.sequence!.replace(/'/g, "''")}', coalesce((select max(${quoteIdent(column.name)}) from ${quoted(table)}), 1), (select max(${quoteIdent(column.name)}) from ${quoted(table)}) is not null)`,
              ),
            );
          }
          return (
            (inserted as { rowCount?: number; affectedRows?: number }).affectedRows ??
            (inserted as { rowCount?: number }).rowCount ??
            entry.rowCount
          );
        },
        { label: 'backup.restore' },
      );
      result.restored.push({ table: entry.table, rows });
      for (const [column, reference] of await outsideReferences(db, table, backedUp)) {
        const [row] = rowsOf<{ count: string | number }>(
          await runInBackground(() =>
            db.execute(
              sql.raw(
                `select count(*) as count from ${quoted(table)} c where c.${quoteIdent(column)} is not null and not exists (select 1 from ${reference.parent} p where p.${quoteIdent(reference.column)} = c.${quoteIdent(column)})`,
              ),
            ),
          ),
        );
        const count = Number(row?.count ?? 0);
        if (count > 0) {
          result.dangling.push({
            table: entry.table,
            column,
            references: reference.name,
            rows: count,
          });
        }
      }
    } catch (error) {
      result.skipped.push({
        table: entry.table,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

export interface LocalBackupsLogger {
  info: (obj: object, message?: string) => void;
  warn: (obj: object, message?: string) => void;
}

export interface LocalBackupsOptions {
  db: Database;
  /** Where backups go (`<userData>/backups` in the desktop app). */
  dir: string;
  tables: readonly LocalTableRef[];
  /** Default 15 minutes. */
  everyMs?: number;
  /** Backups kept. Default 5. */
  keep?: number;
  /** A scheduled backup waits for this much UI idle time... Default 2 s. */
  idleMs?: number;
  /** ...but no longer than this. Default 60 s. */
  maxIdleWaitMs?: number;
  log?: LocalBackupsLogger;
  now?: () => Date;
  /** More tables that may never be backed up, as `schema.table` (see `NEVER_BACKED_UP`). */
  neverBackedUp?: readonly string[];
}

export type LocalBackupOutcome =
  | ({ written: true; ms: number; rows: number } & WriteBackupResult)
  | { written: false; reason: 'unchanged' };

export interface LocalBackups {
  /**
   * Writes a backup if local-only data changed since the last one. Change tracking uses the
   * table statistics as a dirty flag; the snapshot's content hash then confirms the data
   * really differs from the newest backup on disk, so identical copies never rotate out
   * older ones.
   */
  backupNow: () => Promise<LocalBackupOutcome>;
  /**
   * Stops the timer; with `final`, writes a last backup if anything changed (on quit). The
   * running and final backups together get `deadlineMs` (default 5 s); past it they are
   * abandoned and the previous backup stays the newest.
   */
  stop: (options?: {
    final?: boolean;
    deadlineMs?: number;
  }) => Promise<LocalBackupOutcome | undefined>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function startLocalBackups(options: LocalBackupsOptions): LocalBackups {
  const { db, dir } = options;
  const tables = localTables(options.tables, options.neverBackedUp);
  const everyMs = options.everyMs ?? 15 * 60_000;
  const idleMs = options.idleMs ?? 2000;
  const maxIdleWaitMs = options.maxIdleWaitMs ?? 60_000;
  const runtime = embeddedRuntime(db);
  /** Table statistics (inserts + updates + deletes) at the last snapshot. */
  let lastCounters: string | undefined;
  /** Content hash of the newest backup on disk; read from it on first use. */
  let lastContentHash: string | undefined;
  let loadedLatest = false;
  let chain: Promise<unknown> = Promise.resolve();
  let stopped = false;
  /** Aborted when the quit deadline passes. */
  const quit = new AbortController();

  const counters = async (): Promise<string> => {
    if (tables.length === 0) return '';
    const list = sql.join(
      tables.map((table) => sql`(${table.schema}, ${table.name})`),
      sql`, `,
    );
    const rows = rowsOf<{ name: string; changes: string | number }>(
      await runInBackground(() =>
        db.execute(sql`
          select schemaname || '.' || relname as name, n_tup_ins + n_tup_upd + n_tup_del as changes
            from pg_stat_user_tables where (schemaname, relname) in (${list}) order by 1`),
      ),
    );
    return rows.map((row) => `${row.name}=${row.changes}`).join(',');
  };

  const run = async (force: boolean): Promise<LocalBackupOutcome> => {
    const started = performance.now();
    const current = await counters();
    if (!force && lastCounters !== undefined && current === lastCounters) {
      return { written: false, reason: 'unchanged' };
    }
    if (!loadedLatest) {
      loadedLatest = true;
      const [latest] = await listLocalBackups(dir);
      if (latest) {
        lastContentHash = await readLocalBackup(latest.path).then(
          (backup) => backup.contentHash,
          () => undefined,
        );
      }
    }
    const backup = await snapshotLocalData(db, tables, options.now, {
      signal: quit.signal,
      ...(options.neverBackedUp ? { neverBackedUp: options.neverBackedUp } : {}),
    });
    if (quit.signal.aborted) throw new BackupDeadlineError();
    lastCounters = current;
    if (backup.contentHash === lastContentHash) return { written: false, reason: 'unchanged' };
    const written = await writeLocalBackup(dir, backup, { keep: options.keep ?? 5 });
    lastContentHash = backup.contentHash;
    const rows = backup.tables.reduce((sum, table) => sum + table.rowCount, 0);
    const outcome = { written: true as const, ...written, rows, ms: performance.now() - started };
    options.log?.info(
      { path: written.path, bytes: written.bytes, rows, ms: outcome.ms },
      'local data backup written',
    );
    return outcome;
  };

  const enqueue = (force: boolean) => {
    const next = chain.then(() => run(force));
    chain = next.catch(() => {});
    return next;
  };

  const waitForIdle = async () => {
    if (!runtime) return;
    const deadline = Date.now() + maxIdleWaitMs;
    while (!stopped && runtime.scheduler.idleMs() < idleMs && Date.now() < deadline) {
      await sleep(Math.min(500, idleMs));
    }
  };

  const timer = setInterval(() => {
    void (async () => {
      await waitForIdle();
      if (stopped) return;
      await enqueue(false);
    })().catch((error: unknown) => options.log?.warn({ err: error }, 'local data backup failed'));
  }, everyMs);
  timer.unref();

  return {
    backupNow: () => enqueue(false),
    async stop(stopOptions = {}) {
      stopped = true;
      clearInterval(timer);
      const deadline = setTimeout(() => quit.abort(), stopOptions.deadlineMs ?? 5000);
      try {
        await chain;
        // Statistics reach the counters with a delay, so the final backup always compares
        // content instead.
        return stopOptions.final ? await enqueue(true) : undefined;
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}
