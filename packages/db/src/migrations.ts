// SPDX-License-Identifier: AGPL-3.0-only

// Per-module migrations. Core and every module have their own
// drizzle-kit migrations folder and their own journal table in the `drizzle` schema, so a
// module's history never mixes with another's. Core is always applied first, then modules in
// dependency order.
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database, Executor, Transaction } from './database.ts';

export interface MigrationModule {
  /** Module id, e.g. `notes-demo`. Also names the journal table. */
  id: string;
  /** Absolute path of the module's drizzle-kit `out` folder. */
  migrationsFolder: string;
  /** Modules whose migrations must run first. Core is implicit. */
  requires?: readonly string[];
}

export const CORE_MODULE_ID = 'core';

/** Postgres schema holding every journal table. */
export const MIGRATIONS_SCHEMA = 'drizzle';

/** Journal table for a module: `drizzle.__migrations_<id>`. */
export function migrationsTableFor(moduleId: string): string {
  return `__migrations_${moduleId.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}`;
}

/**
 * Settings for a module's `drizzle.config.ts`, so drizzle-kit and the runner agree on the
 * journal table.
 */
export function drizzleKitMigrations(moduleId: string) {
  return { table: migrationsTableFor(moduleId), schema: MIGRATIONS_SCHEMA };
}

/** The core tables in `public` (platform and identity tables). */
export const coreMigrations: MigrationModule = {
  id: CORE_MODULE_ID,
  migrationsFolder: fileURLToPath(new URL('../migrations/core', import.meta.url)),
};

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** Core first, then modules so that every module follows the modules it requires. */
export function orderModules(modules: readonly MigrationModule[]): MigrationModule[] {
  const byId = new Map<string, MigrationModule>();
  for (const module of modules) {
    if (module.id === CORE_MODULE_ID)
      throw new MigrationError(`"${CORE_MODULE_ID}" is reserved for core migrations`);
    if (byId.has(module.id)) throw new MigrationError(`Module "${module.id}" is listed twice`);
    byId.set(module.id, module);
  }
  const ordered: MigrationModule[] = [coreMigrations];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (module: MigrationModule, path: string[]) => {
    const current = state.get(module.id);
    if (current === 'done') return;
    if (current === 'visiting') {
      throw new MigrationError(`Module dependency cycle: ${[...path, module.id].join(' -> ')}`);
    }
    state.set(module.id, 'visiting');
    for (const dependency of module.requires ?? []) {
      if (dependency === CORE_MODULE_ID) continue;
      const required = byId.get(dependency);
      if (!required) {
        throw new MigrationError(
          `Module "${module.id}" requires "${dependency}", which is not loaded`,
        );
      }
      visit(required, [...path, module.id]);
    }
    state.set(module.id, 'done');
    ordered.push(module);
  };
  for (const module of modules) visit(module, []);
  return ordered;
}

