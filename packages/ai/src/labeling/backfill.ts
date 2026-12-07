// SPDX-License-Identifier: AGPL-3.0-only

// `ai.label.backfill`: label recent mail for an AI label. With `estimateOnly` it returns the
// number of messages (the user confirms it); confirmed, it queues the job `ai.backfill`, keyed by
// label and user (`ai.backfill:<labelId>:<userId>`: one queued or running per key, a new backfill
// replaces the old one), that asks at most the confirmed count and `backfillMaxMessages`, in
// batches of 20 on the background lane, one batch per job run (each queues the next).
//
// Each message gets one classify call asking every active AI label for its direction that has
// no cached answer (not only this label), so a later edit of another label costs no call for
// messages already answered; cached answers are reused. Calls are `backfill` usage: exempt from
// the daily ceilings, not from the request cap. A backfill writes no domain events and triggers no
// automation: it applies labels through `set_app_labels` only.
//
// State lives on the job row: `ai.label.backfill_cancel` removes the queued batch and marks a
// running one `cancelled`, which it checks before queuing the next. A deferred error (AI paused
// or not configured, providers unavailable) queues the same batch again `paused`, far ahead; the
// resume hook brings it forward when AI resumes. A deleted label, or one no longer an AI label,
// ends the backfill.
//
// Crash safety: every answer is cached as soon as it arrives and kept in the batch's run (key
// `backfill:<jobId>`); a re-claimed batch resumes from the run (and the cache), and its command
// id is derived from the run, so nothing applies twice.
import {
  AI_COMMANDS,
  AI_LIMITS,
  BackfillLabelPayload,
  CancelBackfillPayload,
  MAX_AI_LABELS,
  type BackfillLabelResult,
  type LabelAppliesTo,
  type LabelResult,
} from '@cophrase/contracts';
import {
  enqueueJob,
  jobs,
  type Executor,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import { idSchema, type Id } from '@cophrase/ids';
import { labels } from '@cophrase/mail/schema';
import { ServerError, defineCommand, type JobDefinition } from '@cophrase/server';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import type { AiRuntimeError } from '../runtime/errors.ts';
import type { ResumeHook } from '../runtime/paused.ts';
import { createRun, RunInactiveError, type RunRow } from '../runs/index.ts';
import { applyAppLabels, type AppLabelEntry } from './apply.ts';
import { askLabels, classifyModelKey, labelResults } from './ask.ts';
import { appliesTo, loadDefinedLabels, loadMessageFacts, rowsOf, type AiLabel } from './facts.ts';
import { classifyOnce, finishRun, runKeys, type ClassifyStep } from './runs.ts';

export const AI_BACKFILL_JOB = 'ai.backfill';
/** Messages per batch (one job run). */
export const BACKFILL_BATCH = 20;
const DAY_MS = 86_400_000;
/** A paused batch waits this long at most before it is tried again (resume brings it forward). */
const PAUSED_RETRY_MS = 7 * DAY_MS;
/** A batch deferred while every model was unavailable is tried again after this. */
const UNAVAILABLE_RETRY_MS = 15 * 60_000;

interface Owner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

/** Estimated input tokens of one classify request with `labels` questions. */
export function estimateRequestTokens(labelCount: number): number {
  return Math.min(AI_LIMITS.classifyRequestTokens, 1_550 + 370 * labelCount);
}

const BackfillJobPayload = z.object({
  labelId: idSchema('lbl'),
  userId: idSchema('usr'),
  since: z.string(),
  until: z.string(),
  limit: z.number().int().positive(),
  processed: z.number().int().nonnegative(),
  after: z.string().nullable(),
  /** Set by cancel on a running batch: it queues no successor. */
  cancelled: z.boolean().optional(),
  /** Waiting for AI to resume (the resume hook brings it forward). */
  paused: z.boolean().optional(),
});
type BackfillJobPayload = z.infer<typeof BackfillJobPayload>;

/**
 * Messages sent by the mailbox: in its Sent label, or from its address or one of its send-as
 * aliases (as `loadMessageFacts` decides).
 */
export function directionSql(target: LabelAppliesTo) {
  const sent = sql`(exists (select 1 from mail.message_labels sl join mail.labels sll on sll.id = sl.label_id
      where sl.message_id = m.id and sll.system_id = 'sent')
    or lower(m.addresses -> 'from' ->> 'email') = lower(b.address)
    or exists (select 1 from mail.send_as_aliases sa where sa.mailbox_id = m.mailbox_id
      and lower(sa.address) = lower(m.addresses -> 'from' ->> 'email')))`;
  if (target === 'both') return sql`true`;
  return target === 'sent' ? sent : sql`not ${sent}`;
}

/** The owner's live mail in the window, for the label's direction, oldest id first. */
function candidates(owner: Owner, window: { since: Date; until: Date }, target: LabelAppliesTo) {
  return sql`from mail.messages m join mail.mailboxes b on b.id = m.mailbox_id
    where m.organization_id = ${owner.organizationId}
      and b.owner_type = 'user' and b.owner_user_id = ${owner.userId} and b.status <> 'removing'
      and m.deleted_at is null and not m.draft and m.thread_id is not null
      and m.internal_date >= ${window.since.toISOString()}::timestamptz
      and m.internal_date <= ${window.until.toISOString()}::timestamptz
      and not exists (select 1 from mail.message_labels hl join mail.labels hll on hll.id = hl.label_id
        where hl.message_id = m.id and hll.system_id in ('spam', 'trash'))
      and ${directionSql(target)}`;
}

/** One of the user's AI labels (own or the organization's); refuses provider and other labels. */
export async function visibleAiLabel(
  db: Executor,
  ctx: Owner,
  labelId: Id<'lbl'>,
): Promise<AiLabel> {
  const [row] = await db
    .select()
    .from(labels)
    .where(organizationScope(ctx.organizationId).where(labels, eq(labels.id, labelId)));
  if (row?.source === 'provider') {
    throw new ServerError('forbidden', 'Provider labels are not labeled by AI', { labelId });
  }
  const visible =
    row &&
    ((row.ownerType === 'user' && row.ownerId === ctx.userId) ||
      (row.ownerType === 'organization' && row.ownerId === ctx.organizationId));
  if (!visible) throw new ServerError('not_found', 'Label not found', { labelId });
  if (row.definition?.kind !== 'ai') {
    throw new ServerError('bad_request', 'Only AI labels can be backfilled', { labelId });
  }
  return { id: row.id, name: row.name, definition: row.definition };
}

// ---------------------------------------------------------------------------------------------
// Keyed jobs (one per label and user)

/** The key's jobs (always scoped to the organization and the user). */
function keyWhere(owner: Owner, labelId: Id<'lbl'>) {
  return and(
    eq(jobs.kind, AI_BACKFILL_JOB),
    eq(jobs.organizationId, owner.organizationId),
    sql`${jobs.payload} ->> 'userId' = ${owner.userId}`,
    sql`${jobs.payload} ->> 'labelId' = ${labelId}`,
  );
}

async function lockKey(tx: Transaction, owner: Owner, labelId: Id<'lbl'>): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${AI_BACKFILL_JOB}:${labelId}:${owner.userId}`}, 0))`,
  );
}

