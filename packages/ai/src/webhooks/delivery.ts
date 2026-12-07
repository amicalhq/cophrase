// SPDX-License-Identifier: AGPL-3.0-only

// Webhook deliveries: one per automation run and step, keyed by its delivery id
// (`deliveryIdOf(runId, step)`, the `Webhook-Id`). Queuing writes a background job `ai.webhook`
// with the exact body (`payload.ts`) and records a `webhook_queued` run step in the same
// transaction, once: under the delivery's keyed-job lock, a second queue of the same delivery (a
// resumed run, a retried accept) finds the run step and adds nothing. Only the job row of the
// attempt still to come carries the body: each attempt's record removes it from its own row, so
// finished deliveries keep no payload (opted-in content included).
//
// Each attempt is its own job row (attempt n). The handler checks the endpoint (gone or disabled:
// the delivery fails), opens its secrets in memory, signs the stored body with a fresh timestamp
// and posts it through `attemptWebhook` (egress check every attempt, pinned outside the desktop app,
// no redirects, 10 s timeout, at most 64 KB of the response read and dropped). Then, in one
// transaction, it records a `webhook_delivery` run step (attempt, status code, error code; never a
// body, header or URL), queues the next attempt when it retries, and updates the endpoint:
//
// - 2xx: delivered; the endpoint's failure count resets (a `failing` endpoint is `ok` again).
// - 410: failed, and the endpoint is `disabled`.
// - 429, 5xx, timeouts, network errors and unresolvable hosts: retried with backoff
//   (`WEBHOOK_BACKOFF_MS`, or a longer `Retry-After` up to 6 h) for up to `webhookAttempts`
//   attempts within `webhookMaxAgeHours` of queuing; then failed.
// - Other 4xx, redirects and refused targets: failed at once.
//
// A failed delivery counts toward `consecutive_failures`; the third in a row marks the endpoint
// `failing` with one `webhook_failing` notification. Deliveries that fail because the user
// disabled or deleted the endpoint do not count.
//
// Delivery is at least once: a crash after the POST and before its record re-sends the same
// attempt (same `Webhook-Id`, same body) when the job's lease expires. An attempt already recorded
// is never sent again. Queued deliveries are job rows: they survive restarts but are not in the
// backup, so an embedded rebuild drops them.
//
// Event deliveries of a webhook subscription (`events.ts`) are the same job with
// `subscriptionId` and `eventType` instead of a run and step: every attempt runs exactly as
// above (endpoint checks, signing, egress, verdicts, retries, the endpoint's failure count), and
// the record goes to the subscription's `last_delivery` instead of a run step. A deleted
// subscription's queued deliveries still go out (the body was built when the event happened).
import { AI_LIMITS, WebhookEventType, type Deployment } from '@cophrase/contracts';
import {
  appendChanges,
  enqueueJob,
  jobs,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import { idSchema, type Id } from '@cophrase/ids';
import { lockKeyedJob } from '@cophrase/mail';
import { createNotificationIn, type JobContext, type JobDefinition } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { AI_WEBHOOK_JOB } from '../ids.ts';
import { AI_SYSTEM_ACTOR } from '../providers/repository.ts';
import { loadRun, updateRun } from '../runs/index.ts';
import type { RunRow } from '../runs/steps.ts';
import { webhookEndpoints } from '../schema.ts';
import { stableId } from '../skills/output.ts';
import {
  endpointUpsert,
  openEndpointSecrets,
  ownEndpoint,
  type WebhookEndpointRow,
} from './repository.ts';
import { webhookHeaders } from './signing.ts';
import { ownSubscription, recordLastDelivery } from './subscriptions.ts';
import { attemptWebhook, type WebhookAttemptResult } from './transport.ts';

export { AI_WEBHOOK_JOB };

/** Delay before attempt n + 1 after attempt n failed (n = 1 … 7): about 10.7 h in all. */
export const WEBHOOK_BACKOFF_MS: readonly number[] = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  60 * 60_000,
  3 * 3_600_000,
  6 * 3_600_000,
];
const MAX_RETRY_AFTER_MS = 6 * 3_600_000;
const HOUR_MS = 3_600_000;

