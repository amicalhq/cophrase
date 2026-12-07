// SPDX-License-Identifier: AGPL-3.0-only

// Vector retrieval for `search_mail` (and so Ask AI): the query is embedded once with the
// caller's model, then the top chunks by cosine distance are selected **filtered by the caller's
// active model and readable mailboxes** and joined on `mail.messages` (deleted mail, drafts,
// spam and trash never come back). Chunks below `MIN_SIMILARITY` are dropped (unrelated mail is
// not a match just because it is the nearest). Threads are ranked by their best chunk.
//
// Two plans. The exact scan orders the caller's own rows (found through the
// `(organization_id, model_id, mailbox_id)` index) by distance: always on the embedded runtime (no
// HNSW there) and on Postgres while the caller holds at most `exactScanMaxRows` rows, so a small
// mailbox is never starved by a shared index full of other users' rows. Above that, Postgres uses
// the HNSW index with `hnsw.ef_search = 100`, `hnsw.iterative_scan = relaxed_order` and a
// scan ceiling (`hnsw.max_scan_tuples`); the result is re-sorted by distance (relaxed order
// may return it slightly out of order), and an under-filled result falls back to the exact scan.
//
// Keyword and vector lists are merged by reciprocal rank fusion (k = 60). Retrieval never
// fails a search: semantic search off, not opted in, or any embedding error gives null and the
// caller keeps the keyword results unchanged.
import type { Deployment } from '@cophrase/contracts';
import { embeddedRuntime, type Database, type ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { embedTexts } from '../runtime/embed.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import { activeModel } from './job.ts';
import { chunkCount, REAL_CHUNK, rowsOf } from './store.ts';

/** Chunks the vector query takes before grouping by thread. */
export const VECTOR_CHUNKS = 50;
/** Plan settings (tests lower `exactScanMaxRows` to exercise the HNSW path). */
export const VECTOR_PLAN = {
  /** Postgres: callers with at most this many rows always get the exact scan. */
  exactScanMaxRows: 50_000,
  /** `hnsw.max_scan_tuples` for the filtered HNSW scan. */
  maxScanTuples: 40_000,
};

export interface VectorChunkQuery {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  modelId: Id<'emd'>;
  mailboxIds: readonly Id<'mbx'>[];
  vector: readonly number[];
}

export interface VectorChunkRow {
  message_id: Id<'msg'>;
  thread_id: Id<'thr'>;
  distance: number | string;
}

/**
 * The vector query. `exact` orders by an expression the HNSW index cannot serve, so the
 * planner filters the caller's rows first and sorts them; otherwise the index may be used. The
 * candidates are materialized, then re-sorted by distance.
 */
export function vectorChunksSql(query: VectorChunkQuery, exact: boolean) {
  const literal = sql`${vectorLiteral(query.vector)}::vector`;
  const order = exact ? sql`(e.embedding <=> ${literal}) + 0` : sql`e.embedding <=> ${literal}`;
  return sql`
    with candidates as materialized (
      select e.message_id, m.thread_id, e.embedding <=> ${literal} as distance
      from ai.embeddings e
      join mail.messages m on m.id = e.message_id
      where e.organization_id = ${query.organizationId}
        and e.model_id = ${query.modelId}
        and e.user_id = ${query.userId}
        and e.${REAL_CHUNK}
        and e.mailbox_id in (${sql.join(
          query.mailboxIds.map((id) => sql`${id}`),
          sql`, `,
        )})
        and m.deleted_at is null and not m.draft and m.thread_id is not null
        and not exists (select 1 from mail.message_labels hl join mail.labels hll on hll.id = hl.label_id
          where hl.message_id = m.id and hll.system_id in ('spam', 'trash'))
      order by ${order}
      limit ${VECTOR_CHUNKS}
    )
    select message_id, thread_id, distance from candidates order by distance, message_id`;
}

/** Runs the vector query with the plan chosen as the header says. */
export async function vectorChunks(
  db: Database,
  query: VectorChunkQuery,
): Promise<VectorChunkRow[]> {
  const exact = async () => rowsOf<VectorChunkRow>(await db.execute(vectorChunksSql(query, true)));
  if (embeddedRuntime(db)) return exact();
  const owned = await chunkCount(db, query, query.modelId);
  if (owned <= VECTOR_PLAN.exactScanMaxRows) return exact();
  const rows = await db.transaction(async (tx) => {
    await tx.execute(sql`set local hnsw.ef_search = 100`);
    await tx.execute(sql`set local hnsw.iterative_scan = relaxed_order`);
    await tx.execute(
      sql.raw(`set local hnsw.max_scan_tuples = ${Math.trunc(VECTOR_PLAN.maxScanTuples)}`),
    );
    return rowsOf<VectorChunkRow>(await tx.execute(vectorChunksSql(query, false)));
  });
  // The scan ceiling stopped before enough of the caller's rows were found.
  if (rows.length < VECTOR_CHUNKS && rows.length < owned) return exact();
  return rows;
}
/** Cosine similarity below which a chunk is not a match. */
export const MIN_SIMILARITY = 0.2;
/** Reciprocal rank fusion constant. */
export const RRF_K = 60;

export interface SemanticHit {
  threadId: Id<'thr'>;
  messageId: Id<'msg'>;
  similarity: number;
}

export interface SemanticQuery {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  deployment?: Deployment;
  runId?: Id<'run'> | null;
  signal?: AbortSignal;
}

function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

/**
 * Threads matching `text` by meaning, best first, from `mailboxIds` only (the caller's readable
 * mailboxes); null when semantic search cannot answer (see the header).
 */
export async function semanticThreads(
  deps: AiDeps,
  db: Database,
  query: SemanticQuery,
  text: string,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<SemanticHit[] | null> {
  if (mailboxIds.length === 0 || !text.trim()) return null;
  const owner = { organizationId: query.organizationId, userId: query.userId };
  const model = await activeModel(db, owner);
  if (!model || !model.providerId) return null;
  let vector: number[];
  try {
    const embedded = await embedTexts(
      deps,
      {
        ...owner,
        ...(query.deployment ? { deployment: query.deployment } : {}),
        runId: query.runId ?? null,
        kind: 'live',
        ...(query.signal ? { signal: query.signal } : {}),
      },
      { providerId: model.providerId, model: model.model },
      [text],
    );
    vector = embedded.vectors[0]!;
  } catch (error) {
    if (error instanceof AiRuntimeError) return null;
    throw error;
  }
  const rows = await vectorChunks(db, {
    organizationId: owner.organizationId,
    userId: owner.userId,
    modelId: model.id,
    mailboxIds,
    vector,
  });
  const best = new Map<Id<'thr'>, SemanticHit>();
  for (const row of rows) {
    const similarity = 1 - Number(row.distance);
    if (similarity < MIN_SIMILARITY) continue;
    if (!best.has(row.thread_id)) {
      best.set(row.thread_id, {
        threadId: row.thread_id,
        messageId: row.message_id,
        similarity,
      });
    }
  }
  return [...best.values()];
}

/**
 * Reciprocal rank fusion of ranked id lists: each id scores the sum of 1 / (k + rank) over the
 * lists it is in (rank from 1). Ties keep the order of first appearance (keyword list first).
 */
export function reciprocalRankFusion<T>(lists: readonly (readonly T[])[], k = RRF_K): T[] {
  const scores = new Map<T, { score: number; order: number }>();
  let order = 0;
  for (const list of lists) {
    list.forEach((id, index) => {
      const entry = scores.get(id) ?? { score: 0, order: order++ };
      entry.score += 1 / (k + index + 1);
      scores.set(id, entry);
    });
  }
  return [...scores.entries()]
    .sort((a, b) => b[1].score - a[1].score || a[1].order - b[1].order)
    .map(([id]) => id);
}
