// SPDX-License-Identifier: AGPL-3.0-only

export { createGmailAdapter } from './adapter.ts';
export type { GmailAdapterOptions } from './adapter.ts';
export { DEFAULT_GMAIL_BASE_URL, DEFAULT_RETRY, parseRetryAfter } from './http.ts';
export type { RetryPolicy } from './http.ts';
export { mapLabels, decodeSnippet } from './mapping.ts';
export { RequestGate } from '../gate.ts';
export type { RequestGateOptions } from '../gate.ts';
export { gmailQuotaUnits, gmailRequestPath } from './quota.ts';
