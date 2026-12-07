// SPDX-License-Identifier: AGPL-3.0-only

// The one-click unsubscribe POST (RFC 8058) under the policy in policy.ts, through the shared
// SSRF-safe client (src/net/safe-request.ts): every hop checked and pinned, only 307/308 followed
// (they keep the POST), one deadline, at most `maxBodyBytes` of a response read and discarded.
//
// Errors carry a short code only; neither the URL (it may hold a subscriber token) nor resolved
// addresses are logged or returned.
import { safeRequest, type Dialer, type Resolver } from '../net/safe-request.ts';
import { UNSUBSCRIBE_POLICY } from './policy.ts';

export {
  systemResolver,
  type DialTarget,
  type Dialer,
  type Resolver,
} from '../net/safe-request.ts';

export interface OneClickClientOptions {
  /** Injected for tests; defaults to the system resolver (`dns.lookup`, all addresses). */
  resolve?: Resolver;
  /** Injected for tests (a plain socket to a local server); defaults to TLS on the address. */
  dial?: Dialer;
  /** Overrides `UNSUBSCRIBE_POLICY.timeoutMs` (tests). */
  timeoutMs?: number;
}

export type OneClickErrorCode =
  | 'invalid_url'
  | 'not_https'
  | 'credentials'
  | 'ip_literal'
  | 'port'
  | 'no_address'
  | 'blocked_address'
  | 'redirect_method'
  | 'redirect_limit'
  | 'redirect_invalid'
  | 'http_error'
  | 'timeout'
  | 'network';

export type OneClickOutcome =
  | { status: 'confirmed' | 'requested'; httpStatus: number }
  | { status: 'failed'; code: OneClickErrorCode; httpStatus?: number };

/**
 * POSTs `List-Unsubscribe=One-Click` to `target`, following 307/308 under the policy. Never
 * throws: every failure is an outcome with a code.
 */
export async function postOneClick(
  target: string,
  options: OneClickClientOptions = {},
): Promise<OneClickOutcome> {
  const response = await safeRequest(target, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'CoPhrase (one-click unsubscribe)',
      accept: '*/*',
    },
    body: UNSUBSCRIBE_POLICY.body,
    followStatuses: UNSUBSCRIBE_POLICY.followStatuses,
    maxRedirects: UNSUBSCRIBE_POLICY.maxRedirects,
    maxBodyBytes: UNSUBSCRIBE_POLICY.maxBodyBytes,
    bodyMode: 'discard',
    timeoutMs: options.timeoutMs ?? UNSUBSCRIBE_POLICY.timeoutMs,
    ...(options.resolve ? { resolve: options.resolve } : {}),
    ...(options.dial ? { dial: options.dial } : {}),
  });
  if (!response.ok) {
    // `discard` never reads past the cap, so `too_large` cannot occur here.
    const code = response.code === 'too_large' ? 'network' : response.code;
    return { status: 'failed', code };
  }
  const status = response.status;
  if (status >= 200 && status < 300) {
    return { status: status === 202 ? 'requested' : 'confirmed', httpStatus: status };
  }
  return { status: 'failed', code: 'http_error', httpStatus: status };
}
