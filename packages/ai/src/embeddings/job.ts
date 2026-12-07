// SPDX-License-Identifier: AGPL-3.0-only

// The embedding job for semantic search: one keyed job per user, `ai.embed` with payload
// `{ userId }` on the background lane, in one of two modes read from the user's
// `embedding_models.state` at every batch:
//
// - `live` (`ready`): mail new to the app, whose message row changed after the live bound
//   (`indexed_through` minus a few minutes: configure and a confirmed index set it to their
//   time), within the model's window: new mail, old-dated mail delivered late, a newly linked
//   mailbox's window, mail restored from spam or trash. Counted as
//   `live` embedding usage against `embeddingDailyTokens`; reaching it waits for local midnight.
//   Ensured by the pipeline drain after it handled events and by `ai.embed_heal`.
// - `bulk` (`indexing`, after a confirmed `ai.embedding.index`): the whole window, newest first
//   (new mail comes first on its own), bounded by `embeddingMaxChunks`; `index` usage, exempt
//   from the daily ceiling. When nothing is left the model goes to `ready` and, on
//   Postgres, the HNSW index is created (hnsw.ts; the embedded runtime keeps the exact scan).
//   `ai.embedding.pause` stops it at the next batch.
//
// One job for both modes, so a message is never embedded twice: ensures move the user's queued
// job earlier or queue one successor beside a running one, and a job that finds another live
// claim of the user's job running leaves at once and checks back shortly. Should two overlap
// anyway (a lost lease), the anti-join and `on conflict do nothing` keep one row per chunk.
//
// The pipeline drain's pattern: a short read selects up to 50 messages; the model call runs outside
// any transaction; a second short transaction inserts the chunks (store.ts). A crash between the
// call and the insert repeats at most that batch. Each execution is one `ai_runs` row (task
// `embed`, initiator `indexing`), created only when there is work.
import { AI_LIMITS, EMBEDDING_DIMENSIONS } from '@cophrase/contracts';
import {
  embeddedRuntime,
  enqueueJob,
  jobs,
  type Database,
  type Transaction,
  organizationScope,
} from '@cophrase/db';
import { idSchema, type Id } from '@cophrase/ids';
import { lockKeyedJob } from '@cophrase/mail';
import type { JobDefinition } from '@cophrase/server';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { createRun, RunInactiveError, setRunState, updateRun, type RunRow } from '../runs/index.ts';
import { embedTexts } from '../runtime/embed.ts';
import { AiRuntimeError } from '../runtime/errors.ts';
import type { ResumeHook } from '../runtime/paused.ts';
import { localDay, loadAiSettings } from '../runtime/settings.ts';
import { aiRuns, embeddingModels } from '../schema.ts';
import { messageChunks, type MessageChunk } from './chunk.ts';
import { ensureHnswIndex, hnswIndexState, type HnswOutcome } from './hnsw.ts';
import { appendModelChange, ownModel, type EmbeddingModelRow, type Owner } from './model.ts';
import {
  chunkCount,
  deleteModelEmbeddings,
  hasCandidates,
  insertChunks,
  pruneOutsideWindow,
  REFUSED_CHUNK,
  refusedVector,
  selectCandidates,
  windowOf,
  type ActiveModel,
  type Candidate,
  type ChunkVector,
} from './store.ts';

export const AI_EMBED_JOB = 'ai.embed';
export const AI_EMBED_HEAL_JOB = 'ai.embed_heal';
/** Messages per batch (one model call, up to 4 chunks each). */
export const EMBED_BATCH = 50;
/** Batches per job execution; the rest go to a successor. */
export const EMBED_BATCHES_PER_RUN = 10;
export const EMBED_HEAL_EVERY_MS = 300_000;
/** Rows changed up to this long before the live bound are still live (commit lag). */
export const LIVE_GRACE_MS = 10 * 60_000;
const BUSY_RETRY_MS = 5_000;
const UNAVAILABLE_RETRY_MS = 15 * 60_000;
const AUTH_RETRY_MS = 60 * 60_000;
const PAUSED_RETRY_MS = 6 * 60 * 60_000;
const EmbedJobPayload = z.object({ userId: idSchema('usr') });
type EmbedJobPayload = z.infer<typeof EmbedJobPayload>;

export type EmbedMode = 'live' | 'bulk';

export function modeOf(row: Pick<EmbeddingModelRow, 'state' | 'providerId'>): EmbedMode | null {
  if (!row.providerId) return null;
  if (row.state === 'indexing') return 'bulk';
  if (row.state === 'ready') return 'live';
  return null;
}

