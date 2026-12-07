// SPDX-License-Identifier: AGPL-3.0-only

// Disposable databases for tests: in-memory PGlite, and a fresh Postgres database created on
// the server at TEST_DATABASE_URL (dropped again on close).
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createDatabase, type DatabaseHandle } from './database.ts';
import { coreMigrations, runMigrations, type MigrationModule } from './migrations.ts';

export interface TestDatabaseOptions {
  /** Apply core (and these modules') migrations. Default true. */
  migrate?: boolean;
  modules?: readonly MigrationModule[];
}

/** Migrated data directories per module set, built once per test process. */
const pgliteTemplates = new Map<string, Promise<Uint8Array>>();

/** Hash of every migration file of these modules (and core), so a changed migration rebuilds. */
function migrationsHash(modules: readonly MigrationModule[]): string {
  const hash = createHash('sha256');
  const folders = [coreMigrations, ...modules]
    .map((module) => `${module.id}\0${module.migrationsFolder}`)
    .sort();
  for (const entry of folders) {
    const folder = entry.slice(entry.indexOf('\0') + 1);
    hash.update(entry);
    for (const name of readdirSync(folder)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      hash.update(name).update(readFileSync(join(folder, name)));
    }
  }
  return hash.digest('hex').slice(0, 32);
}

/** Templates shared by test processes on this machine (each test file runs in its own). */
const TEMPLATE_DIR = join(tmpdir(), 'cophrase-test-templates');

function migratedTemplate(modules: readonly MigrationModule[]): Promise<Uint8Array> {
  const key = migrationsHash(modules);
  let template = pgliteTemplates.get(key);
  if (!template) {
    template = (async () => {
      const file = join(TEMPLATE_DIR, `${key}.tar`);
      try {
        return new Uint8Array(readFileSync(file));
      } catch {
        // Not built yet on this machine.
      }
      const handle = await createDatabase({ memory: true });
      try {
        await runMigrations(handle.db, modules);
        const bytes = await handle.runtime!.connection.dumpDataDir();
        mkdirSync(TEMPLATE_DIR, { recursive: true });
        // Write then rename, so a concurrent reader never sees half a file.
        const partial = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
        writeFileSync(partial, bytes);
        renameSync(partial, file);
        return bytes;
      } finally {
        await handle.close();
      }
    })();
    template.catch(() => pgliteTemplates.delete(key));
    pgliteTemplates.set(key, template);
  }
  return template;
}

/**
 * Disposable in-memory PGlite with pgvector, migrated by default. A migrated database is cloned
 * from a per-process template (about 90 ms) instead of booted and migrated each time (about 1 s).
 */
export async function createTestPglite(options: TestDatabaseOptions = {}): Promise<DatabaseHandle> {
  if (options.migrate === false) return createDatabase({ memory: true });
  const template = await migratedTemplate(options.modules ?? []);
  return createDatabase({ memory: true, template });
}

/**
 * The Postgres server for tests, or undefined when TEST_DATABASE_URL is unset (tests skip).
 * In CI (`CI` set) a missing URL is an error, so Postgres tests can never be skipped there.
 */
export function testPostgresUrl(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const url = env.TEST_DATABASE_URL?.trim();
  if (url) return url;
  if (env.CI && env.CI !== 'false') {
    throw new Error('TEST_DATABASE_URL must be set in CI; Postgres tests may not be skipped there');
  }
  return undefined;
}

export interface TestPostgres extends DatabaseHandle {
  databaseUrl: string;
  databaseName: string;
}

/**
 * Creates a fresh database on the TEST_DATABASE_URL server, migrated by default. `close()`
 * drops it. Throws when TEST_DATABASE_URL is unset; guard with `testPostgresUrl()`.
 */
export async function createTestPostgres(options: TestDatabaseOptions = {}): Promise<TestPostgres> {
  const serverUrl = testPostgresUrl();
  if (!serverUrl) throw new Error('TEST_DATABASE_URL is not set');
  const databaseName = `cophrase_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  try {
    await admin.query(`create database "${databaseName}"`);
  } finally {
    await admin.end();
  }
  const url = new URL(serverUrl);
  url.pathname = `/${databaseName}`;
  const databaseUrl = url.toString();
  const handle = await createDatabase({ databaseUrl, poolMax: 20 });
  const drop = async () => {
    await handle.close();
    const cleanup = new pg.Client({ connectionString: serverUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`drop database if exists "${databaseName}" with (force)`);
    } finally {
      await cleanup.end();
    }
  };
  try {
    if (options.migrate !== false) await runMigrations(handle.db, options.modules ?? []);
  } catch (error) {
    await drop();
    throw error;
  }
  return { ...handle, databaseUrl, databaseName, close: drop };
}

/**
 * The statements drizzle-kit would generate to bring a migrations folder up to `schema` (a
 * module's exports, tables among them): its latest snapshot against the schema. Empty when the
 * committed migrations agree with the schema. Hand-written statements are not in snapshots, so
 * they are not compared.
 */
export async function pendingSchemaChanges(
  schema: Record<string, unknown>,
  migrationsFolder: string,
): Promise<string[]> {
  const { generateDrizzleJson, generateMigration } = await import('drizzle-kit/api');
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: { idx: number }[] };
  const last = journal.entries.at(-1);
  if (!last) throw new Error(`No migrations in ${migrationsFolder}`);
  const snapshot = JSON.parse(
    readFileSync(
      join(migrationsFolder, 'meta', `${String(last.idx).padStart(4, '0')}_snapshot.json`),
      'utf8',
    ),
  ) as { id: string };
  // drizzle-kit's snapshot types do not resolve for the linter, so they pass through as is.
  const current: unknown = generateDrizzleJson(schema, snapshot.id);
  return generateMigration(snapshot, current);
}
