// SPDX-License-Identifier: AGPL-3.0-only

import { WEBHOOK_EVENT_TYPES, type WebhookSubscription } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import { lastDeliveryText, subscribedEventsText, WEBHOOK_EVENT_ORDER } from './webhook-events.ts';

const subscription = (extra: Partial<WebhookSubscription> = {}): WebhookSubscription => ({
  id: 'aws_01jc8x9w4qf3t7r2m5k6n8p0vd',
  endpointId: 'awh_01jc8x9w4qf3t7r2m5k6n8p0vd',
  eventTypes: ['mail.sent', 'mail.received'],
  includeContent: false,
  lastDelivery: null,
  createdAt: '2026-11-10T12:00:00.000Z',
  revision: 1,
  settingsRevision: 1,
  ...extra,
});

describe('webhook event words', () => {
  it('names every event type, in a fixed order', () => {
    expect([...WEBHOOK_EVENT_ORDER].sort()).toEqual([...WEBHOOK_EVENT_TYPES].sort());
  });

  it('summarizes the subscribed events', () => {
    expect(subscribedEventsText(undefined)).toBe('No events');
    expect(subscribedEventsText(subscription())).toBe('New mail received, Mail sent');
    expect(subscribedEventsText(subscription({ includeContent: true }))).toBe(
      'New mail received, Mail sent · with message content',
    );
  });

  it('describes the last delivery', () => {
    expect(lastDeliveryText(null)).toBe('Nothing delivered yet.');
    const at = '2026-11-10T12:00:00.000Z';
    expect(
      lastDeliveryText({
        eventType: 'mail.received',
        outcome: 'delivered',
        statusCode: 204,
        errorCode: null,
        at,
      }),
    ).toBe('Last delivery: New mail received, delivered (HTTP 204).');
    expect(
      lastDeliveryText({
        eventType: 'automation.run.failed',
        outcome: 'retrying',
        statusCode: 503,
        errorCode: 'http_503',
        at,
      }),
    ).toBe('Last delivery: Automation failed, will be retried. The receiver answered HTTP 503.');
    expect(
      lastDeliveryText({
        eventType: 'mail.sent',
        outcome: 'failed',
        statusCode: 410,
        errorCode: 'gone',
        at,
      }),
    ).toMatch(/^Last delivery: Mail sent, failed\./);
  });
});