/**
 * Cancels the user's backfill of a label: removes the queued batch and marks a running one
 * `cancelled` (it finishes its batch and queues nothing). Never touches another user's backfill.
 * Returns the number of batches cancelled.
 */
export async function cancelBackfill(
  tx: Transaction,
  owner: Owner,
  labelId: Id<'lbl'>,
): Promise<number> {
  await lockKey(tx, owner, labelId);
  const removed = await tx
    .delete(jobs)
    .where(and(keyWhere(owner, labelId), eq(jobs.status, 'queued')))
    .returning({ id: jobs.id });
  const marked = await tx
    .update(jobs)
    .set({
      payload: sql`${jobs.payload} || '{"cancelled": true}'::jsonb`,
      updatedAt: sql`now()`,
    })
    .where(and(keyWhere(owner, labelId), eq(jobs.status, 'running')))
    .returning({ id: jobs.id });
  return removed.length + marked.length;
}

/** Starts a backfill, replacing the key's current one. */
async function startBackfill(
  tx: Transaction,
  owner: Owner,
  payload: BackfillJobPayload,
  runAt: Date,
): Promise<void> {
  await cancelBackfill(tx, owner, payload.labelId);
  await enqueueJob(tx, {
    kind: AI_BACKFILL_JOB,
    organizationId: owner.organizationId,
    payload,
    runAt,
    maxAttempts: 10,
  });
}

/**
 * Queues the next (or the same, `paused`) batch after job `jobId`, unless the running job was
 * cancelled or a newer backfill of the key replaced it.
 */