/** Consecutive failed deliveries that mark an endpoint `failing`. */
export const WEBHOOK_FAILING_AFTER = 3;

const DeliveryJobPayload = z.object({
  deliveryId: z.string().min(1).max(128),
  organizationId: idSchema('org'),
  userId: idSchema('usr'),
  endpointId: idSchema('awh'),
  /** A webhook step's delivery: the run and the run step that queued it (`step:<n>`). */
  runId: idSchema('run').optional(),
  step: z.string().min(1).max(64).optional(),
  /** An event delivery: the subscription and the event type. */
  subscriptionId: idSchema('aws').optional(),
  eventType: WebhookEventType.optional(),
  /** An event delivery built with message content (the subscription's opt-in then). */
  includeContent: z.boolean().optional(),
  /** Removed from the row once its attempt is recorded (the next attempt's row carries it). */
  body: z.string().optional(),
  /** When the delivery was queued (ms), for the 24-hour limit. */
  queuedAt: z.number(),
  attempt: z.number().int().min(1),
});
export type DeliveryJobPayload = z.infer<typeof DeliveryJobPayload>;

type DeliveryTarget =
  | { kind: 'run'; runId: Id<'run'>; step: string }
  | { kind: 'subscription'; subscriptionId: Id<'aws'>; eventType: WebhookEventType };

/** What a delivery records its attempts on (null: a malformed row). */
function targetOf(job: DeliveryJobPayload): DeliveryTarget | null {
  if (job.runId && job.step) return { kind: 'run', runId: job.runId, step: job.step };
  if (job.subscriptionId && job.eventType) {
    return { kind: 'subscription', subscriptionId: job.subscriptionId, eventType: job.eventType };
  }
  return null;
}

export interface WebhookQueuedStep {
  kind: 'webhook_queued';
  key: string;
  deliveryId: string;
  endpointId: Id<'awh'>;
  includeContent: boolean;
  at: string;
  [field: string]: unknown;
}

export interface WebhookDeliveryStep {
  kind: 'webhook_delivery';
  key: string;
  deliveryId: string;
  endpointId: Id<'awh'>;
  attempt: number;
  outcome: 'delivered' | 'retrying' | 'failed';
  statusCode: number | null;
  errorCode: string | null;
  at: string;
  [field: string]: unknown;
}

const queuedKey = (step: string) => `webhook:${step}`;
const attemptKey = (step: string, attempt: number) => `webhook:${step}:${attempt}`;

function hasStep(run: Pick<RunRow, 'steps'>, kind: string, key: string): boolean {
  return (run.steps as { kind?: string; key?: string }[]).some(
    (step) => step.kind === kind && step.key === key,
  );
}

/** Whether the run already queued its delivery for `step`. */
export function deliveryQueued(run: Pick<RunRow, 'steps'>, step: string): boolean {
  return hasStep(run, 'webhook_queued', queuedKey(step));
}

export interface QueueDelivery {
  deliveryId: string;
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  endpointId: Id<'awh'>;
  runId: Id<'run'>;
  step: string;
  includeContent: boolean;
  body: string;
  now: number;
}

/**
 * Queues a delivery inside `tx` (see the header). Returns false when it was queued before.
 * The run step and the job commit together.
 */
export async function queueDeliveryTx(tx: Transaction, input: QueueDelivery): Promise<boolean> {
  await lockKeyedJob(tx, input.organizationId, AI_WEBHOOK_JOB, input.deliveryId);
  const owner = { organizationId: input.organizationId, userId: input.userId };
  // The run's `webhook_queued` step, written with the job in this transaction, is the record of
  // the delivery (no scan of the jobs table); a delivery has no run without one.
  const run = await loadRun(tx, owner, input.runId);
  if (!run || deliveryQueued(run, input.step)) return false;
  const payload: DeliveryJobPayload = {
    deliveryId: input.deliveryId,
    organizationId: input.organizationId,
    userId: input.userId,
    endpointId: input.endpointId,
    runId: input.runId,
    step: input.step,
    body: input.body,
    queuedAt: input.now,
    attempt: 1,
  };
  await enqueueJob(tx, {
    kind: AI_WEBHOOK_JOB,
    payload,
    organizationId: input.organizationId,
    runAt: new Date(input.now),
    maxAttempts: 3,
  });
  const queued: WebhookQueuedStep = {
    kind: 'webhook_queued',
    key: queuedKey(input.step),
    deliveryId: input.deliveryId,
    endpointId: input.endpointId,
    includeContent: input.includeContent,
    at: new Date(input.now).toISOString(),
  };
  await updateRun(tx, owner, input.runId, { steps: [queued] }, new Date(input.now));
  return true;
}

