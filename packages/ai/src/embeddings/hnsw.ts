// SPDX-License-Identifier: AGPL-3.0-only

// The HNSW index on `ai.embeddings` (cosine, real chunks only), declared outside the drizzle
// schema and created by the first completed bulk index (and retried by the heal job) rather than
// in the migration: built once over the bulk rows instead of row by row.
//
// On Postgres only. The embedded runtime (PGlite) keeps the exact scan: its one
// connection would be held for the whole build (the app freezes), the graph for
// `embeddingMaxChunks` 768-d rows is about 780 MB inside the 2 GB WASM heap, and a build that
// spills to disk is several times slower. An exact scan filtered to one user's rows stays fast
// enough at that size.
//
// Postgres builds it `concurrently` on a dedicated pooled connection with `maintenance_work_mem`
// sized from the row count (at most 1 GB), under a session advisory lock so two jobs (two users
// finishing a bulk index at once, or the heal job) never build or drop it at the same time. An
// invalid leftover of an interrupted build is dropped first.
import { embeddedRuntime, type Database } from '@cophrase/db';
import { sql } from 'drizzle-orm';
import { REFUSED_CHUNK, rowsOf } from './store.ts';

export const HNSW_INDEX = 'embeddings_hnsw_idx';
/** Bytes of HNSW graph per 768-d `vector` row, with headroom (about 3 KB of data plus links). */
const BYTES_PER_ROW = 4_000;
const MIN_BUILD_MEMORY_MB = 64;
const MAX_BUILD_MEMORY_MB = 1_024;
const BUILD_LOCK = 'ai.embeddings_hnsw';

/** The node-postgres pool behind a remote database (`db.$client`), as far as this file uses it. */
interface PoolLike {
  connect(): Promise<{
    query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
    release(): void;
  }>;
}

/** `built`, `exists` (valid already), `skipped` (embedded runtime) or `busy` (built elsewhere). */
export type HnswOutcome = 'built' | 'exists' | 'skipped' | 'busy';

/** Whether the index exists and is valid. */
export async function hnswIndexState(db: Database): Promise<'valid' | 'invalid' | 'missing'> {
  const [row] = rowsOf<{ valid: boolean | string }>(
    await db.execute(sql`select i.indisvalid as valid from pg_index i
      join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'ai' and c.relname = ${HNSW_INDEX}`),
  );
  if (!row) return 'missing';
  return row.valid === true || row.valid === 't' ? 'valid' : 'invalid';
}

/** `maintenance_work_mem` for a build over `rows` rows, in MB. */
export function buildMemoryMb(rows: number): number {
  return Math.min(
    MAX_BUILD_MEMORY_MB,
    Math.max(MIN_BUILD_MEMORY_MB, Math.ceil((rows * BYTES_PER_ROW) / 1_048_576)),
  );
}

/** Creates the index when missing or invalid (Postgres only; see the header). */
export async function ensureHnswIndex(db: Database): Promise<HnswOutcome> {
  if (embeddedRuntime(db)) return 'skipped';
  if ((await hnswIndexState(db)) === 'valid') return 'exists';
  const pool = (db as unknown as { $client?: PoolLike }).$client;
  if (!pool || typeof pool.connect !== 'function') return 'skipped';
  const client = await pool.connect();
  try {
    const locked = await client.query<{ locked: boolean }>(
      `select pg_try_advisory_lock(hashtextextended($1, 0)) as locked`,
      [BUILD_LOCK],
    );
    if (!locked.rows[0]?.locked) return 'busy';
    try {
      const state = await hnswIndexState(db);
      if (state === 'valid') return 'exists';
      if (state === 'invalid') {
        await client.query(`drop index concurrently if exists ai.${HNSW_INDEX}`);
      }
      const counted = await client.query<{ n: string }>(
        `select count(*) as n from ai.embeddings where chunk < ${REFUSED_CHUNK}`,
      );
      const memory = buildMemoryMb(Number(counted.rows[0]?.n ?? 0));
      await client.query(`set maintenance_work_mem = '${memory}MB'`);
      await client.query(
        `create index concurrently if not exists ${HNSW_INDEX} on ai.embeddings ` +
          `using hnsw (embedding vector_cosine_ops) where chunk < ${REFUSED_CHUNK}`,
      );
      return 'built';
    } finally {
      await client.query('reset maintenance_work_mem');
      await client.query(`select pg_advisory_unlock(hashtextextended($1, 0))`, [BUILD_LOCK]);
    }
  } finally {
    client.release();
  }
}