async function continueBackfill(
  tx: Transaction,
  owner: Owner,
  jobId: Id<'job'>,
  payload: BackfillJobPayload,
  runAt: Date,
): Promise<boolean> {
  await lockKey(tx, owner, payload.labelId);
  const [self] = await tx.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.id, jobId));
  if ((self?.payload as { cancelled?: boolean } | undefined)?.cancelled) return false;
  const [newer] = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        keyWhere(owner, payload.labelId),
        ne(jobs.id, jobId),
        inArray(jobs.status, ['queued', 'running']),
      ),
    )
    .limit(1);
  if (newer) return false;
  await enqueueJob(tx, {
    kind: AI_BACKFILL_JOB,
    organizationId: owner.organizationId,
    payload,
    runAt,
    maxAttempts: 10,
  });
  return true;
}

/** On resume: the user's paused batches run now. */
export function backfillResumeHook(deps: AiDeps): ResumeHook {
  return async (tx, ctx) => {
    await tx
      .update(jobs)
      .set({
        payload: sql`${jobs.payload} - 'paused'`,
        runAt: new Date(deps.now()),
        updatedAt: sql`now()`,
      })
      .where(
        organizationScope(ctx.organizationId).where(
          jobs,
          eq(jobs.kind, AI_BACKFILL_JOB),
          eq(jobs.status, 'queued'),
          sql`${jobs.payload} ->> 'userId' = ${ctx.userId}`,
          sql`(${jobs.payload} ->> 'paused')::boolean is true`,
        ),
      );
    return { skipped: 0 };
  };
}

// ---------------------------------------------------------------------------------------------
// Commands

export function backfillCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.backfillLabel,
    apiScope: ['settings', 'read', 'triage'],
    payload: BackfillLabelPayload,
    async handle(ctx, payload, tx): Promise<BackfillLabelResult> {
      const label = await visibleAiLabel(tx, ctx, payload.labelId);
      const until = new Date(deps.now());
      const since = new Date(until.getTime() - payload.days * DAY_MS);
      const [counted] = rowsOf<{ count: number }>(
        await tx.execute(
          sql`select count(*)::int as count ${candidates(ctx, { since, until }, label.definition.appliesTo)}`,
        ),
      );
      const messages = Math.min(Number(counted?.count ?? 0), AI_LIMITS.backfillMaxMessages);
      if (payload.estimateOnly) {
        const labelsAsked = Math.min(
          (await loadDefinedLabels(tx, ctx.organizationId, ctx.userId)).filter(
            (other) => other.definition.kind === 'ai',
          ).length,
          MAX_AI_LABELS,
        );
        return {
          status: 'estimate',
          estimate: {
            labelId: label.id,
            messages,
            labelsAsked,
            estimatedTokens: messages * estimateRequestTokens(labelsAsked),
          },
        };
      }
      // At most what the user confirmed (and the hard maximum).
      const limit = Math.min(payload.confirmedMessages!, messages, AI_LIMITS.backfillMaxMessages);
      if (limit > 0) {
        await startBackfill(
          tx,
          ctx,
          {
            labelId: label.id,
            userId: ctx.userId,
            since: since.toISOString(),
            until: until.toISOString(),
            limit,
            processed: 0,
            after: null,
          },
          until,
        );
      }
      return { status: 'started', messages: limit };
    },
  });
}

/** `ai.label.backfill_cancel`: cancels the caller's own backfill of a label. */
export const cancelBackfillCommand = defineCommand({
  type: AI_COMMANDS.cancelBackfill,
  apiScope: 'settings',
  payload: CancelBackfillPayload,
  async handle(ctx, payload, tx): Promise<{ cancelled: number }> {
    return { cancelled: await cancelBackfill(tx, ctx, payload.labelId) };
  },
});

// ---------------------------------------------------------------------------------------------
// The job