type Verdict =
  | { outcome: 'delivered'; statusCode: number }
  | {
      outcome: 'retry' | 'failed';
      statusCode: number | null;
      code: string;
      retryAfterMs?: number | null;
      /** 410: the endpoint is disabled. */
      gone?: boolean;
      /** Does not count toward the endpoint's failures (the user disabled or deleted it). */
      uncounted?: boolean;
    };

const RETRY_REFUSALS = new Set(['no_address']);
const RETRY_ERRORS = new Set(['timeout', 'network']);

/** How one attempt's result counts (see the header). */
export function verdictOf(result: WebhookAttemptResult): Verdict {
  if (result.kind === 'refused') {
    return {
      outcome: RETRY_REFUSALS.has(result.code) ? 'retry' : 'failed',
      statusCode: null,
      code: result.code,
    };
  }
  if (result.kind === 'error') {
    return {
      outcome: RETRY_ERRORS.has(result.code) ? 'retry' : 'failed',
      statusCode: null,
      code: result.code,
    };
  }
  const status = result.status;
  if (status >= 200 && status < 300) return { outcome: 'delivered', statusCode: status };
  if (status === 410) return { outcome: 'failed', statusCode: status, code: 'gone', gone: true };
  if (status === 429 || status >= 500) {
    return {
      outcome: 'retry',
      statusCode: status,
      code: `http_${status}`,
      retryAfterMs: result.retryAfterMs,
    };
  }
  return { outcome: 'failed', statusCode: status, code: `http_${status}` };
}

/** When attempt `attempt + 1` is due, or null when the delivery has no attempt left. */
export function nextAttemptAt(
  attempt: number,
  now: number,
  queuedAt: number,
  retryAfterMs?: number | null,
): number | null {
  if (attempt >= AI_LIMITS.webhookAttempts) return null;
  const backoff = WEBHOOK_BACKOFF_MS[attempt - 1] ?? WEBHOOK_BACKOFF_MS.at(-1)!;
  const delay = Math.max(backoff, Math.min(retryAfterMs ?? 0, MAX_RETRY_AFTER_MS));
  const at = now + delay;
  return at <= queuedAt + AI_LIMITS.webhookMaxAgeHours * HOUR_MS ? at : null;
}

