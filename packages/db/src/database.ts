// SPDX-License-Identifier: AGPL-3.0-only

// One Drizzle database type for both drivers: node-postgres (a networked server, given a
// connection URL) and PGlite (embedded, in a data folder or in memory for tests). Server code
// depends only on `Database` and `Transaction` and never on the driver.
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import {
  currentLabel,
  currentLane,
  LaneScheduler,
  registerEmbeddedRuntime,
  type EmbeddedRuntime,
  type Lane,
  type SchedulerOptions,
} from './lanes.ts';

/** A Drizzle database on either driver. */
export type Database = PgDatabase<PgQueryResultHKT, Record<string, never>>;

/**
 * The `tx` passed to `db.transaction`. Inside a transaction every query must use `tx`, never
 * `db`: PGlite has a single connection, so a `db` query there waits forever.
 */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/** Either a database or a transaction, for functions that work in both. */
export type Executor = Database | Transaction;

export type Driver = 'postgres' | 'pglite';

/** Set for the duration of every `db.transaction` callback (both drivers). */
const transactionScope = new AsyncLocalStorage<true>();

/**
 * Whether the calling code runs inside a `db.transaction` callback (of any database built by
 * `createDatabase`). Code that must open its own transaction or read through `db` (the in-process
 * command runner, command id derivation) refuses when this is true: on PGlite such a query waits
 * for the only connection, and on Postgres it would silently use a second one, outside the
 * caller's transaction.
 */
export function insideTransaction(): boolean {
  return transactionScope.getStore() === true;
}

/** Marks every `db.transaction` callback for `insideTransaction` (savepoints are already inside). */
function trackTransactions(db: Database): Database {
  const transaction = db.transaction.bind(db);
  db.transaction = (callback, config) =>
    transactionScope.run(true, () => transaction(callback, config));
  return db;
}

export interface EmbeddedOptions {
  /** Priority-lane scheduler settings (slow-transaction reporting). */
  runtime?: SchedulerOptions;
  /**
   * An initialised data directory (`createDataDirTemplate`), unpacked when `dataDir` has not
   * been initialised yet, so first run skips `initdb` and its memory peak.
   */
  template?: Uint8Array;
}

export type DatabaseConfig =
  /** Postgres via a `pg` connection pool. */
  | { databaseUrl: string; poolMax?: number }
  /** PGlite persisted in a directory. */
  | ({ dataDir: string } & EmbeddedOptions)
  /** PGlite in memory (tests). */
  | ({ memory: true } & EmbeddedOptions);

export interface DatabaseHandle {
  db: Database;
  driver: Driver;
  /** The embedded runtime (scheduler and raw connection); PGlite only. */
  runtime?: EmbeddedRuntime;
  /** Closes the pool or the PGlite instance (after the running and queued operations). */
  close: () => Promise<void>;
}

/**
 * Server settings for the embedded database.
 * PGlite never checkpoints on its own, so a small `max_wal_size` only bounds the WAL together
 * with the app-managed `CHECKPOINT` (see `startMaintenance`). A small GIN pending list keeps
 * full-text inserts and searches from stalling on large merges.
 */
export const EMBEDDED_POSTGRES_SETTINGS: readonly string[] = [
  'max_wal_size = 64MB',
  'min_wal_size = 32MB',
  'gin_pending_list_limit = 256kB',
];

/** Whether `dataDir` holds an initialised PGlite data directory. */
export function isDataDirInitialized(dataDir: string): boolean {
  return existsSync(join(dataDir, 'PG_VERSION'));
}

export async function createDatabase(config: DatabaseConfig): Promise<DatabaseHandle> {
  if ('databaseUrl' in config) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.poolMax ?? 10 });
    const db = trackTransactions(drizzlePg(pool));
    // `pool.end()` resolves once its clients were asked to end, not once their connections closed.
    // A backend terminated in between (a test dropping the database `with (force)` right after)
    // makes the client's error reach the pool's `error` event, an uncaught `57P01`. Close waits
    // until every connected client's connection has ended (`remove` fires after it).
    const connected = new Set<pg.PoolClient>();
    let allEnded: (() => void) | undefined;
    pool.on('connect', (client) => connected.add(client));
    pool.on('remove', (client) => {
      connected.delete(client);
      if (connected.size === 0) allEnded?.();
    });
    const close = async () => {
      const ended = new Promise<void>((resolve) => (allEnded = resolve));
      await pool.end();
      if (connected.size > 0) await ended;
    };
    return { db, driver: 'postgres', close };
  }
  const dataDir = 'dataDir' in config ? config.dataDir : undefined;
  // A template seeds a new directory, or an in-memory database (tests clone a migrated one).
  const useTemplate =
    config.template !== undefined && (dataDir === undefined || !isDataDirInitialized(dataDir));
  const client = new PGlite(dataDir ?? 'memory://', {
    extensions: { vector },
    postgresqlconf: [...EMBEDDED_POSTGRES_SETTINGS],
    ...(useTemplate ? { loadDataDir: new Blob([new Uint8Array(config.template!)]) } : {}),
  });
  try {
    await client.waitReady;
  } catch (error) {
    // A start that fails (a damaged data directory) keeps the files it opened open, and `close()`
    // needs a started database. Windows cannot move a directory aside for a rebuild while a file
    // in it is open.
    await client.fs?.closeFs().catch(() => {});
    throw error;
  }
  return embeddedHandle(client, dataDir, config.runtime);
}

/**
 * Puts the priority-lane scheduler in front of a PGlite instance. Drizzle sees a client whose
 * `query`, `exec` and `transaction` each wait for the connection in the caller's lane.
 */
function embeddedHandle(
  client: PGlite,
  dataDir: string | undefined,
  options: SchedulerOptions | undefined,
): DatabaseHandle {
  const scheduler = new LaneScheduler(options);
  const lane = (requested: Lane | undefined) => requested ?? currentLane();
  const scheduled = {
    query: (query: string, params?: unknown[], queryOptions?: object) =>
      scheduler.run(currentLane(), currentLabel('query'), () =>
        client.query(query, params, queryOptions),
      ),
    exec: (query: string, execOptions?: object) =>
      scheduler.run(currentLane(), currentLabel('exec'), () => client.exec(query, execOptions)),
    transaction: <T>(callback: Parameters<PGlite['transaction']>[0]) =>
      scheduler.run(currentLane(), currentLabel('transaction'), () =>
        client.transaction(callback),
      ) as Promise<T>,
  };
  const db = trackTransactions(drizzlePglite(scheduled as unknown as PGlite));
  const runtime: EmbeddedRuntime = {
    scheduler,
    dataDir,
    connection: {
      async exec(query, execOptions = {}) {
        await scheduler.run(lane(execOptions.lane), execOptions.label ?? 'exec', () =>
          client.exec(query),
        );
      },
      async query<T>(
        query: string,
        params: unknown[] = [],
        queryOptions: { lane?: Lane; label?: string } = {},
      ) {
        const result = await scheduler.run(
          lane(queryOptions.lane),
          queryOptions.label ?? 'query',
          () => client.query<T>(query, params),
        );
        return result.rows;
      },
      async dumpDataDir() {
        return scheduler.run(lane(undefined), 'dump', async () => {
          await client.exec('CHECKPOINT');
          return new Uint8Array(await (await client.dumpDataDir('none')).arrayBuffer());
        });
      },
    },
  };
  registerEmbeddedRuntime(db, runtime);
  return {
    db,
    driver: 'pglite',
    runtime,
    async close() {
      await scheduler.close();
      await client.close();
    },
  };
}
