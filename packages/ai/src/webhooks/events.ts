// SPDX-License-Identifier: AGPL-3.0-only

// Queues event deliveries of webhook subscriptions, inside the transaction that makes the event
// happen, so an event is queued exactly when it commits and never twice:
//
// - `mail.received` and `mail.sent`: when the pipeline drain settles the domain event `done`
//   (after its labeling pass and automations; the settle moves it from `pending` once). Events
//   the drain skips (backlog, gone or spam messages, mailboxes without a user) deliver nothing,
//   and first sync, backfill and reconcile write no domain events at all.
// - `automation.run.succeeded` and `automation.run.failed`: when an automation's own run moves
//   to that state (`setRunState`; not the skill runs inside it, labeling, backfill or chat).
// - `ai.proposal.created`: when a pending proposal is inserted (`insertProposals`).
//
// Each subscription of the owner whose event types include the event, on an endpoint that is not
// `disabled`, gets one delivery: an `ai.webhook` job (attempt 1) carrying the exact body, its id
// derived from the subscription and the event (`Webhook-Id`, stable across retries). The job
// runs on the background runner, so the event's own processing never waits for a receiver.
// Never another user's: subscriptions are read by organization and user.
import {
  WebhookEventPayload,
  WebhookEventProposal,
  WebhookEventRun,
  type ActivityTrigger,
  type WebhookEventType,
  type WebhookMessage,
} from '@cophrase/contracts';
import { enqueueJob, type Executor, type ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, ne, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { AI_WEBHOOK_JOB } from '../ids.ts';
import { stepsOf, type RunRow } from '../runs/steps.ts';
import { webhookEndpoints, webhookSubscriptions, type aiProposals } from '../schema.ts';
import type { DeliveryJobPayload } from './delivery.ts';

type ProposalRow = typeof aiProposals.$inferSelect;

/** The delivery id of an event for one subscription. */
export function eventDeliveryIdOf(subscriptionId: Id<'aws'>, eventKey: string): string {
  const digest = createHash('sha256').update(`event:${subscriptionId}:${eventKey}`).digest('hex');
  return `whd_${digest.slice(0, 32)}`;
}

export interface SubscribedEvent {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  type: WebhookEventType;
  /** Identifies the event (a domain event id, a run's transition, a proposal id). */
  key: string;
  occurredAt: Date;
  now: number;
  /** The event's own part of the body; `message` may depend on the content opt-in. */
  parts: (includeContent: boolean) => Promise<{
    message?: WebhookMessage | null;
    run?: WebhookEventRun | null;
    proposal?: WebhookEventProposal | null;
  }>;
}

/** A subscription that takes an event: its endpoint and content setting. */
export interface Subscriber {
  id: Id<'aws'>;
  endpointId: Id<'awh'>;
  includeContent: boolean;
}

/** The owner's subscriptions to `type` on endpoints that are not `disabled`. */
export async function subscribersOf(
  tx: Executor,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  type: WebhookEventType,
): Promise<Subscriber[]> {
  return tx
    .select({
      id: webhookSubscriptions.id,
      endpointId: webhookSubscriptions.endpointId,
      includeContent: webhookSubscriptions.includeContent,
    })
    .from(webhookSubscriptions)
    .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookSubscriptions.endpointId))
    .where(
      and(
        eq(webhookSubscriptions.organizationId, owner.organizationId),
        eq(webhookSubscriptions.userId, owner.userId),
        eq(webhookEndpoints.organizationId, owner.organizationId),
        eq(webhookEndpoints.userId, owner.userId),
        ne(webhookEndpoints.status, 'disabled'),
        sql`${webhookSubscriptions.eventTypes} @> ${JSON.stringify([type])}::jsonb`,
      ),
    )
    .orderBy(webhookSubscriptions.id);
}

type Parts = Awaited<ReturnType<SubscribedEvent['parts']>>;

/**
 * The body of one delivery, or null when it cannot be built. Queuing never throws on the event's
 * own data: a part that fails to build or to match the contract is sent as null (the ids in the
 * other fields still say what happened), and a body that still does not match is skipped, so
 * the drain, the run or the proposal that raised the event goes on.
 */
function bodyOf(event: SubscribedEvent, subscriber: Subscriber, deliveryId: string, parts: Parts) {
  const base = {
    version: 1 as const,
    type: event.type,
    id: deliveryId,
    subscriptionId: subscriber.id,
    occurredAt: event.occurredAt.toISOString(),
  };
  const full = {
    ...base,
    message: parts.message ?? null,
    run: parts.run ?? null,
    proposal: parts.proposal ?? null,
  };
  // Parsed against the contract: only declared fields leave.
  const parsed = WebhookEventPayload.safeParse(full);
  if (parsed.success) return JSON.stringify(parsed.data);
  const reduced = WebhookEventPayload.safeParse({
    ...base,
    message: null,
    run: WebhookEventRun.safeParse(parts.run).data ?? null,
    proposal: WebhookEventProposal.safeParse(parts.proposal).data ?? null,
  });
  if (reduced.success) return JSON.stringify(reduced.data);
  console.warn('webhook event delivery skipped', {
    type: event.type,
    subscriptionId: subscriber.id,
    code: 'payload_invalid',
  });
  return null;
}