export function backfillJob(deps: AiDeps): JobDefinition {
  return {
    maxAttempts: 10,
    async handle(job) {
      const parsed = BackfillJobPayload.safeParse(job.job.payload);
      const organizationId = job.job.organizationId;
      if (!parsed.success || !organizationId) return;
      const payload = parsed.data;
      if (payload.cancelled) return;
      const db = job.db;
      const owner = { organizationId, userId: payload.userId };
      let target: AiLabel;
      try {
        target = await visibleAiLabel(db, owner, payload.labelId);
      } catch {
        return; // Deleted, or no longer an AI label: the backfill ends.
      }
      const remaining = payload.limit - payload.processed;
      if (remaining <= 0) return;
      const batchSize = Math.min(BACKFILL_BATCH, remaining);
      const window = { since: new Date(payload.since), until: new Date(payload.until) };
      const ids = rowsOf<{ id: Id<'msg'> }>(
        await db.execute(
          sql`select m.id ${candidates(owner, window, target.definition.appliesTo)}
            ${payload.after ? sql`and m.id > ${payload.after}` : sql``}
            order by m.id limit ${batchSize}`,
        ),
      ).map((row) => row.id);
      if (ids.length === 0) return;

      const now = () => new Date(deps.now());
      let run: RunRow;
      try {
        ({ run } = await createRun(
          db,
          owner,
          { initiator: 'labeling', tier: 'classify', idempotencyKey: runKeys.backfill(job.job.id) },
          now(),
        ));
      } catch (error) {
        if (error instanceof RunInactiveError) return; // The user cancelled the run.
        throw error;
      }
      const { cancelled: _cancelled, paused: _paused, ...base } = payload;
      const next: BackfillJobPayload = {
        ...base,
        processed: payload.processed + ids.length,
        after: ids.at(-1)!,
      };
      const more = ids.length === batchSize && next.processed < payload.limit;

      if (run.state !== 'running') {
        // The batch already finished (the job crashed before completing): queue the next.
        if (more && run.state === 'succeeded') {
          await db.transaction((tx) => continueBackfill(tx, owner, job.job.id, next, now()));
        }
        return;
      }

      const defined = (await loadDefinedLabels(db, organizationId, payload.userId))
        .filter((label): label is AiLabel => label.definition.kind === 'ai')
        .slice(0, MAX_AI_LABELS);
      const cacheModel = await classifyModelKey(deps, owner);
      const results: LabelResult[] = [];
      const entries: AppLabelEntry[] = [];
      let deferred: AiRuntimeError['code'] | undefined;
      try {
        for (const messageId of ids) {
          job.signal.throwIfAborted();
          const loaded = await loadMessageFacts(db, organizationId, messageId);
          if (!loaded.ok || loaded.facts.ownerUserId !== payload.userId) continue;
          const facts = loaded.facts;
          const asked = defined.filter((label) =>
            appliesTo(label.definition.appliesTo, facts.direction),
          );
          if (asked.length === 0) continue;
          let step: ClassifyStep;
          try {
            // Committed to the run before the batch's command.
            ({ step } = await classifyOnce(
              db,
              run,
              messageId,
              () =>
                askLabels(
                  deps,
                  {
                    ...owner,
                    deployment: deps.options.deployment ?? 'remote',
                    runId: run.id,
                    kind: 'backfill',
                    signal: job.signal,
                    notifyChanges: job.notifyChanges,
                  },
                  facts,
                  asked,
                  { useCache: true, cacheModel },
                ),
              now,
            ));
          } catch (error) {
            if (error instanceof RunInactiveError) throw error;
            deferred = (error as AiRuntimeError).code;
            break;
          }
          const stepResults = labelResults(step, asked, facts.row.threadId);
          results.push(...stepResults);
          const add = stepResults
            .filter((result) => result.applied)
            .map((result) => ({
              labelId: result.labelId,
              assignedBy: 'ai' as const,
              confidence: result.p!,
            }));
          if (add.length > 0) {
            entries.push({ messageId, threadId: facts.row.threadId, add, remove: [] });
          }
        }
        const applied = await applyAppLabels(job, db, run, 'backfill', entries, {
          now,
          deployment: deps.options.deployment ?? 'remote',
          aiProvenance: true,
        });
        const skipped = new Set(applied.skipped.map((entry) => entry.id));
        const finalResults = results.map((result) =>
          applied.error || skipped.has(result.messageId) || skipped.has(result.labelId)
            ? { ...result, applied: false }
            : result,
        );
        const errorCode = deferred ?? applied.error ?? null;
        await db.transaction(async (tx) => {
          await finishRun(tx, run, {
            state: errorCode ? 'failed' : 'succeeded',
            errorCode,
            labelResults: finalResults,
            now: now(),
          });
          if (deferred) {
            // The same batch again, after resume (answers so far are cached).
            const waitMs =
              deferred === 'provider_unavailable' || deferred === 'aborted'
                ? UNAVAILABLE_RETRY_MS
                : PAUSED_RETRY_MS;
            await continueBackfill(
              tx,
              owner,
              job.job.id,
              { ...base, paused: true },
              new Date(deps.now() + waitMs),
            );
          } else if (more) {
            await continueBackfill(tx, owner, job.job.id, next, now());
          }
        });
      } catch (error) {
        // The user cancelled the batch's run: the backfill ends here.
        if (error instanceof RunInactiveError) return;
        throw error;
      }
    },
  };
}
