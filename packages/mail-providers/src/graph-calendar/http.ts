// SPDX-License-Identifier: AGPL-3.0-only

// Microsoft Graph REST client for calendar calls: bearer auth, the `Prefer` headers every
// calendar request carries, retries with jittered backoff for network failures and 5xx on reads,
// and Graph's throttling rules.
//
// Every request sends `Prefer: IdType="ImmutableId"` (ids survive moves between calendars) and
// `Prefer: outlook.timezone="UTC"` (times come back as UTC wall clocks; the event's own zone is
// kept from `originalStartTimeZone`); listings add `odata.maxpagesize`.
//
// Throttling is 429, 503 or 504 (as the Graph mail client). Outlook limits apply per app and mailbox across
// mail and calendar (4 requests in flight, 10,000 per 10 minutes); a refusal whose message names
// `MailboxConcurrency` is a concurrency throttle (the shared request gate narrows), any other a
// rate throttle (the mailbox bucket waits). By default a throttle surfaces at once as
// `rate_limited` with Graph's own Retry-After. Error messages carry the endpoint name, status and
// an identifier-shaped Graph code only, never URLs, ids or response bodies.
import { ProviderError } from '../adapter.ts';
import type { CredentialSource, ProviderRefusal } from '../adapter.ts';
import { CalendarScopeError } from '../calendar/errors.ts';
import type { GateKind, RequestGate } from '../gate.ts';
import { parseRetryAfter } from '../gmail/http.ts';
import { GRAPH_BASE_URL, IMMUTABLE_ID_PREFER, isSyncStateError } from '../graph/client.ts';
import type { GraphErrorBody } from './types.ts';

export const DEFAULT_GRAPH_CALENDAR_BASE_URL = GRAPH_BASE_URL;
/** Times come back as UTC wall clocks; the event's own zone stays in `originalStartTimeZone`. */
export const UTC_TIMEZONE_PREFER = 'outlook.timezone="UTC"';
export const maxPageSizePrefer = (size: number): string => `odata.maxpagesize=${size}`;

export type GraphQueryValue = string | number | boolean | undefined | null;
export type GraphHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface GraphCalendarRetryPolicy {
  /** Total attempts for network failures and 5xx, including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** A Retry-After longer than this is surfaced as `rate_limited` at once. */
  maxRetryAfterMs: number;
  /** Attempts for a throttled request, including the first. 1 surfaces throttling at once. */
  rateLimitAttempts: number;
}

export const DEFAULT_GRAPH_CALENDAR_RETRY: GraphCalendarRetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  maxRetryAfterMs: 60_000,
  rateLimitAttempts: 1,
};

export interface GraphCalendarHttpOptions {
  baseUrl: string;
  credentials: Extract<CredentialSource, { kind: 'oauth' }>;
  fetch: typeof globalThis.fetch;
  signal: AbortSignal | undefined;
  retry: GraphCalendarRetryPolicy;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random: () => number;
  /** Told about every throttled response (also those retried inside the call). */
  onRateLimited?: (retryAfterMs: number | null, refusal: ProviderRefusal) => void;
  /** Awaited before every HTTP request (retries included): the mailbox bucket. */
  beforeRequest?: () => Promise<void>;
  /** The mailbox's request gate, shared with the Graph mail adapter. */
  gate?: RequestGate;
  gateKind?: GateKind;
  /** Longest one request may take before it is abandoned. Default 60 s. */
  requestTimeoutMs?: number;
}

export interface GraphRequestOptions {
  query?: Record<string, GraphQueryValue>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Extra `Prefer` values beside the immutable-id and UTC ones. */
  prefer?: string[];
  /** Statuses returned to the caller instead of thrown (404, 409, 412…). */
  accept?: readonly number[];
  /** A 403 here means the grant lacks calendar access (`CalendarScopeError`). */
  scopeRefusal?: boolean;
}

export interface GraphResponse<T> {
  status: number;
  /** Parsed JSON, or null for an empty body (202, 204). */
  body: T | null;
  /** For an accepted failure: what Graph said. */
  refusal?: ProviderRefusal;
}

const identifier = (value: unknown): string =>
  typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : '';

/** What Graph said when it refused a request: identifiers and numbers only. */
export function graphRefusalOf(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
): ProviderRefusal {
  const error = (body as GraphErrorBody | null)?.error;
  const reason = identifier(error?.innerError?.code) || identifier(error?.code);
  const retryAfterMs = parseRetryAfter(retryAfterHeader);
  const message = typeof error?.message === 'string' ? error.message : '';
  // As the Graph mail client: 429, 503 and 504 are throttling (Graph sheds load with them).
  const throttle =
    status === 429 || status === 503 || status === 504
      ? /MailboxConcurrency/i.test(message)
        ? ('concurrency' as const)
        : ('rate' as const)
      : undefined;
  return {
    status,
    ...(reason ? { reason } : {}),
    ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    ...(throttle ? { throttle } : {}),
  };
}

export class GraphCalendarHttp {
  readonly #options: GraphCalendarHttpOptions;
  readonly #base: string;