/** Runs one attempt of a queued delivery (the job's work). */
export async function deliverAttempt(
  deps: AiDeps,
  ctx: Pick<JobContext, 'db' | 'signal' | 'notifyChanges'> & { jobId: Id<'job'>; payload: unknown },
): Promise<void> {
  const parsed = DeliveryJobPayload.safeParse(ctx.payload);
  // A malformed row cannot be delivered; nothing to retry.
  if (!parsed.success) return;
  const job = parsed.data;
  const target = targetOf(job);
  if (!target) return;
  const db = ctx.db;
  const owner = { organizationId: job.organizationId, userId: job.userId };
  if (target.kind === 'run') {
    const run = await loadRun(db, owner, target.runId);
    // Recorded before a crash (the next attempt, if any, was queued with the record).
    if (run && hasStep(run, 'webhook_delivery', attemptKey(target.step, job.attempt))) return;
  }
  // A row whose body was already removed (its attempt is recorded): nothing to send.
  if (job.body === undefined) return;
  const body = job.body;

  const now = deps.now();
  const deployment: Deployment = deps.options.deployment ?? 'remote';
  let verdict: Verdict;
  const endpoint = await ownEndpoint(db, owner, job.endpointId);
  // An event delivery whose subscription was deleted, or whose content the user turned off since
  // (a retry queued before the change), is not sent.
  const subscription =
    target.kind === 'subscription'
      ? await ownSubscription(db, owner, target.subscriptionId)
      : undefined;
  const withdrawn =
    target.kind === 'subscription' &&
    (!subscription || (job.includeContent === true && !subscription.includeContent));
  if (now > job.queuedAt + AI_LIMITS.webhookMaxAgeHours * HOUR_MS) {
    verdict = { outcome: 'failed', statusCode: null, code: 'expired' };
  } else if (withdrawn) {
    verdict = {
      outcome: 'failed',
      statusCode: null,
      code: 'subscription_changed',
      uncounted: true,
    };
  } else if (!endpoint) {
    verdict = { outcome: 'failed', statusCode: null, code: 'endpoint_missing', uncounted: true };
  } else if (endpoint.status === 'disabled') {
    verdict = { outcome: 'failed', statusCode: null, code: 'endpoint_disabled', uncounted: true };
  } else {
    const secrets = await openEndpointSecrets(db, deps.options.cipher, endpoint);
    if (!secrets.ok) {
      verdict = { outcome: 'failed', statusCode: null, code: secrets.code };
    } else {
      const result = await attemptWebhook(
        deps,
        deployment,
        {
          url: endpoint.url,
          headers: webhookHeaders({
            deliveryId: job.deliveryId,
            body,
            signingSecret: secrets.signingSecret,
            authHeader: secrets.authHeader,
            now: deps.now(),
          }),
          body,
        },
        ctx.signal,
      );
      // Shutting down: the runner gives the job back and the attempt runs again later.
      ctx.signal.throwIfAborted();
      verdict = verdictOf(result);
    }
  }
  await recordAttempt(deps, ctx, { ...job, body }, verdict);
}

async function recordAttempt(
  deps: AiDeps,
  ctx: Pick<JobContext, 'db' | 'notifyChanges'> & { jobId: Id<'job'> },
  job: DeliveryJobPayload & { body: string },
  verdict: Verdict,
): Promise<void> {
  const now = deps.now();
  const owner = { organizationId: job.organizationId, userId: job.userId };
  const next =
    verdict.outcome === 'retry'
      ? nextAttemptAt(job.attempt, now, job.queuedAt, verdict.retryAfterMs)
      : null;
  const outcome: WebhookDeliveryStep['outcome'] =
    verdict.outcome === 'delivered' ? 'delivered' : next !== null ? 'retrying' : 'failed';
  const errorCode = verdict.outcome === 'delivered' ? null : verdict.code;
  const target = targetOf(job)!;
  const seqs = await ctx.db.transaction(async (tx) => {
    if (target.kind === 'run') {
      const step: WebhookDeliveryStep = {
        kind: 'webhook_delivery',
        key: attemptKey(target.step, job.attempt),
        deliveryId: job.deliveryId,
        endpointId: job.endpointId,
        attempt: job.attempt,
        outcome,
        statusCode: verdict.statusCode,
        errorCode,
        at: new Date(now).toISOString(),
      };
      await updateRun(tx, owner, target.runId, { steps: [step] }, new Date(now));
    }
    // This attempt is done: its row keeps no body (the next attempt's row, if any, carries it).
    await tx
      .update(jobs)
      .set({ payload: sql`${jobs.payload} - 'body'` })
      .where(eq(jobs.id, ctx.jobId));
    if (next !== null) {
      await enqueueJob(tx, {
        kind: AI_WEBHOOK_JOB,
        payload: { ...job, attempt: job.attempt + 1 } satisfies DeliveryJobPayload,
        organizationId: job.organizationId,
        runAt: new Date(next),
        maxAttempts: 3,
      });
    }
    // Lock order on every path: the endpoint, then its subscription, then the organization's
    // change log (appended once, last), as the subscription commands take them.
    const endpoint =
      verdict.outcome !== 'delivered' && verdict.uncounted
        ? null
        : await updateEndpoint(tx, owner, job.endpointId, outcome, verdict);
    const changes: Omit<NewChange, 'actor'>[] = endpoint?.change ? [endpoint.change] : [];
    if (target.kind === 'subscription') {
      const recorded = await recordLastDelivery(tx, owner, target.subscriptionId, {
        eventType: target.eventType,
        outcome,
        statusCode: verdict.statusCode,
        errorCode,
        at: new Date(now).toISOString(),
      });
      if (recorded) changes.push(recorded);
    }
    const seqs = await appendChanges(
      tx,
      owner.organizationId,
      changes.map((change) => ({ ...change, actor: AI_SYSTEM_ACTOR })),
    );
    if (endpoint?.notice) {
      const notice = await createNotificationIn(tx, {
        id: stableId('ntf', `webhook_failing:${job.endpointId}:${endpoint.notice.revision}`),
        organizationId: owner.organizationId,
        userId: owner.userId,
        data: { kind: 'webhook_failing', endpointId: job.endpointId },
      });
      if (notice.seq) seqs.push(notice.seq);
    }
    return seqs;
  });
  const last = seqs.at(-1);
  if (last) ctx.notifyChanges(job.organizationId, last);
}

