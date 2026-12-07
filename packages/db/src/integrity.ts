// SPDX-License-Identifier: AGPL-3.0-only

// Startup integrity check for the embedded database. PGlite
// cannot fsync, so a power loss can leave a damaged data directory. Before the server starts:
//
// 1. the database opens (done by the caller; a damaged `pg_control` fails here),
// 2. every module's migration journal is readable and its applied migrations match the code,
// 3. every table in the core and module schemas can be counted, once by a sequential scan and
//    once through an index; a truncated or missing heap or index file shows up as an error or
//    as two different counts,
// 4. a hash of the schema (tables, columns, constraints, indexes) matches the one stored after
//    the last migration run.
import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { Database, Executor } from './database.ts';
import { MIGRATIONS_SCHEMA, migrationStatus, type MigrationModule } from './migrations.ts';

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Holds the stored schema hash; in the migrations schema, outside every module's tables. */
const STATE_TABLE = '__runtime_state';
const SCHEMA_HASH_KEY = 'schema_hash';

/** Schemas that are not the application's. */
const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast'];

export interface IntegrityProblem {
  check: 'open' | 'migrations' | 'table' | 'schema_hash';
  /** The module or schema-qualified table, when the problem is specific to one. */
  subject?: string;
  message: string;
}

export interface IntegrityReport {
  ok: boolean;
  problems: IntegrityProblem[];
  /** Tables counted. */
  tables: number;
  /** Rows counted across all tables. */
  rows: number;
  durationMs: number;
}

export interface IntegrityOptions {
  /** Also count every table through an index (detects truncated heap files). Default true. */
  indexCrossCheck?: boolean;
}

interface StoredSchemaHash {
  schemaHash: string;
  /** Fingerprint of every applied migration when the hash was stored. */
  journal: string;
}

/** The application's tables (every user schema, including the migration journals). */
export async function listTables(db: Executor): Promise<string[]> {
  const rows = rowsOf<{ schema: string; name: string }>(
    await db.execute(sql`
      select n.nspname as schema, c.relname as name
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind in ('r', 'p')
         and n.nspname <> all (${sql.raw(`array[${SYSTEM_SCHEMAS.map((s) => `'${s}'`).join(', ')}]`)})
         and n.nspname not like 'pg_temp%'
       order by 1, 2`),
  );
  return rows.map((row) => `${row.schema}.${row.name}`);
}

/**
 * A hash of the application schema outside the migration journals: tables, columns with
 * types, defaults and nullability, constraints and indexes. Stable across restarts; changes
 * only through DDL.
 */
export async function computeSchemaHash(db: Executor): Promise<string> {
  const excluded = sql.raw(
    `array[${[...SYSTEM_SCHEMAS, MIGRATIONS_SCHEMA].map((s) => `'${s}'`).join(', ')}]`,
  );
  const lines = rowsOf<{ line: string }>(
    await db.execute(sql`
      select line from (
        select format('column %s.%s.%s %s %s %s', n.nspname, c.relname, a.attname,
                      format_type(a.atttypid, a.atttypmod),
                      case when a.attnotnull then 'not null' else 'null' end,
                      coalesce(pg_get_expr(d.adbin, d.adrelid), '')) as line
          from pg_attribute a
          join pg_class c on c.oid = a.attrelid
          join pg_namespace n on n.oid = c.relnamespace
          left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
         where c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
           and n.nspname <> all (${excluded}) and n.nspname not like 'pg_temp%'
        union all
        select format('constraint %s.%s.%s %s', n.nspname, c.relname, k.conname,
                      pg_get_constraintdef(k.oid))
          from pg_constraint k
          join pg_class c on c.oid = k.conrelid
          join pg_namespace n on n.oid = c.relnamespace
         where n.nspname <> all (${excluded}) and n.nspname not like 'pg_temp%'
        union all
        select format('index %s.%s', n.nspname, pg_get_indexdef(i.indexrelid))
          from pg_index i
          join pg_class c on c.oid = i.indexrelid
          join pg_namespace n on n.oid = c.relnamespace
         where n.nspname <> all (${excluded}) and n.nspname not like 'pg_temp%'
        union all
        select format('extension %s', extname) from pg_extension
      ) lines order by line collate "C"`),
  );
  const hash = createHash('sha256');
  for (const { line } of lines) hash.update(line).update('\n');
  return hash.digest('hex');
}

/** A fingerprint of every applied migration in every journal table. */
async function journalFingerprint(db: Executor): Promise<string> {
  const tables = rowsOf<{ name: string }>(
    await db.execute(sql`
      select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = ${MIGRATIONS_SCHEMA} and c.relkind = 'r' and c.relname like '\\_\\_migrations\\_%'
       order by 1`),
  );
  const hash = createHash('sha256');
  for (const { name } of tables) {
    const entries = rowsOf<{ hash: string; tag: string | null }>(
      await db.execute(
        sql.raw(
          `select hash, tag from ${quoteIdent(MIGRATIONS_SCHEMA)}.${quoteIdent(name)} order by id`,
        ),
      ),
    );
    hash.update(name).update('\n');
    for (const entry of entries) hash.update(`${entry.tag ?? ''} ${entry.hash}\n`);
  }
  return hash.digest('hex');
}

async function ensureStateTable(db: Executor) {
  await db.execute(sql`create schema if not exists ${sql.identifier(MIGRATIONS_SCHEMA)}`);
  await db.execute(sql`
    create table if not exists ${sql.identifier(MIGRATIONS_SCHEMA)}.${sql.identifier(STATE_TABLE)} (
      key text primary key,
      value jsonb not null,
      updated_at timestamptz not null default now()
    )`);
}

