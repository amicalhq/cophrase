// SPDX-License-Identifier: AGPL-3.0-only

// The delivery body (`WebhookPayload`, version 1): ids and metadata of the run and its triggering
// message. With the step's `includeContent` (an explicit per-step opt-in) the headers and the
// text body are added: HTML as text, quoted history stripped, at most `webhookContentTokens`.
// Never attachments and never model output. Built once per delivery (in `auto` when the step
// runs, in `suggest` when the proposal is accepted) and stored on the delivery job as the exact
// JSON string, so every attempt sends the same bytes.
import {
  AI_LIMITS,
  WebhookPayload,
  type ActivityTrigger,
  type Address,
  type EventInstanceRef,
  type WebhookMessage,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createHash } from 'node:crypto';
import { loadMessageFacts } from '../labeling/facts.ts';
import { bodyText, truncateToTokens } from '../runtime/budget.ts';
import { areaStepsOf, stepsOf, type RunRow } from '../runs/steps.ts';

/** The delivery id of a run's step: stable across retries, restarts and accept retries. */
export function deliveryIdOf(runId: Id<'run'>, step: string): string {
  const digest = createHash('sha256').update(`webhook:${runId}:${step}`).digest('hex');
  return `whd_${digest.slice(0, 32)}`;
}

/** The payload's trigger from the run's recorded trigger (a manual run records `user`). */
export function payloadTrigger(run: Pick<RunRow, 'steps'>): WebhookPayload['trigger'] {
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

/** The event instance recorded in an automation run's plan (null for other runs). */
function plannedEvent(run: Pick<RunRow, 'steps'>): WebhookPayload['event'] {
  const plan = areaStepsOf<{ kind: string; event?: WebhookPayload['event'] }>(
    run,
    'automation_plan',
  )[0];
  const event = plan?.event;
  return event
    ? { eventId: event.eventId, instanceKey: event.instanceKey, start: event.start }
    : null;
}

function address(value: Address | null | undefined): string | null {
  if (!value?.email) return null;
  return value.name ? `${value.name} <${value.email}>` : value.email;
}

export interface PayloadInput {
  deliveryId: string;
  organizationId: ScopeOrganizationId;
  ownerId: Id<'usr'>;
  automationId: Id<'rul'>;
  run: Pick<RunRow, 'id' | 'steps' | 'startedAt'>;
  messageId: Id<'msg'> | null;
  /** The event instance of an event-relative run; absent: the one in the run's stored plan. */
  event?: EventInstanceRef | null;
  includeContent: boolean;
}

/**
 * The message part of a delivery: ids and metadata, plus the headers and the text body with
 * `includeContent`. A message that is gone, moved to spam or trash, or not the owner's any more
 * is null.
 */
export async function buildWebhookMessage(
  db: Executor,
  input: {
    organizationId: ScopeOrganizationId;
    ownerId: Id<'usr'>;
    messageId: Id<'msg'>;
    includeContent: boolean;
  },
): Promise<WebhookMessage | null> {
  const loaded = await loadMessageFacts(db, input.organizationId, input.messageId);
  if (!loaded.ok || loaded.facts.ownerUserId !== input.ownerId) return null;
  const facts = loaded.facts;
  const row = facts.row;
  // Not threaded yet (or any more): no message part rather than an invalid one.
  if (!row.threadId) return null;
  const message: WebhookMessage = {
    id: row.id,
    threadId: row.threadId,
    mailboxId: row.mailboxId,
    providerMessageId: row.providerMessageId,
    providerThreadId: row.providerThreadId,
    direction: facts.direction === 'sent' ? 'outbound' : 'inbound',
    labelIds: [...new Set(facts.labels.map((label) => label.labelId))],
    hasAttachment: row.hasAttachments,
  };
  if (!input.includeContent) return message;
  const text = facts.body
    ? bodyText(facts.body, AI_LIMITS.webhookContentTokens)
    : truncateToTokens(row.snippet, AI_LIMITS.webhookContentTokens);
  return {
    ...message,
    from: address(row.addresses.from) ?? '',
    to: (row.addresses.to ?? []).flatMap((a) => address(a) ?? []),
    cc: (row.addresses.cc ?? []).flatMap((a) => address(a) ?? []),
    subject: row.subject,
    date: row.internalDate.toISOString(),
    text,
  };
}

/**
 * Builds the JSON body. A message that is gone, moved to spam or trash, or not the owner's any
 * more is sent as `message: null` (the run's ids still say what happened).
 */
export async function buildWebhookBody(db: Executor, input: PayloadInput): Promise<string> {
  const message = input.messageId
    ? await buildWebhookMessage(db, {
        organizationId: input.organizationId,
        ownerId: input.ownerId,
        messageId: input.messageId,
        includeContent: input.includeContent,
      })
    : null;
  const payload: WebhookPayload = {
    version: 1,
    type: 'automation.step',
    id: input.deliveryId,
    automationId: input.automationId,
    runId: input.run.id,
    trigger: payloadTrigger(input.run),
    occurredAt: input.run.startedAt.toISOString(),
    message,
    // An event-relative run's instance, as recorded in its plan.
    event: input.event !== undefined ? input.event : plannedEvent(input.run),
  };
  // Parsed against the contract: only declared fields leave.
  return JSON.stringify(WebhookPayload.parse(payload));
}
