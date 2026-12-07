// SPDX-License-Identifier: AGPL-3.0-only

// What the embedding job reads and writes, each in one short statement or transaction:
//
// - Candidates: the user's messages in the model's window with no embedding for the model
//   (anti-join on the primary key), newest first, only in mailboxes the user owns and can read
//   (not being removed), never drafts, spam or trash. Live mode adds a lower bound on the
//   message row's last change (`updated_at`, set on ingest and on later changes such as a
//   restore from trash), so mail new to the app (also old-dated mail delivered late, or a newly
//   linked mailbox's window) is embedded without the user confirming a bulk index, within the
//   live daily ceiling; bulk mode takes the whole window.
// - Refusals: a message the provider refuses (`bad_request` on its own) gets one marker row
//   (`chunk = REFUSED_CHUNK`, a fixed unit vector), so the anti-join never selects it again for
//   that model; markers are excluded from chunk counts, retrieval and the HNSW index, and go
//   with their message, mailbox or model like any row.
// - Insert: one transaction that first takes a share lock on the model row (still active, same
//   provider and model) and then inserts the chunks joined on `mail.messages` (not deleted) and
//   the owner's mailbox, with `on conflict do nothing`. A model disabled or changed meanwhile
//   inserts nothing (it waits for the share lock, then sees the new state); a message deleted
//   before the insert inserts nothing; one deleted while the insert checks its foreign key fails
//   the statement (`23503`), which is retried once the delete committed.
import { AI_LIMITS } from '@cophrase/contracts';
import type { Database, Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { sql, type SQL } from 'drizzle-orm';
import { CHUNK_CHARS, MAX_CHUNKS_PER_MESSAGE, type ChunkSource } from './chunk.ts';
import type { Owner } from './model.ts';

const DAY_MS = 86_400_000;

export function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] }).rows ?? [];
}

export interface ActiveModel {
  id: Id<'emd'>;
  providerId: Id<'aip'>;
  model: string;
}

export interface CandidateWindow {
  /** Oldest message date in the window. */
  since: Date;
  /** Live mode: only messages whose row changed (ingest included) after this. */
  liveSince?: Date | null;
}

/** The chunk number of a refusal marker (see the header). */
export const REFUSED_CHUNK = 1_000_000;
/** The marker's vector (never compared: markers are filtered out first). */
export function refusedVector(dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  vector[0] = 1;
  return vector;
}
/** SQL: a row that is a real chunk (not a refusal marker). A literal, so partial indexes match. */
export const REAL_CHUNK = sql.raw(`chunk < ${REFUSED_CHUNK}`);

export function windowOf(model: { windowDays: number }, now: number): { since: Date } {
  return { since: new Date(now - model.windowDays * DAY_MS) };
}

function candidateWhere(owner: Owner, modelId: Id<'emd'>, window: CandidateWindow): SQL {
  return sql`m.organization_id = ${owner.organizationId}
      and b.owner_type = 'user' and b.owner_user_id = ${owner.userId} and b.status <> 'removing'
      and m.deleted_at is null and not m.draft and m.thread_id is not null
      and m.internal_date >= ${window.since.toISOString()}::timestamptz
      ${window.liveSince ? sql`and m.updated_at > ${window.liveSince.toISOString()}::timestamptz` : sql``}
      and not exists (select 1 from mail.message_labels hl join mail.labels hll on hll.id = hl.label_id
        where hl.message_id = m.id and hll.system_id in ('spam', 'trash', 'draft'))
      and not exists (select 1 from ai.embeddings e
        where e.organization_id = m.organization_id and e.model_id = ${modelId} and e.message_id = m.id)`;
}

export interface Candidate extends ChunkSource {
  id: Id<'msg'>;
  mailboxId: Id<'mbx'>;
}

/** Up to `limit` candidates, newest first, with what chunking needs. */
export async function selectCandidates(
  db: Executor,
  owner: Owner,
  modelId: Id<'emd'>,
  window: CandidateWindow,
  limit: number,
): Promise<Candidate[]> {
  const rows = rowsOf<{
    id: Id<'msg'>;
    mailbox_id: Id<'mbx'>;
    subject: string;
    snippet: string;
    sender: { name?: string | null; email: string } | string | null;
    text: string | null;
    html: string | null;
  }>(
    await db.execute(sql`
      select m.id, m.mailbox_id, m.subject, m.snippet, m.addresses -> 'from' as sender,
        mb.text, mb.html
      from mail.messages m
      join mail.mailboxes b on b.id = m.mailbox_id
      left join mail.message_bodies mb on mb.message_id = m.id
      where ${candidateWhere(owner, modelId, window)}
      order by m.internal_date desc, m.id desc
      limit ${limit}`),
  );
  return rows.map((row) => ({
    id: row.id,
    mailboxId: row.mailbox_id,
    subject: row.subject,
    snippet: row.snippet,
    from:
      typeof row.sender === 'string' ? (JSON.parse(row.sender) as Candidate['from']) : row.sender,
    body: row.text === null && row.html === null ? null : { text: row.text, html: row.html },
  }));
}

/** Whether any candidate exists (cheap: the heal job and the drain's ensure ask it). */
export async function hasCandidates(
  db: Executor,
  owner: Owner,
  modelId: Id<'emd'>,
  window: CandidateWindow,
): Promise<boolean> {
  const rows = rowsOf<{ one: number }>(
    await db.execute(sql`
      select 1 as one from mail.messages m join mail.mailboxes b on b.id = m.mailbox_id
      where ${candidateWhere(owner, modelId, window)} limit 1`),
  );
  return rows.length > 0;
}

