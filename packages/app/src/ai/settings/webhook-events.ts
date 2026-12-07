// SPDX-License-Identifier: AGPL-3.0-only

// Words for webhook subscriptions to pipeline events: the event types and the last delivery.
import type {
  WebhookEventType,
  WebhookLastDelivery,
  WebhookSubscription,
} from '@cophrase/contracts';
import { webhookCodeText } from './memory-webhook-logic.ts';

export const WEBHOOK_EVENT_LABELS: Record<WebhookEventType, string> = {
  'mail.received': 'New mail received',
  'mail.sent': 'Mail sent',
  'automation.run.succeeded': 'Automation ran',
  'automation.run.failed': 'Automation failed',
  'ai.proposal.created': 'Suggestion waiting for review',
};

/** The event types in the order the editor lists them. */
export const WEBHOOK_EVENT_ORDER = Object.keys(WEBHOOK_EVENT_LABELS) as WebhookEventType[];

/** "New mail received, Mail sent" (or that nothing is subscribed). */
export function subscribedEventsText(subscription: WebhookSubscription | undefined): string {
  if (!subscription || subscription.eventTypes.length === 0) return 'No events';
  const names = WEBHOOK_EVENT_ORDER.filter((type) => subscription.eventTypes.includes(type)).map(
    (type) => WEBHOOK_EVENT_LABELS[type],
  );
  return `${names.join(', ')}${subscription.includeContent ? ' · with message content' : ''}`;
}

/** One line for the subscription's last delivery attempt. */
export function lastDeliveryText(last: WebhookLastDelivery | null): string {
  if (!last) return 'Nothing delivered yet.';
  const event = WEBHOOK_EVENT_LABELS[last.eventType];
  if (last.outcome === 'delivered') {
    return `Last delivery: ${event}, delivered${last.statusCode === null ? '' : ` (HTTP ${last.statusCode})`}.`;
  }
  const why = last.errorCode ? ` ${webhookCodeText(last.errorCode)}` : '';
  return last.outcome === 'retrying'
    ? `Last delivery: ${event}, will be retried.${why}`
    : `Last delivery: ${event}, failed.${why}`;
}
