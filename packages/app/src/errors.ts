// SPDX-License-Identifier: AGPL-3.0-only

// The one table of user-facing error text. Screens and toasts say what failed in their own words
// ("Couldn't save the label") and take the reason from here, so no raw exception text, stack or
// provider message reaches the user. Playwright checks screens for `Error:` and stack lines.
import {
  aiErrorText,
  ApiClientError,
  TransportError,
  type ApiClientErrorCode,
} from '@cophrase/client';
import { extensionTexts } from './extension/install.ts';

export const ERROR_MESSAGES: Record<ApiClientErrorCode, string> = {
  network: 'Can’t reach the server. Check your connection and try again.',
  bad_request: 'That didn’t look right to the server. Check it and try again.',
  unauthenticated: 'The server no longer knows this session. Reload to continue.',
  forbidden: 'You don’t have access to that.',
  not_found: 'That no longer exists. It may have been removed elsewhere.',
  conflict: 'That changed somewhere else first. Try again on the latest version.',
  revision_mismatch: 'That changed somewhere else first. Try again on the latest version.',
  idempotency_mismatch: 'That request was already sent with different content. Try again.',
  cursor_expired: 'The list moved on while you were away. Reload to see the latest.',
  capability_unavailable: 'That isn’t available on this server.',
  rate_limited: 'Too many requests. Try again in a moment.',
  provider_error: 'Your mail or calendar provider refused that. Try again shortly.',
  internal: 'Something went wrong on the server. Try again.',
  invalid_response: 'The server sent an answer the app couldn’t read. Try again.',
};

export const FALLBACK_MESSAGE = 'Something went wrong. Try again.';

/** An error the app wrote for people: its message is shown as is. */
export class UserFacingError extends Error {
  override readonly name = 'UserFacingError';
}

/** A command refusal as an error that keeps its code, for `userMessage`. */
export function refusalError(error: {
  code: string;
  message: string;
  details?: Record<string, unknown> | undefined;
}): Error {
  return Object.assign(new Error(error.message), { code: error.code, details: error.details });
}

/**
 * Refusals that say more than their code (`details.reason`): linking a mailbox, checking SMTP.
 * These read before the code's line.
 */
export const REASON_MESSAGES: Record<string, string> = {
  auth_failed: 'Incorrect username or password.',
  host_not_allowed: 'This server address or port isn’t allowed.',
  tls_required: 'The mail server didn’t offer a secure connection.',
  certificate_invalid:
    'The mail server’s certificate isn’t valid for this host name (expired, untrusted or for another name).',
  unreachable: 'Couldn’t connect to the mail server. Check the host and port.',
  smtp_auth_failed: 'The SMTP server rejected the username or password.',
  smtp_tls_required: 'The SMTP server didn’t offer a secure connection.',
  smtp_certificate_invalid:
    'The SMTP server’s certificate isn’t valid for this host name (expired, untrusted or for another name).',
  smtp_unreachable: 'Couldn’t connect to the SMTP server. Check the host and port.',
  smtp_host_refused: 'This SMTP server address or port isn’t allowed.',
  provider_disabled: 'Adding this kind of account is turned off on this server.',
  delegated_mailbox: 'This mailbox is delegated, so that isn’t available on it here.',
  limit_reached: 'This workspace’s limit is reached.',
};

// Why linking an account failed, by the code its provider's return carries (`?error=`). A Map,
// so `?error=constructor` or `__proto__` cannot reach object prototype members.
export const OAUTH_ERRORS = new Map<string, string>([
  ['access_denied', 'Access was not granted.'],
  ['cancelled', 'Sign-in was cancelled.'],
  ['already_linked', 'This account is already linked.'],
  ['provider_disabled', 'Linking this kind of account is turned off on this server.'],
  ['limit_reached', 'This workspace’s mailbox limit is reached. Remove a mailbox to add another.'],
]);

/**
 * Why linking an account failed, from the provider's return (`?error=`): an installed extension's
 * text for that code first (`texts.errors`), then the app's own, else a generic line.
 */
