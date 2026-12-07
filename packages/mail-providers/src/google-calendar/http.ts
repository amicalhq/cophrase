// SPDX-License-Identifier: AGPL-3.0-only

// Minimal Google Calendar REST client: bearer auth, JSON bodies, `If-Match`, retries with
// jittered backoff for network failures and 5xx, and the throttling rules of the calendar API.
//
// Throttling is 429 or 403 with reason `rateLimitExceeded`, `userRateLimitExceeded`,
// `quotaExceeded` or `dailyLimitExceeded` (domain `usageLimits`); every other 403 is permanent (`invalid_request`), except
// the scope refusals, which are `auth_revoked`. By default a throttle surfaces at once as
// `rate_limited` with Google's own Retry-After, so the caller's bucket paces the calendar lane.
// Error messages carry the endpoint name, status and an identifier-shaped reason only, never
// query strings, ids or response bodies (they can quote event content).
import { ProviderError } from '../adapter.ts';
import type { CredentialSource, ProviderRefusal } from '../adapter.ts';
import type { GateKind, RequestGate } from '../gate.ts';
import { parseRetryAfter } from '../gmail/http.ts';
import type { GoogleErrorBody } from './types.ts';

export const DEFAULT_GOOGLE_CALENDAR_BASE_URL = 'https://www.googleapis.com/calendar/v3/';

export type CalendarQueryValue = string | number | boolean | undefined | null | readonly string[];

export type CalendarHttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface CalendarRetryPolicy {
  /** Total attempts for network failures and 5xx, including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** A Retry-After longer than this is surfaced as `rate_limited` at once. */
  maxRetryAfterMs: number;
  /** Attempts for a throttled request, including the first. 1 surfaces throttling at once. */
  rateLimitAttempts: number;
}

export const DEFAULT_CALENDAR_RETRY: CalendarRetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  maxRetryAfterMs: 60_000,
  rateLimitAttempts: 1,
};

export const THROTTLE_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'dailyLimitExceeded',
]);
const SCOPE_REASONS = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT']);

// Moved to `calendar/errors.ts` (shared with the Graph adapter); re-exported for existing callers.
export { CalendarScopeError, isCalendarScopeError } from '../calendar/errors.ts';
import { CalendarScopeError } from '../calendar/errors.ts';

export interface CalendarHttpOptions {
  baseUrl: string;
  credentials: Extract<CredentialSource, { kind: 'oauth' }>;
  fetch: typeof globalThis.fetch;
  signal: AbortSignal | undefined;
  retry: CalendarRetryPolicy;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random: () => number;
  /** Told about every throttled response (also those retried inside the call). */
  onRateLimited?: (retryAfterMs: number | null, refusal: ProviderRefusal) => void;
  /** Awaited before every HTTP request (retries included): the caller's rate limiter. */
  beforeRequest?: () => Promise<void>;
  gate?: RequestGate;
  gateKind?: GateKind;
  /** Longest one request may take before it is abandoned. Default 60 s. */
  requestTimeoutMs?: number;
}

export interface CalendarRequestOptions {
  query?: Record<string, CalendarQueryValue>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Statuses returned to the caller instead of thrown (409, 412, 404, 410…). */
  accept?: readonly number[];
}

export interface CalendarResponse<T> {
  status: number;
  /** Parsed JSON, or null for an empty body. */
  body: T | null;
  /** For an accepted failure: what Google said. */
  refusal?: ProviderRefusal;
}

const identifier = (value: unknown): string =>
  typeof value === 'string' && /^[A-Za-z_]{1,64}$/.test(value) ? value : '';

/** What Google said when it refused a request: identifiers and numbers only. */
export function calendarRefusalOf(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
): ProviderRefusal {
  const error = (body as GoogleErrorBody | null)?.error;
  const reason = identifier(error?.errors?.[0]?.reason);
  const apiStatus = identifier(error?.status);
  const retryAfterMs = parseRetryAfter(retryAfterHeader);
  const throttled = status === 429 || (status === 403 && THROTTLE_REASONS.has(reason));
  return {
    status,
    ...(reason ? { reason } : {}),
    ...(apiStatus ? { apiStatus } : {}),
    ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    ...(throttled ? { throttle: 'rate' as const } : {}),
  };
}