/** Chunks the user's model holds. */
export async function chunkCount(db: Executor, owner: Owner, modelId: Id<'emd'>): Promise<number> {
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`select count(*) as n from ai.embeddings e
      where e.organization_id = ${owner.organizationId} and e.model_id = ${modelId}
        and e.${REAL_CHUNK}`),
  );
  return Number(row?.n ?? 0);
}

export interface IndexEstimate {
  messages: number;
  chunks: number;
  estimatedTokens: number;
}

/**
 * The bulk index estimate: candidates in the window (no live bound), their chunks and tokens
 * from the stored text lengths (HTML counts its markup, so it errs high), cut to the chunks left
 * under `embeddingMaxChunks`.
 */
export async function estimateIndex(
  db: Executor,
  owner: Owner,
  modelId: Id<'emd'>,
  window: CandidateWindow,
): Promise<IndexEstimate> {
  const length = sql`(coalesce(length(coalesce(mb.text, mb.html)), length(m.snippet)) + length(m.subject) + 40)`;
  const [row] = rowsOf<{
    messages: number | string;
    chunks: number | string;
    tokens: number | string;
  }>(
    await db.execute(sql`
      select count(*) as messages,
        coalesce(sum(least(${MAX_CHUNKS_PER_MESSAGE}, greatest(1, ceil(${length} / ${CHUNK_CHARS}::numeric)))), 0) as chunks,
        coalesce(sum(least(${MAX_CHUNKS_PER_MESSAGE * AI_LIMITS.embeddingChunkTokens}, ceil(${length} / 4.0))), 0) as tokens
      from mail.messages m
      join mail.mailboxes b on b.id = m.mailbox_id
      left join mail.message_bodies mb on mb.message_id = m.id
      where ${candidateWhere(owner, modelId, window)}`),
  );
  let messages = Number(row?.messages ?? 0);
  let chunks = Number(row?.chunks ?? 0);
  let tokens = Number(row?.tokens ?? 0);
  const left = Math.max(0, AI_LIMITS.embeddingMaxChunks - (await chunkCount(db, owner, modelId)));
  if (chunks > left) {
    const share = chunks === 0 ? 0 : left / chunks;
    messages = Math.floor(messages * share);
    tokens = Math.floor(tokens * share);
    chunks = left;
  }
  return { messages, chunks, estimatedTokens: tokens };
}

export interface ChunkVector {
  messageId: Id<'msg'>;
  chunk: number;
  contentHash: string;
  vector: readonly number[];
}

function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

function isForeignKeyViolation(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth += 1) {
    if ((current as { code?: unknown }).code === '23503') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Inserts the chunks (see the header). Returns the messages that got rows, or null when the
 * model is no longer active (disabled, changed or deleted): nothing was inserted.
 */
export async function insertChunks(
  db: Database,
  owner: Owner,
  model: ActiveModel,
  chunks: readonly ChunkVector[],
): Promise<Set<Id<'msg'>> | null> {
  if (chunks.length === 0) return new Set();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.transaction(async (tx) => {
        const active = rowsOf<{ id: string }>(
          await tx.execute(sql`select id from ai.embedding_models
            where id = ${model.id} and organization_id = ${owner.organizationId}
              and user_id = ${owner.userId} and state <> 'off'
              and provider_id = ${model.providerId} and model = ${model.model}
            for share`),
        );
        if (active.length === 0) return null;
        const values = sql.join(
          chunks.map(
            (c) =>
              sql`(${c.messageId}, ${c.chunk}::int, ${c.contentHash}, ${vectorLiteral(c.vector)})`,
          ),
          sql`, `,
        );
        const inserted = rowsOf<{ message_id: Id<'msg'> }>(
          await tx.execute(sql`
            insert into ai.embeddings
              (organization_id, model_id, message_id, chunk, mailbox_id, user_id, content_hash, embedding)
            select m.organization_id, ${model.id}, m.id, v.chunk, m.mailbox_id, ${owner.userId},
              v.hash, v.embedding::vector
            from (values ${values}) as v(message_id, chunk, hash, embedding)
            join mail.messages m on m.id = v.message_id
              and m.organization_id = ${owner.organizationId} and m.deleted_at is null
            join mail.mailboxes b on b.id = m.mailbox_id
              and b.owner_type = 'user' and b.owner_user_id = ${owner.userId}
              and b.status <> 'removing'
            on conflict do nothing
            returning message_id`),
        );
        return new Set(inserted.map((row) => row.message_id));
      });
    } catch (error) {
      if (attempt < 2 && isForeignKeyViolation(error)) continue;
      throw error;
    }
  }
}

/** Deletes every embedding of the model (disabling); the row stays. */
export async function deleteModelEmbeddings(
  tx: Executor,
  owner: Owner,
  modelId: Id<'emd'>,
): Promise<void> {
  await tx.execute(sql`delete from ai.embeddings
    where organization_id = ${owner.organizationId} and model_id = ${modelId}`);
}

/**
 * Deletes the model's rows for messages that left the window (the window shrank, or mail aged
 * out), so stored rows stay within `windowDays`. Returns the rows deleted.
 */
export async function pruneOutsideWindow(
  db: Executor,
  owner: Owner,
  modelId: Id<'emd'>,
  since: Date,
): Promise<number> {
  const deleted = rowsOf<{ message_id: string }>(
    await db.execute(sql`delete from ai.embeddings e using mail.messages m
      where e.organization_id = ${owner.organizationId} and e.model_id = ${modelId}
        and m.id = e.message_id and m.internal_date < ${since.toISOString()}::timestamptz
      returning e.message_id`),
  );
  return deleted.length;
}