async function partsOf(event: SubscribedEvent, includeContent: boolean): Promise<Parts> {
  try {
    return await event.parts(includeContent);
  } catch {
    // The message part could not be built (e.g. a row changed under it): ids only.
    return { message: null };
  }
}

/**
 * Queues the event's deliveries in `tx` (see the header); returns how many. `subscribers`: the
 * owner's subscriptions to the event's type when the caller already read them.
 */
export async function queueEventDeliveriesTx(
  tx: Executor,
  event: SubscribedEvent,
  subscribers?: readonly Subscriber[],
): Promise<number> {
  const subscribed = subscribers ?? (await subscribersOf(tx, event, event.type));
  // Built once per content setting.
  const built = new Map<boolean, Parts>();
  let queued = 0;
  for (const subscription of subscribed) {
    let parts = built.get(subscription.includeContent);
    if (!parts) {
      parts = await partsOf(event, subscription.includeContent);
      built.set(subscription.includeContent, parts);
    }
    const deliveryId = eventDeliveryIdOf(subscription.id, event.key);
    const body = bodyOf(event, subscription, deliveryId, parts);
    if (body === null) continue;
    await enqueueJob(tx, {
      kind: AI_WEBHOOK_JOB,
      payload: {
        deliveryId,
        organizationId: event.organizationId,
        userId: event.userId,
        endpointId: subscription.endpointId,
        subscriptionId: subscription.id,
        eventType: event.type,
        includeContent: subscription.includeContent,
        body,
        queuedAt: event.now,
        attempt: 1,
      } satisfies DeliveryJobPayload,
      organizationId: event.organizationId,
      runAt: new Date(event.now),
      maxAttempts: 3,
    });
    queued += 1;
  }
  return queued;
}

/** The run's recorded trigger as the payload names it (a manual run records `user`). */
function runTrigger(run: Pick<RunRow, 'steps'>): WebhookEventRun['trigger'] {
  const recorded: ActivityTrigger | undefined = stepsOf(run, 'trigger')[0]?.trigger;
  switch (recorded) {
    case 'mail.received':
    case 'mail.sent':
    case 'schedule':
      return recorded;
    default:
      return 'manual';
  }
}

/** An automation's own run (not a skill run inside it, labeling, chat or an internal task). */
export function isAutomationOwnRun(
  run: Pick<RunRow, 'initiator' | 'ruleId' | 'skillKey' | 'skillId' | 'task'>,
): boolean {
  return (
    run.ruleId !== null &&
    run.initiator.startsWith('automation:') &&
    run.skillKey === null &&
    run.skillId === null &&
    run.task === null
  );
}

/**
 * Queues `automation.run.succeeded` or `automation.run.failed` for a run that just moved to that
 * state (called by `setRunState` in the same transaction). Only an automation's own run: not the
 * skill runs inside it, labeling (live or backfill), chat or internal tasks.
 */
export async function queueRunEventTx(tx: Executor, run: RunRow, now: Date): Promise<number> {
  if (run.state !== 'succeeded' && run.state !== 'failed') return 0;
  if (!isAutomationOwnRun(run) || !run.ruleId) return 0;
  const finishedAt = run.finishedAt ?? now;
  const part: WebhookEventRun = {
    id: run.id,
    automationId: run.ruleId,
    state: run.state,
    trigger: runTrigger(run),
    errorCode: run.state === 'failed' ? run.errorCode : null,
    startedAt: run.startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
  };
  return queueEventDeliveriesTx(tx, {
    organizationId: run.organizationId,
    userId: run.userId,
    type: run.state === 'succeeded' ? 'automation.run.succeeded' : 'automation.run.failed',
    // A failed run retried and failing again is a new event.
    key: `run:${run.id}:${run.state}:${finishedAt.getTime()}`,
    occurredAt: finishedAt,
    now: now.getTime(),
    parts: () => Promise.resolve({ run: part }),
  });
}

/** Queues `ai.proposal.created` for proposals just inserted (in `insertProposals`' transaction). */
export async function queueProposalEventsTx(
  tx: Executor,
  proposals: readonly ProposalRow[],
  now: Date,
): Promise<number> {
  const first = proposals[0];
  if (!first) return 0;
  // One run's proposals: one owner, so its subscriptions are read once.
  const subscribers = await subscribersOf(tx, first, 'ai.proposal.created');
  if (subscribers.length === 0) return 0;
  let queued = 0;
  for (const row of proposals) {
    const action = row.action;
    const part: WebhookEventProposal = {
      id: row.id,
      runId: row.runId,
      automationId: row.ruleId,
      kind: action.kind,
      commandType: action.kind === 'command' ? action.commandType : null,
      threadId: row.targetThreadId,
      expiresAt: row.expiresAt.toISOString(),
    };
    queued += await queueEventDeliveriesTx(
      tx,
      {
        organizationId: row.organizationId,
        userId: row.userId,
        type: 'ai.proposal.created',
        key: `proposal:${row.id}`,
        occurredAt: row.createdAt,
        now: now.getTime(),
        parts: () => Promise.resolve({ proposal: part }),
      },
      row.organizationId === first.organizationId && row.userId === first.userId
        ? subscribers
        : undefined,
    );
  }
  return queued;
}
