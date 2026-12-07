// SPDX-License-Identifier: AGPL-3.0-only

// The avatar fetcher: a GET through the shared SSRF-safe client (src/net/safe-request.ts) under
// the unsubscribe target rules (src/unsubscribe/policy.ts): https on 443 to a DNS hostname,
// every resolved address public, the connection pinned to the checked address, each redirect hop
// re-checked. GET redirects (301, 302, 303, 307, 308) are followed, at most 3; 5 s for the whole
// exchange; a body over the caller's cap is refused (or, for an HTML page, cut there). No
// cookies, no referrer, no credentials, and a generic user agent.
import { checkTargetUrl } from '../unsubscribe/policy.ts';
import { safeRequest, type Dialer, type Resolver, type SafeResponse } from '../net/safe-request.ts';

export const AVATAR_FETCH_POLICY = {
  timeoutMs: 5_000,
  maxRedirects: 3,
  followStatuses: [301, 302, 303, 307, 308] as readonly number[],
} as const;

/** Sent with every avatar request: says nothing about the user or the server. */
export const AVATAR_USER_AGENT = 'Mozilla/5.0 (compatible)';

/** `busy`: refused by the service's per-host queue cap (limits.ts) before any request. */
export type AvatarFetchResult = SafeResponse | { ok: false; code: 'busy' };

export interface AvatarFetchOptions {
  /** Injected for tests; defaults to the system resolver (all A and AAAA addresses). */
  resolve?: Resolver;
  /** Injected for tests (a socket to a local server); defaults to TLS on the pinned address. */
  dial?: Dialer;
  timeoutMs?: number;
}

export interface AvatarFetchLimits {
  maxBytes: number;
  accept: string;
  /** `prefix`: keep the first `maxBytes` of a longer body instead of refusing it. */
  bodyMode?: 'read' | 'prefix';
  /**
   * An extra rule for every hop's URL, after the SSRF rules (website icons: the same org
   * domain). A hop it refuses fails the request with `invalid_url`.
   */
  allowUrl?: (url: URL) => boolean;
}

export type AvatarFetcher = (url: string, limits: AvatarFetchLimits) => Promise<AvatarFetchResult>;

/** A fetcher bound to a resolver and dialer (the defaults go to the network). */
export function createAvatarFetcher(options: AvatarFetchOptions = {}): AvatarFetcher {
  return (target, limits) => {
    const allow = limits.allowUrl;
    return safeRequest(target, {
      method: 'GET',
      headers: { accept: limits.accept, 'user-agent': AVATAR_USER_AGENT },
      followStatuses: AVATAR_FETCH_POLICY.followStatuses,
      maxRedirects: AVATAR_FETCH_POLICY.maxRedirects,
      maxBodyBytes: limits.maxBytes,
      bodyMode: limits.bodyMode ?? 'read',
      timeoutMs: options.timeoutMs ?? AVATAR_FETCH_POLICY.timeoutMs,
      ...(allow
        ? {
            checkUrl: (raw: string) => {
              const checked = checkTargetUrl(raw);
              if (!checked.ok) return checked;
              return allow(checked.url)
                ? checked
                : { ok: false as const, reason: 'invalid_url' as const };
            },
          }
        : {}),
      ...(options.resolve ? { resolve: options.resolve } : {}),
      ...(options.dial ? { dial: options.dial } : {}),
    });
  };
}
