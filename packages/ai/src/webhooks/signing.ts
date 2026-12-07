// SPDX-License-Identifier: AGPL-3.0-only

// Delivery headers, per the Standard Webhooks specification (standardwebhooks.com), so receivers
// verify with any standard library. Every attempt is signed afresh with the endpoint's current
// signing secret: `webhook-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`, keyed
// with the base64-decoded part of the secret after `whsec_`. `webhook-id` (the delivery id) is
// stable across retries, so a receiver can drop duplicates; `webhook-timestamp` is the attempt's
// Unix time in seconds, so a receiver can refuse old or replayed requests (the libraries default to
// a 5-minute tolerance). The body is the stored JSON, byte for byte the same on every attempt.
import { createHmac } from 'node:crypto';

const SECRET_PREFIX = 'whsec_';

/** The HMAC key of a `whsec_<base64>` secret (the decoded bytes). */
export function signingKey(secret: string): Buffer {
  const encoded = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  return Buffer.from(encoded, 'base64');
}

export function signWebhook(secret: string, id: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', signingKey(secret))
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');
  return `v1,${mac}`;
}

export function webhookHeaders(input: {
  deliveryId: string;
  body: string;
  signingSecret: string;
  authHeader: string | null;
  /** Milliseconds since the epoch. */
  now: number;
}): Record<string, string> {
  const timestamp = Math.floor(input.now / 1000);
  return {
    'content-type': 'application/json',
    'user-agent': 'CoPhrase-Webhooks/1',
    'webhook-id': input.deliveryId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': signWebhook(input.signingSecret, input.deliveryId, timestamp, input.body),
    ...(input.authHeader ? { authorization: input.authHeader } : {}),
  };
}