export class GoogleCalendarHttp {
  readonly #options: CalendarHttpOptions;

  constructor(options: CalendarHttpOptions) {
    this.#options = options;
  }

  url(path: string, query: Record<string, CalendarQueryValue> = {}): string {
    const url = new URL(path, this.#options.baseUrl);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (typeof value === 'object') for (const item of value) url.searchParams.append(key, item);
      else url.searchParams.set(key, String(value));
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
    method: CalendarHttpMethod,
    path: string,
    name: string,
    { query = {}, body, headers: extra, accept = [] }: CalendarRequestOptions = {},
  ): Promise<CalendarResponse<T>> {
    const { retry, signal } = this.#options;
    const url = this.url(path, query);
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
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...extra,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        release?.();
        if (signal?.aborted) throw error;
        if (attempt >= retry.maxAttempts) {
          throw new ProviderError('network', `Google Calendar ${name}: network error`);
        }
        await this.#options.sleep(this.#backoff(attempt), signal);
        continue;
      }
      release?.();

      const status = response.status;
      if (response.ok) {
        const text = await response.text();
        // Only a 204 (a delete) may be empty; anything else without valid JSON is a provider fault.
        if (!text) {
          if (status === 204) return { status, body: null };
          throw new ProviderError('provider', `Google Calendar ${name}: ${status} empty body`);
        }
        try {
          return { status, body: JSON.parse(text) as T };
        } catch {
          throw new ProviderError('provider', `Google Calendar ${name}: ${status} invalid JSON`);
        }
      }
      const errorBody: unknown = await response.json().catch(() => ({}));
      const refusal = calendarRefusalOf(status, errorBody, response.headers.get('retry-after'));
      const reason = refusal.reason ?? '';
      const label = `Google Calendar ${name}: ${status}${reason ? ` ${reason}` : ''}`;

      if (status === 401) {
        // One retry with a freshly requested token covers an expiry between fetch and use.
        if (!refreshedAuth) {
          refreshedAuth = true;
          continue;
        }
        throw new ProviderError('auth_expired', `Google Calendar ${name}: 401`);
      }
      if (refusal.throttle) {
        throttles += 1;
        const retryAfter = refusal.retryAfterMs ?? null;
        this.#options.onRateLimited?.(retryAfter, refusal);
        const tooLong = retryAfter !== null && retryAfter > retry.maxRetryAfterMs;
        if (throttles >= retry.rateLimitAttempts || tooLong) {
          throw new ProviderError('rate_limited', label, retryAfter, refusal);
        }
        await this.#options.sleep(retryAfter ?? this.#backoff(throttles), signal);
        continue;
      }
      if (accept.includes(status)) return { status, body: errorBody as T, refusal };
      if (status >= 500) {
        if (attempt >= retry.maxAttempts) {
          throw new ProviderError('provider', label, this.#backoff(attempt), refusal);
        }
        await this.#options.sleep(refusal.retryAfterMs ?? this.#backoff(attempt), signal);
        continue;
      }
      if (status === 403 && SCOPE_REASONS.has(reason)) {
        throw new CalendarScopeError(label, refusal);
      }
      if (status === 410 && (reason === 'fullSyncRequired' || reason === 'updatedMinTooLongAgo')) {
        throw new ProviderError('cursor_expired', label, null, refusal);
      }
      if (status === 404 || status === 410) {
        throw new ProviderError('not_found', label, null, refusal);
      }
      if (status === 400 || status === 403 || status === 409 || status === 412) {
        throw new ProviderError('invalid_request', label, null, refusal);
      }
      throw new ProviderError('provider', label, null, refusal);
    }
  }
}