/**
 * The endpoint's status after a delivery attempt (row-locked and updated here); returns its feed
 * change and whether it just became `failing` (one notice). The caller appends the change.
 */
async function updateEndpoint(
  tx: Transaction,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  endpointId: Id<'awh'>,
  outcome: WebhookDeliveryStep['outcome'],
  verdict: Verdict,
): Promise<{ change: Omit<NewChange, 'actor'> | null; notice: { revision: number } | null }> {
  const none = { change: null, notice: null };
  const current = await ownEndpoint(tx, owner, endpointId, true);
  if (!current) return none;
  let patch: Partial<Pick<WebhookEndpointRow, 'status' | 'lastErrorCode' | 'consecutiveFailures'>>;
  let notify = false;
  if (outcome === 'delivered') {
    patch = {
      consecutiveFailures: 0,
      lastErrorCode: null,
      ...(current.status === 'failing' ? { status: 'ok' as const } : {}),
    };
  } else if (outcome === 'retrying') {
    patch = { lastErrorCode: verdict.outcome === 'delivered' ? null : verdict.code };
  } else {
    const failures = current.consecutiveFailures + 1;
    const gone = verdict.outcome !== 'delivered' && verdict.gone === true;
    const failing =
      !gone && current.status === 'ok' && failures >= WEBHOOK_FAILING_AFTER ? true : false;
    notify = failing;
    patch = {
      consecutiveFailures: failures,
      lastErrorCode: verdict.outcome === 'delivered' ? null : verdict.code,
      ...(gone ? { status: 'disabled' as const } : failing ? { status: 'failing' as const } : {}),
    };
  }
  const changed =
    (patch.status !== undefined && patch.status !== current.status) ||
    (patch.lastErrorCode !== undefined && patch.lastErrorCode !== current.lastErrorCode);
  if (!changed && patch.consecutiveFailures === current.consecutiveFailures) return none;
  const [row] = await tx
    .update(webhookEndpoints)
    .set({
      ...patch,
      // Only visible fields move the revision (the failure count is internal).
      ...(changed ? { revision: sql`${webhookEndpoints.revision} + 1` } : {}),
      updatedAt: new Date(),
    })
    .where(
      organizationScope(owner.organizationId).where(
        webhookEndpoints,
        eq(webhookEndpoints.id, current.id),
      ),
    )
    .returning();
  return {
    change: changed ? endpointUpsert(row!) : null,
    notice: notify ? { revision: row!.revision } : null,
  };
}

export function webhookJob(deps: AiDeps): JobDefinition {
  return {
    maxAttempts: 3,
    handle: (ctx) =>
      deliverAttempt(deps, {
        db: ctx.db,
        signal: ctx.signal,
        notifyChanges: ctx.notifyChanges,
        jobId: ctx.job.id,
        payload: ctx.job.payload,
      }),
  };
}

/** Queued and running delivery jobs of a run (tests and Activity). */
export async function deliveryJobs(db: Executor, runId: Id<'run'>) {
  return db
    .select()
    .from(jobs)
    .where(and(eq(jobs.kind, AI_WEBHOOK_JOB), sql`${jobs.payload} ->> 'runId' = ${runId}`));
}