/** Messages whose row changed after this are live. */
export function liveSince(row: Pick<EmbeddingModelRow, 'indexedThrough' | 'createdAt'>): Date {
  return new Date((row.indexedThrough ?? row.createdAt).getTime() - LIVE_GRACE_MS);
}

/**
 * The user's model when semantic search is on: opted in (`semanticSearch.acknowledgedAt`), a
 * provider, and not `off`. Otherwise null.
 */
export async function activeModel(db: Database, owner: Owner): Promise<EmbeddingModelRow | null> {
  const row = await ownModel(db, owner);
  if (!row || row.state === 'off' || !row.providerId) return null;
  const settings = await loadAiSettings(db, owner);
  if (!settings.ai.semanticSearch.acknowledgedAt) return null;
  return row;
}

// ---------------------------------------------------------------------------------------------
// The keyed job

function keyWhere(owner: Owner) {
  return and(
    eq(jobs.kind, AI_EMBED_JOB),
    eq(jobs.organizationId, owner.organizationId),
    sql`${jobs.payload} ->> 'userId' = ${owner.userId}`,
  );
}

/**
 * Makes sure the user's job is queued, due no later than `runAt`: moves a queued one earlier, or
 * queues one (also beside a running one, which may finish before it sees new mail). Takes the
 * organization's change-log lock, then the key's (`lockKeyedJob`).
 */
export async function ensureEmbedJobTx(
  tx: Transaction,
  owner: Owner,
  options: { runAt?: Date; exceptJobId?: Id<'job'> } = {},
): Promise<void> {
  const runAt = options.runAt ?? new Date();
  await lockKeyedJob(tx, owner.organizationId, AI_EMBED_JOB, owner.userId);
  const [queued] = await tx
    .select({ id: jobs.id, runAt: jobs.runAt })
    .from(jobs)
    .where(
      and(
        keyWhere(owner),
        eq(jobs.status, 'queued'),
        options.exceptJobId ? ne(jobs.id, options.exceptJobId) : undefined,
      ),
    )
    .limit(1);
  if (queued) {
    if (queued.runAt.getTime() > runAt.getTime()) {
      await tx
        .update(jobs)
        .set({ runAt, updatedAt: sql`now()` })
        .where(eq(jobs.id, queued.id));
    }
    return;
  }
  const payload: EmbedJobPayload = { userId: owner.userId };
  await enqueueJob(tx, {
    kind: AI_EMBED_JOB,
    organizationId: owner.organizationId,
    payload,
    runAt,
    maxAttempts: 20,
  });
}

/** Removes the user's queued job (pause, disable); a running one stops at its next batch. */
export async function cancelQueuedEmbedJobs(tx: Transaction, owner: Owner): Promise<void> {
  await lockKeyedJob(tx, owner.organizationId, AI_EMBED_JOB, owner.userId);
  await tx.delete(jobs).where(and(keyWhere(owner), eq(jobs.status, 'queued')));
}

