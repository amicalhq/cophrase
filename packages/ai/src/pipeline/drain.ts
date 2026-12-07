// SPDX-License-Identifier: AGPL-3.0-only

// The pipeline drain: one keyed job `ai.pipeline:<mailboxId>` on the background lane takes the
// mailbox's pending domain events in id order and, per new message, runs the labeling pass (filter
// labels, then one classify call), then the owner's automations for the event's trigger in creation
// order, then marks the event done (queuing the owner's webhook subscriptions to it in the same
// transaction, see webhooks/events.ts; they are delivered by a background job, never waited for
// here).
//
// Concurrency:
//
// - Single flight per mailbox: a drain that finds another live claim of the mailbox's drain
//   running leaves at once and queues a successor shortly after (a successor is queued beside a
//   running drain whenever new events arrive, see domain-events.ts). Two drains that overlap
//   anyway (a lease lost mid-run) stay correct: claims skip each other's locked rows, every
//   labeling and automation run is keyed by the message, and every command id is derived from
//   its run, so repeated work replays.
// - Never by an id watermark: each claim re-selects `pending` rows (`for update skip locked`) in
//   a short transaction; model calls and commands run outside it; settling (lease-checked) is
//   another short transaction. No lock is held across a model call.
// - Message state is re-read at drain time (the labeling pass and the automation plan load the
//   message as it is now), and events are deduplicated per (type, message) within a batch.
// - Crash safety: a model answer is committed to its run before any command derived from it, so
//   a re-claimed event resumes from the stored answer without a second model call, and its
//   commands replay under their derived ids.
// - Deferral: while AI is paused, or labeling or a skill step cannot run (a ceiling, providers
//   down), the event and every later one of the mailbox stay pending (order is kept) and the
//   drain stops without queuing a successor; Resume and the heal job bring it back. AI that is
//   not set up defers nothing: filter labels and model-free steps run, AI labels and skill steps
//   are skipped or fail, and the event is settled (no backlog floods in once AI is set up).
// - Incomplete content: a condition that depends on a body the server does not have reads it from
//   the provider first, and only mail that such a condition can still decide does. If that fails
//   only the body-dependent decisions wait, on the event's own retry time (events.ts), while the
//   drain goes on to later mail. Everything else about the message goes ahead now: AI labels,
//   filter labels and automations whose conditions are decided. Automations after a waiting one
//   wait too if their conditions read labels, as it may yet set one. Every attempt reuses the runs
//   keyed by the message, so what already ran is not run again. After the last try what is still
//   undecided is given up on: nothing acts on it, the runs end `failed` with `body_unavailable`
//   (shown in Activity) and the event settles.
// - Before finishing, the drain looks for pending events again and queues a successor when any
//   remain, so an event committed in the gap is never stranded.
import { mailboxes } from '@cophrase/mail/schema';
import type { Id } from '@cophrase/ids';
import { ensureMailboxJobTx } from '@cophrase/mail';
import { jobs, type Database, type Transaction, type ScopeOrganizationId } from '@cophrase/db';
import type { JobDefinition } from '@cophrase/server';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { executeAutomation } from '../automations/execute.ts';
import { ensureEmbeddingAfterIngest } from '../embeddings/job.ts';
import { mailRules } from '../automations/repository.ts';
import { AI_PIPELINE_JOB } from '../ids.ts';
import { bodyLoader } from '../labeling/body.ts';
import { BODY_UNAVAILABLE } from '../labeling/filters.ts';
import { labelMessages } from '../labeling/pass.ts';
import { effectiveAiState } from '../runtime/paused.ts';
import type { RunCommandHost } from '../runs/index.ts';
import { queueEventDeliveriesTx } from '../webhooks/events.ts';
import { buildWebhookMessage } from '../webhooks/payload.ts';
import {
  BODY_RETRY_DELAYS_MS,
  bodyWaitOf,
  claimEvents,
  isPending,
  mailboxKey,
  pendingEvents,
  recordEventFailure,
  settleEvents,
  waitForBody,
  type EventRow,
} from './events.ts';

/** Events claimed per batch. */
export const DRAIN_BATCH = 25;
/** Events handled per job run; the rest go to a successor. */
export const DRAIN_EVENTS_PER_RUN = 100;
/** Another drain of the mailbox is running: check back after this. */
const BUSY_RETRY_MS = 5_000;

type MailEventType = 'mail.received' | 'mail.sent';
const MAIL_TYPES: ReadonlySet<string> = new Set<MailEventType>(['mail.received', 'mail.sent']);

export interface DrainResult {
  done: number;
  skipped: number;
  /** Stopped because AI cannot run now; events stay pending. */
  deferred: boolean;
  /** More pending events remain (a successor is due). */
  more: boolean;
  /** Stopped because the job's lease was lost. */
  leaseLost: boolean;
  /** Events this drain left waiting for a body (each with its retry time). */
  waiting: number;
}