interface JournalRow {
  hash: string;
  tag: string | null;
  created_at: string | number | bigint | null;
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

/** One migration file of a module, read from its drizzle-kit journal. */
export interface ModuleMigration {
  /** Journal tag, e.g. `0000_initial`; journal rows are matched by it. */
  tag: string;
  folderMillis: number;
  /** sha256 of the normalized file (LF line endings, no trailing whitespace). */
  hash: string;
  statements: string[];
}

const BREAKPOINT = '--> statement-breakpoint';

/** Normalizes a migration file so line endings and trailing whitespace never change its hash. */
export function normalizeMigrationSql(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();
}

/**
 * The hash a journal row stores for a migration file's text: sha256 (hex) of the normalized text
 * ({@link normalizeMigrationSql}).
 */
export function hashMigrationSql(text: string): string {
  return createHash('sha256').update(normalizeMigrationSql(text)).digest('hex');
}

/**
 * Counts SQL statements in a chunk, skipping comments, quoted strings, quoted identifiers and
 * dollar-quoted bodies. Comment-only chunks count as zero.
 */
export function countSqlStatements(chunk: string): number {
  let count = 0;
  let content = false;
  let i = 0;
  const n = chunk.length;
  while (i < n) {
    const c = chunk[i]!;
    const next = chunk[i + 1];
    if (c === '-' && next === '-') {
      const end = chunk.indexOf('\n', i);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (chunk[i] === '/' && chunk[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (chunk[i] === '*' && chunk[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      continue;
    }
    if (c === ';') {
      if (content) count += 1;
      content = false;
      i += 1;
      continue;
    }
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    content = true;
    if (c === "'" || c === '"') {
      const escapes = c === "'" && /[eE]/.test(chunk[i - 1] ?? '');
      i += 1;
      while (i < n) {
        if (escapes && chunk[i] === '\\') i += 2;
        else if (chunk[i] === c && chunk[i + 1] === c) i += 2;
        else if (chunk[i] === c) break;
        else i += 1;
      }
      i += 1;
      continue;
    }
    if (c === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(chunk.slice(i));
      if (tag) {
        const close = chunk.indexOf(tag[0], i + tag[0].length);
        i = close === -1 ? n : close + tag[0].length;
        continue;
      }
    }
    i += 1;
  }
  return count + (content ? 1 : 0);
}

function readModule(module: MigrationModule): ModuleMigration[] {
  const fail = (message: string): never => {
    throw new MigrationError(
      `Cannot read migrations of module "${module.id}" in ${module.migrationsFolder}: ${message}`,
    );
  };
  let entries: { tag: string; when: number }[] = [];
  try {
    const journal = JSON.parse(
      readFileSync(join(module.migrationsFolder, 'meta', '_journal.json'), 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    entries = journal.entries;
  } catch (error) {
    fail((error as Error).message);
  }
  return entries.map((entry) => {
    let text = '';
    try {
      text = normalizeMigrationSql(
        readFileSync(join(module.migrationsFolder, `${entry.tag}.sql`), 'utf8'),
      );
    } catch (error) {
      fail((error as Error).message);
    }
    // Every chunk between breakpoints runs as one prepared statement, which PGlite (and the
    // extended protocol generally) only accepts as a single statement. Module authors: put
    // `--> statement-breakpoint` between statements in hand-written migrations.
    const statements = text
      .split(BREAKPOINT)
      .map((chunk) => chunk.trim())
      .filter((chunk) => countSqlStatements(chunk) > 0);
    statements.forEach((chunk, index) => {
      if (countSqlStatements(chunk) > 1) {
        fail(
          `${entry.tag}.sql chunk ${index + 1} has more than one SQL statement; separate statements with "${BREAKPOINT}"`,
        );
      }
    });
    return {
      tag: entry.tag,
      folderMillis: entry.when,
      hash: hashMigrationSql(text),
      statements,
    };
  });
}

const journalTable = (table: string) =>
  sql`${sql.identifier(MIGRATIONS_SCHEMA)}.${sql.identifier(table)}`;

async function tableExists(db: Executor, table: string): Promise<boolean> {
  const result = await db.execute(
    sql`select to_regclass(${`${MIGRATIONS_SCHEMA}.${table}`}) as name`,
  );
  return rowsOf<{ name: string | null }>(result)[0]?.name != null;
}

interface AppliedMigrations {
  /** Applied hashes by tag, for the tags of `migrations`. */
  byTag: Map<string, string>;
  /** Every row of the journal, including rows of tags the code does not know. */
  rows: number;
}

/**
 * Applied hashes by tag. Rows written without a tag are matched by their journal timestamp; rows
 * of tags the code does not know are counted but otherwise ignored.
 */
async function appliedMigrations(
  db: Executor,
  table: string,
  migrations: readonly ModuleMigration[],
): Promise<AppliedMigrations> {
  if (!(await tableExists(db, table))) return { byTag: new Map(), rows: 0 };
  const result = await db.execute(sql`select * from ${journalTable(table)}`);
  const byMillis = new Map(migrations.map((m) => [m.folderMillis, m.tag]));
  const known = new Set(migrations.map((m) => m.tag));
  const byTag = new Map<string, string>();
  const rows = rowsOf<JournalRow>(result);
  for (const row of rows) {
    const tag = row.tag ?? byMillis.get(Number(row.created_at));
    if (tag && known.has(tag)) byTag.set(tag, row.hash);
  }
  return { byTag, rows: rows.length };
}

/** A migration module with its files read (`readMigrations`). */
export interface ReadModule {
  module: MigrationModule;
  migrations: ModuleMigration[];
}

/**
 * Reads the journal and files of each module, in the order given, so a bad file fails before any
 * SQL runs. Throws a `MigrationError` for a missing journal or file, or a chunk holding more than
 * one statement.
 */
export function readMigrations(modules: readonly MigrationModule[]): ReadModule[] {
  return modules.map((module) => ({ module, migrations: readModule(module) }));
}

/**
 * Applies the pending migrations of `modules` (already read and ordered) inside the caller's
 * transaction, one journal table per module. A migration whose file changed after it was applied
 * is a `MigrationError`. `runMigrations` calls it after taking its lock; a caller holding the
 * same lock (`lockMigrations`) can use it to apply other migration folders in its own transaction.
 */
export async function applyModules(tx: Transaction, modules: readonly ReadModule[]): Promise<void> {
  await tx.execute(sql`create schema if not exists ${sql.identifier(MIGRATIONS_SCHEMA)}`);
  for (const { module, migrations } of modules) {
    const table = migrationsTableFor(module.id);
    await tx.execute(sql`
      create table if not exists ${journalTable(table)} (
        id serial primary key,
        hash text not null,
        created_at bigint,
        tag text
      )`);
    await tx.execute(sql`alter table ${journalTable(table)} add column if not exists tag text`);
    const applied = await appliedMigrations(tx, table, migrations);
    if (applied.rows > 0 && applied.byTag.size === 0 && migrations.length > 0) {
      // Another version's migrations made this module's tables: applying this version's would
      // fail half-way (or worse, succeed on top of them).
      throw new MigrationError(
        `module "${module.id}": this database was migrated by a different version of the app and cannot be opened by this one`,
      );
    }
    for (const migration of migrations) {
      const appliedHash = applied.byTag.get(migration.tag);
      if (appliedHash !== undefined) {
        if (appliedHash !== migration.hash) {
          throw new MigrationError(
            `Module "${module.id}": migration ${migration.tag} was changed after it was applied`,
          );
        }
        continue;
      }
      for (const statement of migration.statements) await tx.execute(sql.raw(statement));
      await tx.execute(
        sql`insert into ${journalTable(table)} (hash, created_at, tag)
            values (${migration.hash}, ${migration.folderMillis}, ${migration.tag})`,
      );
    }
  }
}

/**
 * Takes the migrations' advisory lock for the rest of the transaction (concurrent runs
 * serialize on it) and pins the search path: pg_catalog first (implicitly), then `public`, own
 * temp objects last. No `"$user"` schema, so a schema named after the migrating role can never
 * shadow anything.
 */
export async function lockMigrations(tx: Transaction): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('cophrase.migrations', 0))`);
  await tx.execute(sql`set local search_path = public, pg_temp`);
}

export interface RunMigrationsOptions {
  /**
   * Runs in the same transaction before any module migrates; a host can create or adjust its own
   * tables and journal rows here. It runs after the lock is taken and before any journal is read,
   * so a failure there changes nothing. `modules` are the modules this run applies, in its order
   * (core first).
   */
  beforeMigrate?: (tx: Transaction, modules: readonly MigrationModule[]) => Promise<void>;
}

/**
 * Applies pending migrations of core and `modules`, in one transaction under an advisory lock,
 * so concurrent boots serialize and a failure leaves the database unchanged. A module whose
 * journal holds rows but none of a migration the code knows is a `MigrationError`: another
 * version of the app migrated this database.
 */
export async function runMigrations(
  db: Database,
  modules: readonly MigrationModule[] = [],
  options: RunMigrationsOptions = {},
): Promise<void> {
  const ordered = readMigrations(orderModules(modules));
  await db.transaction(async (tx) => {
    await lockMigrations(tx);
    await options.beforeMigrate?.(
      tx,
      ordered.map(({ module }) => module),
    );
    await applyModules(tx, ordered);
  });
}

export interface ModuleMigrationStatus {
  id: string;
  total: number;
  applied: number;
  /** Journal tags (`0000_name`) not applied yet. */
  pending: string[];
  /** Applied migrations whose file content changed since. */
  changed: string[];
}

export async function migrationStatus(
  db: Database,
  modules: readonly MigrationModule[] = [],
): Promise<ModuleMigrationStatus[]> {
  const statuses: ModuleMigrationStatus[] = [];
  for (const module of orderModules(modules)) {
    const migrations = readModule(module);
    const applied = await appliedMigrations(db, migrationsTableFor(module.id), migrations);
    const pending: string[] = [];
    const changed: string[] = [];
    for (const migration of migrations) {
      const hash = applied.byTag.get(migration.tag);
      if (hash === undefined) pending.push(migration.tag);
      else if (hash !== migration.hash) changed.push(migration.tag);
    }
    statuses.push({
      id: module.id,
      total: migrations.length,
      applied: migrations.length - pending.length,
      pending,
      changed,
    });
  }
  return statuses;
}

/**
 * Boot check: throws a `MigrationError` naming every module whose journal is not fully
 * applied (or whose applied migrations changed). The server refuses to start on it.
 */
export async function assertMigrationsApplied(
  db: Database,
  modules: readonly MigrationModule[] = [],
): Promise<void> {
  const problems = (await migrationStatus(db, modules)).filter(
    (status) => status.pending.length > 0 || status.changed.length > 0,
  );
  if (problems.length === 0) return;
  const lines = problems.map((status) => {
    const parts: string[] = [];
    if (status.pending.length)
      parts.push(`${status.pending.length} pending (${status.pending.join(', ')})`);
    if (status.changed.length) parts.push(`changed after apply (${status.changed.join(', ')})`);
    return `  - ${status.id}: ${parts.join('; ')}`;
  });
  throw new MigrationError(
    `Database migrations are not fully applied for module(s) ${problems.map((s) => `"${s.id}"`).join(', ')}:\n${lines.join('\n')}\nRun the migrations before starting the server.`,
  );
}