  constructor(options: GraphCalendarHttpOptions) {
    this.#options = options;
    this.#base = options.baseUrl.replace(/\/+$/, '');
  }

  /** A path (`/me/...`) with its query, or a Graph-issued absolute link (next or delta link). */
  url(pathOrUrl: string, query: Record<string, GraphQueryValue> = {}): string {
    let url: URL;
    if (/^https?:\/\//i.test(pathOrUrl)) {
      url = new URL(pathOrUrl);
      // Only ever send the bearer token back to the configured Graph host and version.
      if (url.origin !== new URL(this.#base).origin || !url.href.startsWith(`${this.#base}/`)) {
        throw new ProviderError('provider', 'Graph calendar: refusing a link to another host');
      }
    } else {
      url = new URL(`${this.#base}${pathOrUrl}`);
    }
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  #backoff(attempt: number): number {
    const { baseDelayMs, maxDelayMs } = this.#options.retry;
    const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    return Math.round(ceiling / 2 + (this.#options.random() * ceiling) / 2);
  }

  /**
   * One request with auth, retries and error mapping. `name` stands for the endpoint in error
   * messages (`events.patch`), so no id or query string reaches them.
   */
  async request<T>(
    method: GraphHttpMethod,
    pathOrUrl: string,
    name: string,
    {
      query = {},
      body,
      headers: extra,
      prefer = [],
      accept = [],
      scopeRefusal = false,
    }: GraphRequestOptions = {},
  ): Promise<GraphResponse<T>> {
    const { retry, signal } = this.#options;
    const url = this.url(pathOrUrl, query);
    const preferHeader = [IMMUTABLE_ID_PREFER, UTC_TIMEZONE_PREFER, ...prefer].join(', ');
    let refreshedAuth = false;
    let throttles = 0;
    for (let attempt = 1; ; attempt += 1) {
      signal?.throwIfAborted();
      await this.#options.beforeRequest?.();
      const token = await this.#options.credentials.getAccessToken();
      const release = await this.#options.gate?.acquire(
        this.#options.gateKind ?? 'read',
        1,
        signal,
      );
      const timeout = AbortSignal.timeout(this.#options.requestTimeoutMs ?? 60_000);
      let response: Response;
      try {
        response = await this.#options.fetch(url, {
          method,
          headers: {
            ...extra,
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            prefer: preferHeader,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        release?.();
        if (signal?.aborted) throw error;
        if (attempt >= retry.maxAttempts) {
          throw new ProviderError('network', `Graph calendar ${name}: network error`);
        }
        await this.#options.sleep(this.#backoff(attempt), signal);
        continue;
      }
      release?.();

      const status = response.status;
      if (response.ok) {
        const text = await response.text();
        // Only 202 (accept, decline, cancel) and 204 (delete) may be empty; any other success
        // without valid JSON is a provider fault, never taken for an answer.
        if (!text) {
          if (status === 202 || status === 204) return { status, body: null };
          throw new ProviderError('provider', `Graph calendar ${name}: ${status} empty body`);
        }
        try {
          return { status, body: JSON.parse(text) as T };
        } catch {
          throw new ProviderError('provider', `Graph calendar ${name}: ${status} invalid JSON`);
        }
      }
      const errorBody: unknown = await response.json().catch(() => ({}));
      const refusal = graphRefusalOf(status, errorBody, response.headers.get('retry-after'));
      const reason = refusal.reason ?? '';
      const label = `Graph calendar ${name}: ${status}${reason ? ` ${reason}` : ''}`;

      if (status === 401) {
        // One retry with a freshly requested token covers an expiry between fetch and use.
        if (!refreshedAuth) {
          refreshedAuth = true;
          continue;
        }
        throw new ProviderError('auth_expired', `Graph calendar ${name}: 401`);
      }
      if (refusal.throttle) {
        throttles += 1;
        const retryAfter = refusal.retryAfterMs ?? null;
        if (refusal.throttle === 'concurrency') this.#options.gate?.refused();
        this.#options.onRateLimited?.(retryAfter, refusal);
        const tooLong = retryAfter !== null && retryAfter > retry.maxRetryAfterMs;
        if (throttles >= retry.rateLimitAttempts || tooLong) {
          throw new ProviderError('rate_limited', label, retryAfter, refusal);
        }
        await this.#options.sleep(retryAfter ?? this.#backoff(throttles), signal);
        continue;
      }
      if (accept.includes(status)) return { status, body: errorBody as T, refusal };
      if (isSyncStateError(status, reason || null)) {
        throw new ProviderError('cursor_expired', label, null, refusal);
      }
      if (status >= 500) {
        if (attempt >= retry.maxAttempts) {
          throw new ProviderError('provider', label, this.#backoff(attempt), refusal);
        }
        await this.#options.sleep(this.#backoff(attempt), signal);
        continue;
      }
      if (status === 403 && scopeRefusal) throw new CalendarScopeError(label, refusal);
      if (status === 404) throw new ProviderError('not_found', label, null, refusal);
      if (status >= 400 && status < 500) {
        throw new ProviderError('invalid_request', label, null, refusal);
      }
      throw new ProviderError('provider', label, null, refusal);
    }
  }
}