export interface DrainInput {
  mailboxId: Id<'mbx'>;
  host: RunCommandHost;
  db?: Database;
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  /** The job's claim, for lease-checked settling (absent when called directly). */
  lease?: { jobId: Id<'job'>; leaseToken: string | null };
  /** Test hook: runs before each event is handled. */
  beforeEvent?: (event: EventRow) => void | Promise<void>;
}

function subjectOf(event: EventRow): { messageId: Id<'msg'> | null } {
  const subject = event.subject as { messageId?: unknown };
  return {
    messageId:
      typeof subject.messageId === 'string' && subject.messageId.startsWith('msg_')
        ? (subject.messageId as Id<'msg'>)
        : null,
  };
}

/** Drains one mailbox's pending events (the job's work); see the header. */
export async function drainMailbox(deps: AiDeps, input: DrainInput): Promise<DrainResult> {
  const db = input.db ?? deps.database();
  const now = () => new Date(deps.now());
  const key = mailboxKey(input.mailboxId);
  const result: DrainResult = {
    done: 0,
    skipped: 0,
    deferred: false,
    more: false,
    leaseLost: false,
    waiting: 0,
  };
  const lease = input.lease ?? null;

  const [mailbox] = await db
    .select({
      id: mailboxes.id,
      organizationId: mailboxes.organizationId,
      ownerType: mailboxes.ownerType,
      ownerUserId: mailboxes.ownerUserId,
      status: mailboxes.status,
    })
    .from(mailboxes)
    .where(eq(mailboxes.id, input.mailboxId));
  const owner =
    mailbox && mailbox.ownerType === 'user' && mailbox.ownerUserId && mailbox.status !== 'removing'
      ? { organizationId: mailbox.organizationId, userId: mailbox.ownerUserId }
      : null;

  let handled = 0;
  while (handled < DRAIN_EVENTS_PER_RUN) {
    input.signal?.throwIfAborted();
    if (owner) {
      // Paused, for any reason (a provider source's too, even where the owner's own provider
      // would answer): nothing runs and the events wait (no claim, no churn).
      const state = await effectiveAiState(deps, owner, {
        db,
        ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
      });
      if (state?.pausedReason) {
        result.deferred = true;
        return result;
      }
    }
    const claim = await claimEvents(db, key, DRAIN_BATCH, now());
    result.skipped += claim.skipped;
    if (claim.events.length === 0) break;

    const seen = new Set<string>();
    for (const event of claim.events) {
      input.signal?.throwIfAborted();
      await input.beforeEvent?.(event);
      handled += 1;
      const { messageId } = subjectOf(event);
      const dedupe = `${event.type}:${messageId}`;
      // No owner (organization or removed mailbox), an unknown type or subject, or the same
      // message again in this batch: nothing to run.
      if (!owner || !messageId || !MAIL_TYPES.has(event.type) || seen.has(dedupe)) {
        const settled = await settleEvents(
          db,
          [event.id],
          seen.has(dedupe) ? 'done' : 'skipped',
          now(),
          lease,
        );
        if (settled === false) {
          result.leaseLost = true;
          return result;
        }
        result.skipped += settled;
        continue;
      }
      seen.add(dedupe);
      // An overlapping drain settled it after this claim: nothing left to do.
      if (!(await isPending(db, event.id))) continue;
      let outcome: EventOutcome;
      try {
        outcome = await processEvent(deps, input, owner, event, messageId);
      } catch (error) {
        if (!input.signal?.aborted) await recordEventFailure(db, event.id, now());
        throw error;
      }
      if (outcome === 'deferred') {
        result.deferred = true;
        return result;
      }
      if (outcome === 'waiting') {
        if (!(await waitForBody(db, event, now(), lease))) {
          result.leaseLost = true;
          return result;
        }
        result.waiting += 1;
        continue;
      }
      // A `done` event's webhook subscriptions are queued with its settle (after the labeling
      // pass and automations, so the message's labels are in the payload).
      const settled = await settleEvents(
        db,
        [event.id],
        outcome,
        now(),
        lease,
        outcome === 'done'
          ? (tx) => queueMailEventDeliveries(tx, deps, owner, event, messageId)
          : undefined,
      );
      if (settled === false) {
        result.leaseLost = true;
        return result;
      }
      // Counted only by the drain whose settle took the event from pending.
      if (outcome === 'done') result.done += settled;
      else result.skipped += settled;
    }
  }
  // New mail was handled: the user's embedding job (semantic search, when on) picks it up.
  if (owner && result.done > 0) await ensureEmbeddingAfterIngest(deps, db, owner);
  result.more = (await pendingEvents(db, key, now())).due;
  return result;
}

/** `waiting`: a decision on this message needs a body that could not be read; try again later. */
type EventOutcome = 'done' | 'skipped' | 'deferred' | 'waiting';