async function otherRunning(db: Database, owner: Owner, selfId: Id<'job'>): Promise<boolean> {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        keyWhere(owner),
        eq(jobs.status, 'running'),
        ne(jobs.id, selfId),
        sql`${jobs.leaseExpiresAt} > now()`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * After the pipeline drain handled new mail: ensures the user's job when semantic search is on.
 * Cheap when it is off (one row read). Call outside any transaction.
 */
export async function ensureEmbeddingAfterIngest(
  deps: AiDeps,
  db: Database,
  owner: Owner,
): Promise<void> {
  const row = await activeModel(db, owner);
  if (!row || !modeOf(row)) return;
  await db.transaction((tx) => ensureEmbedJobTx(tx, owner, { runAt: new Date(deps.now()) }));
}

/** On AI resume: the user's waiting job runs now. */
export function embedResumeHook(deps: AiDeps): ResumeHook {
  return async (tx, ctx) => {
    await tx
      .update(jobs)
      .set({ runAt: new Date(deps.now()), updatedAt: sql`now()` })
      .where(organizationScope(ctx).where(jobs, and(keyWhere(ctx), eq(jobs.status, 'queued'))));
    return { skipped: 0 };
  };
}

// ---------------------------------------------------------------------------------------------
// One execution

export type EmbedNext = { kind: 'done' } | { kind: 'more' } | { kind: 'later'; at: Date };

export interface EmbedRunResult {
  mode: EmbedMode | null;
  messages: number;
  chunks: number;
  /** The bulk index finished in this execution. */
  completed: boolean;
  /** What completing the bulk index did about the HNSW index (null when it did not complete). */
  hnsw: HnswOutcome | 'failed' | null;
  errorCode: string | null;
  next: EmbedNext;
  /** Messages the provider refused (marked, never selected again for the model). */
  refused: Id<'msg'>[];
  runId: Id<'run'> | null;
}

export interface EmbedRunInput {
  owner: Owner;
  db?: Database;
  /** The job's id: the execution's run key (`embed:<jobId>`). */
  jobId: string;
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  /** Test hook: before each model call, with the batch's message ids. */
  beforeEmbed?: (messageIds: Id<'msg'>[]) => void | Promise<void>;
}

/** Where a failed call leaves the job. */
async function afterError(
  deps: AiDeps,
  db: Database,
  owner: Owner,
  error: AiRuntimeError,
): Promise<EmbedNext> {
  const now = deps.now();
  switch (error.code) {
    case 'daily_ceiling': {
      const settings = await loadAiSettings(db, owner);
      return { kind: 'later', at: new Date(localDay(now, settings.timeZone).end) };
    }
    case 'paused':
      return { kind: 'later', at: new Date(now + PAUSED_RETRY_MS) };
    case 'provider_auth':
      return { kind: 'later', at: new Date(now + AUTH_RETRY_MS) };
    case 'not_configured':
    case 'invalid_output':
    case 'consent_required':
      return { kind: 'done' };
    default:
      return { kind: 'later', at: new Date(now + UNAVAILABLE_RETRY_MS) };
  }
}

/** Moves the model to `state` from one of `from`, as the system; returns the new row. */
async function setModelState(
  db: Database,
  row: EmbeddingModelRow,
  from: readonly EmbeddingModelRow['state'][],
  state: EmbeddingModelRow['state'],
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void,
): Promise<EmbeddingModelRow | null> {
  const result = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(embeddingModels)
      .set({ state, revision: sql`${embeddingModels.revision} + 1`, updatedAt: new Date() })
      .where(
        organizationScope(row.organizationId).where(
          embeddingModels,
          eq(embeddingModels.id, row.id),
          inArray(embeddingModels.state, [...from]),
        ),
      )
      .returning();
    if (!updated) return null;
    return { row: updated, seq: await appendModelChange(tx, updated) };
  });
  if (result) notifyChanges?.(row.organizationId, result.seq);
  return result?.row ?? null;
}

/** Keeps whole messages while their chunks fit in `left` (the first is cut to fit). */
function fitChunks(
  batch: { candidate: Candidate; chunks: MessageChunk[] }[],
  left: number,
): { candidate: Candidate; chunks: MessageChunk[] }[] {
  const out: { candidate: Candidate; chunks: MessageChunk[] }[] = [];
  let used = 0;
  for (const entry of batch) {
    if (used + entry.chunks.length > left) {
      if (out.length === 0) out.push({ ...entry, chunks: entry.chunks.slice(0, left) });
      break;
    }
    out.push(entry);
    used += entry.chunks.length;
  }
  return out;
}

