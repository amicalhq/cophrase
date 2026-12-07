// SPDX-License-Identifier: AGPL-3.0-only

// Words for a webhook automation step (the endpoints collection is in settings-collections.ts).

/** A webhook step's warning when it sends the message's content. */
export const WEBHOOK_CONTENT_WARNING =
  'The sender, recipients, subject and text of the mail leave this device and go to the webhook.';

/** A webhook step without content: what it sends. */
export const WEBHOOK_METADATA_NOTE =
  'Sends ids and details only (no sender, subject or text), signed so the receiver can check it.';