async function readStoredSchemaHash(db: Executor): Promise<StoredSchemaHash | undefined> {
  const [exists] = rowsOf<{ name: string | null }>(
    await db.execute(sql`select to_regclass(${`${MIGRATIONS_SCHEMA}.${STATE_TABLE}`}) as name`),
  );
  if (!exists?.name) return undefined;
  const [row] = rowsOf<{ value: StoredSchemaHash | string }>(
    await db.execute(
      sql`select value from ${sql.identifier(MIGRATIONS_SCHEMA)}.${sql.identifier(STATE_TABLE)} where key = ${SCHEMA_HASH_KEY}`,
    ),
  );
  if (!row) return undefined;
  return typeof row.value === 'string' ? (JSON.parse(row.value) as StoredSchemaHash) : row.value;
}

/**
 * Stores the current schema hash. Call it after every migration run; the integrity check
 * compares against it on the next start.
 */
export async function recordSchemaHash(db: Database): Promise<string> {
  const value: StoredSchemaHash = {
    schemaHash: await computeSchemaHash(db),
    journal: await journalFingerprint(db),
  };
  await ensureStateTable(db);
  await db.execute(sql`
    insert into ${sql.identifier(MIGRATIONS_SCHEMA)}.${sql.identifier(STATE_TABLE)} (key, value)
    values (${SCHEMA_HASH_KEY}, ${JSON.stringify(value)}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()`);
  return value.schemaHash;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Thrown inside the count transaction to report a count mismatch (and roll back). */
class CountMismatch extends Error {}

async function countTable(
  db: Database,
  table: string,
  indexCrossCheck: boolean,
): Promise<{ rows: number; problem?: string }> {
  const [schema, name] = table.split('.') as [string, string];
  const qualified = `${quoteIdent(schema)}.${quoteIdent(name)}`;
  let seqCount = 0;
  try {
    // Both counts see one snapshot, so a concurrent write cannot make them disagree.
    await db.transaction(
      async (tx) => {
        const [row] = rowsOf<{ count: string | number }>(
          await tx.execute(sql.raw(`select count(*) as count from ${qualified}`)),
        );
        seqCount = Number(row?.count ?? 0);
        if (!indexCrossCheck) return;
        const [hasIndex] = rowsOf<{ found: boolean }>(
          await tx.execute(sql`
            select exists (
              select 1 from pg_index i join pg_class ic on ic.oid = i.indexrelid
                join pg_am am on am.oid = ic.relam
               where i.indrelid = ${qualified}::regclass and am.amname = 'btree'
                 and i.indisvalid and i.indpred is null
            ) as found`),
        );
        if (!hasIndex?.found) return;
        // Forces an index (only) scan: it reads the index and, for pages not all-visible, the
        // heap through each entry, so a lost or shortened heap or index file fails or disagrees.
        await tx.execute(sql`set local enable_seqscan = off`);
        await tx.execute(sql`set local enable_bitmapscan = off`);
        const [indexed] = rowsOf<{ count: string | number }>(
          await tx.execute(sql.raw(`select count(*) as count from ${qualified}`)),
        );
        const indexCount = Number(indexed?.count ?? 0);
        if (indexCount !== seqCount) {
          throw new CountMismatch(
            `sequential scan counts ${seqCount} rows but the index counts ${indexCount}`,
          );
        }
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  } catch (error) {
    return { rows: seqCount, problem: message(error) };
  }
  return { rows: seqCount };
}

/**
 * Checks an open database (see the file comment). Never throws for damage it finds: the
 * report lists every problem. Pending migrations (an app upgrade) are not a problem.
 */
export async function checkIntegrity(
  db: Database,
  modules: readonly MigrationModule[] = [],
  options: IntegrityOptions = {},
): Promise<IntegrityReport> {
  const started = performance.now();
  const problems: IntegrityProblem[] = [];
  let tables = 0;
  let rows = 0;

  try {
    // Reads every journal; an unreadable one throws.
    for (const status of await migrationStatus(db, modules)) {
      if (status.changed.length > 0) {
        problems.push({
          check: 'migrations',
          subject: status.id,
          message: `applied migrations differ from the code: ${status.changed.join(', ')}`,
        });
      }
    }
  } catch (error) {
    problems.push({ check: 'migrations', message: message(error) });
  }

  try {
    for (const table of await listTables(db)) {
      const result = await countTable(db, table, options.indexCrossCheck !== false);
      tables += 1;
      rows += result.rows;
      if (result.problem)
        problems.push({ check: 'table', subject: table, message: result.problem });
    }
  } catch (error) {
    problems.push({ check: 'table', message: message(error) });
  }

  try {
    const stored = await readStoredSchemaHash(db);
    // A different journal means migrations ran after the hash was stored (the app stopped in
    // between); the caller records a new hash after migrating.
    if (stored && stored.journal === (await journalFingerprint(db))) {
      const current = await computeSchemaHash(db);
      if (current !== stored.schemaHash) {
        problems.push({
          check: 'schema_hash',
          message: 'the schema differs from the one recorded after the last migration run',
        });
      }
    }
  } catch (error) {
    problems.push({ check: 'schema_hash', message: message(error) });
  }

  return {
    ok: problems.length === 0,
    problems,
    tables,
    rows,
    durationMs: performance.now() - started,
  };
}