/** One execution of the user's job (see the header). Call outside any transaction. */
export async function runEmbedding(deps: AiDeps, input: EmbedRunInput): Promise<EmbedRunResult> {
  const db = input.db ?? deps.database();
  const { owner } = input;
  const now = () => new Date(deps.now());
  const refused: Id<'msg'>[] = [];
  const result: EmbedRunResult = {
    mode: null,
    messages: 0,
    chunks: 0,
    completed: false,
    hnsw: null,
    errorCode: null,
    next: { kind: 'done' },
    refused,
    runId: null,
  };
  let run: RunRow | null = null;

  const finish = async (next: EmbedNext, errorCode: string | null = null) => {
    result.next = next;
    result.errorCode = errorCode;
    if (run) {
      const scope = { organizationId: owner.organizationId, userId: owner.userId };
      await updateRun(
        db,
        scope,
        run.id,
        {
          steps: [
            {
              kind: 'embed',
              mode: result.mode,
              messages: result.messages,
              chunks: result.chunks,
              completed: result.completed,
              ...(result.hnsw ? { hnsw: result.hnsw } : {}),
              ...(errorCode ? { errorCode } : {}),
              at: now().toISOString(),
            },
          ],
        },
        now(),
      );
      await setRunState(db, scope, run.id, errorCode ? 'failed' : 'succeeded', now(), {
        errorCode,
      });
    }
    return result;
  };

  const startRun = async (model: ActiveModel): Promise<RunRow> => {
    const { run: created } = await createRun(
      db,
      owner,
      { initiator: 'indexing', idempotencyKey: `embed:${input.jobId}` },
      now(),
    );
    await db
      .update(aiRuns)
      .set({ task: 'embed', providerId: model.providerId, model: model.model })
      .where(organizationScope(owner.organizationId).where(aiRuns, eq(aiRuns.id, created.id)));
    result.runId = created.id;
    return created;
  };

  for (let batch = 0; batch < EMBED_BATCHES_PER_RUN; batch += 1) {
    input.signal?.throwIfAborted();
    const row = await activeModel(db, owner);
    const mode = row ? modeOf(row) : null;
    result.mode = mode ?? result.mode;
    if (!row || !mode) return finish({ kind: 'done' });
    const model: ActiveModel = { id: row.id, providerId: row.providerId!, model: row.model };

    let left = Number.POSITIVE_INFINITY;
    if (mode === 'bulk') {
      left = AI_LIMITS.embeddingMaxChunks - (await chunkCount(db, owner, row.id));
    }
    const candidates =
      left <= 0
        ? []
        : await selectCandidates(
            db,
            owner,
            row.id,
            {
              ...windowOf(row, deps.now()),
              liveSince: mode === 'live' ? liveSince(row) : null,
            },
            EMBED_BATCH,
          );
    if (candidates.length === 0) {
      if (mode === 'bulk') {
        const done = await setModelState(db, row, ['indexing'], 'ready', input.notifyChanges);
        if (done) {
          result.completed = true;
          result.hnsw = await ensureHnswIndex(db).catch(() => 'failed' as const);
        }
      }
      return finish({ kind: 'done' });
    }

    let entries = candidates.map((candidate) => ({ candidate, chunks: messageChunks(candidate) }));
    if (mode === 'bulk') entries = fitChunks(entries, left);
    try {
      run ??= await startRun(model);
    } catch (error) {
      // The user cancelled this execution's run: stop (the heal job starts a new chain).
      if (error instanceof RunInactiveError) return result;
      throw error;
    }
    await input.beforeEmbed?.(entries.map((entry) => entry.candidate.id));
    const ctx = {
      organizationId: owner.organizationId,
      userId: owner.userId,
      ...(deps.options.deployment ? { deployment: deps.options.deployment } : {}),
      runId: run.id,
      kind: mode === 'bulk' ? ('index' as const) : ('live' as const),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
    };

    const vectors: ChunkVector[] = [];
    const embedGroup = async (group: typeof entries) => {
      const texts = group.flatMap((entry) => entry.chunks.map((chunk) => chunk.text));
      const embedded = await embedTexts(deps, ctx, model, texts);
      let index = 0;
      for (const entry of group) {
        for (const chunk of entry.chunks) {
          vectors.push({
            messageId: entry.candidate.id,
            chunk: chunk.chunk,
            contentHash: chunk.contentHash,
            vector: embedded.vectors[index++]!,
          });
        }
      }
    };
    try {
      try {
        await embedGroup(entries);
      } catch (error) {
        if (!(error instanceof AiRuntimeError) || error.code !== 'bad_request') throw error;
        // One message the provider refuses must not block the rest: one call each, and the
        // refused ones are left out of this job chain.
        for (const entry of entries) {
          try {
            await embedGroup([entry]);
          } catch (inner) {
            if (!(inner instanceof AiRuntimeError) || inner.code !== 'bad_request') throw inner;
            refused.push(entry.candidate.id);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof AiRuntimeError)) throw error;
      if (
        error.code === 'not_configured' ||
        error.code === 'invalid_output' ||
        error.code === 'consent_required'
      ) {
        // The model cannot embed (no adapter, no longer 768 dimensions, or the person withdrew
        // their consent to send content to the provider): paused until the user configures it
        // again, so neither this job nor the heal job keeps calling it.
        await setModelState(db, row, ['ready', 'indexing'], 'paused', input.notifyChanges);
      }
      return finish(await afterError(deps, db, owner, error), error.code);
    }

    // Refused messages get a marker, so neither this job nor the heal job asks again.
    const batchRefused = new Set(refused.filter((id) => !vectors.some((v) => v.messageId === id)));
    const markers: ChunkVector[] = [...batchRefused].map((messageId) => ({
      messageId,
      chunk: REFUSED_CHUNK,
      contentHash: 'refused',
      vector: refusedVector(EMBEDDING_DIMENSIONS),
    }));
    const inserted = await insertChunks(db, owner, model, [...vectors, ...markers]);
    // Disabled or changed meanwhile: nothing was kept; the new model has its own job.
    if (inserted === null) return finish({ kind: 'done' });
    result.messages += [...inserted].filter((id) => !batchRefused.has(id)).length;
    result.chunks += vectors.filter((v) => inserted.has(v.messageId)).length;
  }
  return finish({ kind: 'more' });
}

export function embedJob(deps: AiDeps): JobDefinition {
  return {
    maxAttempts: 20,
    async handle(ctx) {
      const parsed = EmbedJobPayload.safeParse(ctx.job.payload);
      const organizationId = ctx.job.organizationId;
      if (!parsed.success || !organizationId) return;
      const owner = { organizationId, userId: parsed.data.userId };
      if (await otherRunning(ctx.db, owner, ctx.job.id)) {
        await ctx.db.transaction((tx) =>
          ensureEmbedJobTx(tx, owner, {
            runAt: new Date(Date.now() + BUSY_RETRY_MS),
            exceptJobId: ctx.job.id,
          }),
        );
        return;
      }
      const result = await runEmbedding(deps, {
        owner,
        db: ctx.db,
        jobId: ctx.job.id,
        signal: ctx.signal,
        notifyChanges: ctx.notifyChanges,
      });
      if (result.next.kind === 'done') return;
      const runAt = result.next.kind === 'later' ? result.next.at : new Date(deps.now());
      await ctx.db.transaction((tx) =>
        ensureEmbedJobTx(tx, owner, { runAt, exceptJobId: ctx.job.id }),
      );
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Self-healing

export interface EmbedHealResult {
  /** Users whose job was queued again. */
  jobs: number;
  /** Rows deleted for mail outside the model's window. */
  pruned: number;
  /** Models left without a provider: paused, embeddings deleted. */
  orphaned: number;
  /** What happened to the HNSW index (Postgres only). */
  hnsw: HnswOutcome | 'failed' | null;
}

/**
 * Every 5 minutes, for users with semantic search on:
 * - a bulk index whose job was lost, or live mail waiting without a job, gets the job back;
 * - rows of mail outside the window are deleted (the window shrank, mail aged out);
 * - a model whose provider was deleted is paused and its embeddings deleted;
 * - on Postgres, a missing or invalid HNSW index is (re)built once any model is `ready`
 *   (a failed build is retried here; a concurrent build elsewhere is left alone).
 */
export async function healEmbeddings(deps: AiDeps, db: Database): Promise<EmbedHealResult> {
  const result: EmbedHealResult = { jobs: 0, pruned: 0, orphaned: 0, hnsw: null };
  const rows = await db
    .select()
    .from(embeddingModels)
    .where(inArray(embeddingModels.state, ['ready', 'indexing', 'paused']));
  for (const row of rows) {
    const owner = { organizationId: row.organizationId, userId: row.userId };
    if (!row.providerId) {
      const orphaned = await db.transaction(async (tx) => {
        await deleteModelEmbeddings(tx, owner, row.id);
        const [paused] = await tx
          .update(embeddingModels)
          .set({
            state: 'paused',
            revision: sql`${embeddingModels.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(and(eq(embeddingModels.id, row.id), ne(embeddingModels.state, 'paused')))
          .returning();
        if (paused) await appendModelChange(tx, paused);
        return paused !== undefined;
      });
      if (orphaned) result.orphaned += 1;
      continue;
    }
    result.pruned += await pruneOutsideWindow(db, owner, row.id, windowOf(row, deps.now()).since);
    const active = await activeModel(db, owner);
    const mode = active ? modeOf(active) : null;
    if (!active || !mode) continue;
    const [live] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(keyWhere(owner), inArray(jobs.status, ['queued', 'running'])))
      .limit(1);
    if (live) continue;
    const due =
      mode === 'bulk' ||
      (await hasCandidates(db, owner, active.id, {
        ...windowOf(active, deps.now()),
        liveSince: liveSince(active),
      }));
    if (!due) continue;
    await db.transaction((tx) => ensureEmbedJobTx(tx, owner, { runAt: new Date(deps.now()) }));
    result.jobs += 1;
  }
  if (
    !embeddedRuntime(db) &&
    rows.some((row) => row.state === 'ready' && row.providerId) &&
    (await hnswIndexState(db)) !== 'valid'
  ) {
    result.hnsw = await ensureHnswIndex(db).catch(() => 'failed' as const);
  }
  return result;
}

export function embedHealJob(deps: AiDeps): JobDefinition {
  return {
    schedule: { everyMs: EMBED_HEAL_EVERY_MS },
    async handle(ctx) {
      await healEmbeddings(deps, ctx.db);
    },
  };
}