export function oauthErrorText(error: string): string {
  const added = extensionTexts().errors;
  if (Object.hasOwn(added, error)) return added[error]!;
  return OAUTH_ERRORS.get(error) ?? 'The provider returned an error.';
}

/** Codes whose server text is written for people (a field that's wrong, a rule that refused). */
const SERVER_TEXT_CODES = new Set<string>(['bad_request', 'conflict', 'forbidden']);

const TECHNICAL =
  /\b(?:error|exception|undefined|null|NaN|stack|TypeError|ECONN\w*|ETIMEDOUT)\b|\bat\s+\S+\s+\(|https?:\/\/|[{}<>[\]`]|\n|::/i;

/** A short sentence safe to show as is: one line, no code, URL, stack or exception words. */
export function isPlainSentence(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 200 &&
    /^[A-Z“"']/.test(trimmed) &&
    !TECHNICAL.test(trimmed)
  );
}

/**
 * The text for a refusal reason: an installed extension's first (it may say more about a reason
 * the app also knows), then the built-in table.
 */
export function reasonText(reason: string): string | undefined {
  const added = extensionTexts().errors;
  if (Object.hasOwn(added, reason)) return added[reason];
  return Object.hasOwn(REASON_MESSAGES, reason) ? REASON_MESSAGES[reason] : undefined;
}

export function reasonOf(error: unknown): string | undefined {
  const details = (error as { details?: Record<string, unknown> } | null)?.details;
  const reason = details?.['reason'];
  return typeof reason === 'string' ? reason : undefined;
}

function codeOf(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/**
 * Plain text for why something failed. Known codes read from the table; a refusal's own sentence
 * is kept only for codes that carry one for people, and only when it is plain text.
 */
export function userMessage(error: unknown): string {
  if (error instanceof TransportError) return ERROR_MESSAGES.network;
  // fetch() rejects with a TypeError when the network is down.
  if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message))
    return ERROR_MESSAGES.network;
  const reason = reasonOf(error);
  const known = reason ? reasonText(reason) : undefined;
  if (known) return known;
  const code = codeOf(error);
  const message = error instanceof Error ? error.message : undefined;
  if (code && SERVER_TEXT_CODES.has(code) && message && isPlainSentence(message)) return message;
  if (code && code in ERROR_MESSAGES) return ERROR_MESSAGES[code as ApiClientErrorCode];
  if (error instanceof ApiClientError) return ERROR_MESSAGES.internal;
  // Only errors the app wrote for people speak for themselves; any other exception text (a
  // render failure, a parse error) stays in the console.
  if (error instanceof UserFacingError && message) return message;
  return FALLBACK_MESSAGE;
}

/** A refused iCloud Mail login: almost always the Apple Account password instead of an app one. */
export const ICLOUD_AUTH_FAILED_MESSAGE =
  'Incorrect email or app password. Check the address and use an app-specific password, not your Apple Account password.';

/**
 * Why linking a mailbox failed, for the IMAP form: a refused login on the iCloud Mail form says to
 * use an app-specific password; every other failure reads as `userMessage` does.
 */
export function imapLinkMessage(error: unknown, preset: string | undefined): string {
  if (preset === 'icloud' && reasonOf(error) === 'auth_failed') return ICLOUD_AUTH_FAILED_MESSAGE;
  return userMessage(error);
}

/** A command refusal (`{ code, message }`) as text, the same way. */
export function refusalMessage(
  error:
    { code: string; message: string; details?: Record<string, unknown> | undefined } | undefined,
): string {
  if (!error) return FALLBACK_MESSAGE;
  return userMessage(refusalError(error));
}

/** Text for an AI error code: an installed extension's text first, then the built-in text. */
export function aiErrorMessage(code: string): string {
  return aiErrorText(code, { errors: extensionTexts().errors });
}

/** Why a capability is off: an installed extension's text for its reason, else a generic line. */
export function capabilityReasonText(reason: string | undefined): string {
  const added = extensionTexts().capabilityReasons;
  return reason !== undefined && Object.hasOwn(added, reason)
    ? added[reason]!
    : 'Not available here.';
}