/** One event: label the message, then run the owner's automations for its trigger in order. */
async function processEvent(
  deps: AiDeps,
  input: DrainInput,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  event: EventRow,
  messageId: Id<'msg'>,
): Promise<EventOutcome> {
  const db = input.db ?? deps.database();
  const type = event.type as MailEventType;
  const bodies = bodyLoader(deps, input.signal);
  const tries = bodyWaitOf(event)?.attempts ?? 0;
  const lastAttempt = tries >= BODY_RETRY_DELAYS_MS.length;
  const [labeled] = await labelMessages(deps, {
    organizationId: owner.organizationId,
    messageIds: [messageId],
    host: input.host,
    bodies,
    resumed: tries > 0,
    lastAttempt,
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  });
  if (labeled?.status === 'deferred') return 'deferred';
  // Gone, a draft, in spam or trash, or no active owner: no automation runs. If it got there
  // while waiting, the automations left open look once more, which ends them unmatched.
  const gone =
    labeled?.status === 'skipped' &&
    labeled.reason !== 'no_labels' &&
    labeled.reason !== 'not_configured' &&
    labeled.reason !== 'cancelled';
  if (gone && tries === 0) return 'skipped';
  const heldLabels = new Set(labeled?.held ?? []);
  let waiting = heldLabels.size > 0;
  let afterHeld = false;
  for (const rule of await mailRules(db, owner, type)) {
    const outcome = await executeAutomation(
      deps,
      rule,
      { kind: 'mail', eventType: type, messageId },
      {
        host: input.host,
        conditions: { bodies, heldLabels, afterHeld },
        lastAttempt,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
      },
    );
    if (outcome.status === 'deferred') {
      if (outcome.errorCode !== BODY_UNAVAILABLE) return 'deferred';
      waiting = true;
    }
    // Waiting or given up on, it set no label, so label conditions after it cannot be trusted.
    if (outcome.status !== 'capped' && outcome.status !== 'inactive') {
      afterHeld ||= outcome.errorCode === BODY_UNAVAILABLE;
    }
  }
  if (gone) return 'skipped';
  return waiting && !lastAttempt ? 'waiting' : 'done';
}

/** Queues the `mail.received` or `mail.sent` deliveries of a settled event (webhooks/events.ts). */
async function queueMailEventDeliveries(
  tx: Transaction,
  deps: AiDeps,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  event: EventRow,
  messageId: Id<'msg'>,
): Promise<void> {
  await queueEventDeliveriesTx(tx, {
    ...owner,
    type: event.type as MailEventType,
    key: event.id,
    occurredAt: event.occurredAt,
    now: deps.now(),
    parts: async (includeContent) => ({
      message: await buildWebhookMessage(tx, {
        organizationId: owner.organizationId,
        ownerId: owner.userId,
        messageId,
        includeContent,
      }),
    }),
  });
}

/** Whether another live claim of the mailbox's drain is running. */
async function otherDrainRunning(db: Database, mailboxId: Id<'mbx'>, selfId: Id<'job'>) {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, AI_PIPELINE_JOB),
        sql`${jobs.payload} ->> 'mailboxId' = ${mailboxId}`,
        eq(jobs.status, 'running'),
        ne(jobs.id, selfId),
        sql`${jobs.leaseExpiresAt} > now()`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function queueSuccessor(
  db: Database,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  selfId: Id<'job'>,
  runAt: Date,
): Promise<void> {
  await db.transaction((tx) =>
    ensureMailboxJobTx(tx, AI_PIPELINE_JOB, mailbox, {
      runAt,
      exceptJobId: selfId,
      besideRunning: true,
    }),
  );
}

export function pipelineJob(deps: AiDeps): JobDefinition {
  return {
    maxAttempts: 20,
    async handle(ctx) {
      const { mailboxId } = ctx.job.payload as { mailboxId?: Id<'mbx'> };
      if (!mailboxId || !ctx.job.organizationId) return;
      const mailbox = { id: mailboxId, organizationId: ctx.job.organizationId };
      if (await otherDrainRunning(ctx.db, mailboxId, ctx.job.id)) {
        await queueSuccessor(ctx.db, mailbox, ctx.job.id, new Date(Date.now() + BUSY_RETRY_MS));
        return;
      }
      const result = await drainMailbox(deps, {
        mailboxId,
        host: ctx,
        db: ctx.db,
        signal: ctx.signal,
        notifyChanges: ctx.notifyChanges,
        lease: { jobId: ctx.job.id, leaseToken: ctx.job.leaseToken },
      });
      if (result.leaseLost || result.deferred) return;
      // Pending events remain (more than one run's worth, or committed in the gap): go on.
      // Only events waiting for a body remain: back at the first retry time.
      const pending = await pendingEvents(ctx.db, mailboxKey(mailboxId), new Date(deps.now()));
      if (result.more || pending.due) {
        await queueSuccessor(ctx.db, mailbox, ctx.job.id, new Date());
      } else if (pending.nextRetryAt) {
        await queueSuccessor(ctx.db, mailbox, ctx.job.id, pending.nextRetryAt);
      }
    },
  };
}
