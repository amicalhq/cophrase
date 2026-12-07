// SPDX-License-Identifier: AGPL-3.0-only

// Minimal Gmail REST client: bearer auth, JSON GET and POST, the multipart HTTP batch endpoint,
// retries with jittered backoff and Retry-After.
// Error messages carry the endpoint name and status only, never query strings (search terms) or
// response bodies (they can quote message content).
import { ProviderError } from '../adapter.ts';
import type { CredentialSource, ProviderRefusal } from '../adapter.ts';
import { GMAIL_HTTP_BATCH_LIMIT } from '../scopes.ts';
import type { GateKind, RequestGate } from '../gate.ts';
import { gmailQuotaUnits, gmailRequestPath } from './quota.ts';
import type { GmailErrorBody } from './types.ts';

export const DEFAULT_GMAIL_BASE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/';

export type QueryValue = string | number | boolean | undefined | null | readonly string[];

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Options of one request (see `GmailHttp.request`). */
export interface SendOptions {
  allowNotFound?: boolean;
  body?: string | Uint8Array;
  contentType?: string;
  /** Requests the provider counts (HTTP batch parts). */
  weight?: number;
  /** Quota units the request costs (an HTTP batch: its parts'); default from the URL. */
  units?: number;
  headers?: Record<string, string>;
  /** Overrides the client's per-request timeout (large uploads). */
  timeoutMs?: number;
  /** Statuses returned to the caller as they are (a resumable upload's 308). */
  accept?: (status: number) => boolean;
  /**
   * Maps a failed response before the default mapping (not a 401, which always refreshes the
   * token once): return an error to throw, or undefined for the default. The body is read only
   * here and never kept.
   */
  mapError?: (status: number, body: unknown, refusal: ProviderRefusal) => ProviderError | undefined;
}

export interface RetryPolicy {
  /** Total attempts per request, including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** A Retry-After longer than this is surfaced as `rate_limited` at once instead of waited out. */
  maxRetryAfterMs: number;
  /**
   * Attempts for a rate-limited request (429, or 403 rate-limit reasons), including the first;
   * defaults to `maxAttempts`. 1 surfaces a throttle at once as `rate_limited`, so the caller's
   * own pacing decides (writes use that: waiting inside the call hid throttling for seconds).
   */
  rateLimitAttempts?: number;
}

export const DEFAULT_RETRY: RetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  maxRetryAfterMs: 60_000,
};

export interface GmailHttpOptions {
  baseUrl: string;
  credentials: Extract<CredentialSource, { kind: 'oauth' }>;
  fetch: typeof globalThis.fetch;
  signal: AbortSignal | undefined;
  retry: RetryPolicy;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random: () => number;
  /**
   * Told about every rate-limited response, also those retried inside the call (not about
   * concurrency refusals: those narrow the gate instead of slowing the request rate).
   */
  onRateLimited?: (retryAfterMs: number | null) => void;
  /** Slots per request in flight, shared by a mailbox's reads and writes. */
  gate?: RequestGate;
  /** Which of the gate's lanes this client's requests take. Default `read`. */
  gateKind?: GateKind;
  /**
   * Longest one request may take before it is abandoned (and retried as a network failure), so
   * a stalled connection cannot hold a gate slot. Default 60 s.
   */
  requestTimeoutMs?: number;
  /**
   * Awaited before every HTTP request (retries included), so a caller's rate limiter paces
   * single requests, not just whole calls (a listing fans out into many `messages.get`).
   */
  beforeRequest?: (units: number) => Promise<void>;
  /**
   * Told about every request sent (retries included) with the quota units it costs, for a
   * caller's ledger of the provider's per-minute quota (clients without `beforeRequest`).
   */
  onRequest?: (units: number) => void;
  /** Told about every rate refusal (with what Gmail said), on any client. */
  onRefusal?: (refusal: ProviderRefusal) => void;
}

const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);
const SCOPE_REASONS = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT']);

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Parses `Retry-After` (delta seconds or an HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function endpointName(path: string): string {
  // `messages/18c…/attachments/ANG…` → `messages/:id/attachments/:id`
  const [first, ...rest] = path.split('/');
  return [first, ...rest.map((segment, i) => (i % 2 === 0 ? ':id' : segment))].join('/');
}

const identifier = (value: unknown): string =>
  typeof value === 'string' && /^[A-Za-z_]{1,64}$/.test(value) ? value : '';

/** Only an identifier-shaped reason reaches error messages, never free provider text. */
function reasonOf(body: unknown): string {
  const error = (body as GmailErrorBody | null)?.error;
  return identifier(error?.errors?.[0]?.reason ?? error?.status ?? '');
}

/**
 * Gmail answers both its per-user rate limit and its concurrent-request limit with
 * `rateLimitExceeded`; only the message tells them apart ("Too many concurrent requests for
 * user"). The message is matched here and never kept.
 */
function isConcurrencyRefusal(body: unknown): boolean {
  const error = (body as GmailErrorBody | null)?.error;
  const messages = [error?.message, ...(error?.errors ?? []).map((e) => e.message)];
  return messages.some((m) => typeof m === 'string' && /concurrent/i.test(m));
}

/**
 * A retry time Gmail named in a throttle's message ("User-rate limit exceeded.  Retry after
 * 2026-01-01T00:00:15.000Z"), in milliseconds from `now`. Only the date is taken.
 */
export function retryAfterInMessage(body: unknown, now = Date.now()): number | null {
  const error = (body as GmailErrorBody | null)?.error;
  const messages = [error?.message, ...(error?.errors ?? []).map((e) => e.message)];
  for (const message of messages) {
    if (typeof message !== 'string') continue;
    const match = /retry after (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i.exec(message);
    const at = match ? Date.parse(match[1]!) : Number.NaN;
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }
  return null;
}

/**
 * The quota limit an `ErrorInfo` detail names (`quota_limit`), when identifier-shaped, and its
 * value (`quota_limit_value`) when numeric.
 */
function quotaLimitOf(body: unknown): { name: string; value: number | null } {
  const details = (body as GmailErrorBody | null)?.error?.details ?? [];
  for (const detail of details) {
    const limit = detail?.metadata?.quota_limit;
    if (typeof limit === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(limit)) {
      const raw = detail?.metadata?.quota_limit_value;
      const value = typeof raw === 'string' && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
      return { name: limit, value };
    }
  }
  return { name: '', value: null };
}

/** What Gmail said when it refused a request: identifiers and numbers only. */
export function refusalOf(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
): ProviderRefusal {
  const error = (body as GmailErrorBody | null)?.error;
  const reason = identifier(error?.errors?.[0]?.reason);
  const apiStatus = identifier(error?.status);
  const rateLimited = status === 429 || (status === 403 && RATE_LIMIT_REASONS.has(reason));
  const fromHeader = parseRetryAfter(retryAfterHeader);
  // Without the header, a throttle's message may name the time Gmail lets the user back in.
  const fromMessage = fromHeader === null && rateLimited ? retryAfterInMessage(body) : null;
  const retryAfterMs = fromHeader ?? fromMessage;
  const quotaLimit = quotaLimitOf(body);
  return {
    status,
    ...(reason ? { reason } : {}),
    ...(apiStatus ? { apiStatus } : {}),
    ...(retryAfterMs !== null
      ? { retryAfterMs, retryAfterFrom: fromHeader !== null ? 'header' : 'message' }
      : {}),
    ...(quotaLimit.name ? { quotaLimit: quotaLimit.name } : {}),
    ...(quotaLimit.value !== null ? { quotaLimitValue: quotaLimit.value } : {}),
    ...(rateLimited ? { throttle: isConcurrencyRefusal(body) ? 'concurrency' : 'rate' } : {}),
  };
}

/** One call inside an HTTP batch. `path` is relative to the base URL, like `get`'s. */
export interface BatchCall {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
}

export interface BatchPartResult {
  status: number;
  /** Parsed JSON body, or null when the part had none. */
  body: unknown;
  /** Gmail's error reason when identifier-shaped, else `''`. */
  reason: string;
  /** For a failed part: what Gmail said (status, reason, Retry-After, throttle kind). */
  refusal?: ProviderRefusal;
}

interface ParsedPart {
  status: number;
  body: unknown;
  retryAfter: string | null;
}

/** Splits a `multipart/mixed` batch response into its parts by `Content-ID` index. */
export function parseBatchResponse(contentType: string, text: string): Map<number, ParsedPart> {
  const parts = new Map<number, ParsedPart>();
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType)?.[1];
  if (!boundary) return parts;
  for (const chunk of text.split(`--${boundary}`)) {
    const trimmed = chunk.replace(/^\r?\n/, '');
    if (!trimmed || trimmed.startsWith('--')) continue;
    const [outerHead = '', ...rest] = trimmed.split(/\r?\n\r?\n/);
    const index = /content-id:\s*<response-item-(\d+)>/i.exec(outerHead)?.[1];
    if (index === undefined) continue;
    const inner = rest.join('\r\n\r\n');
    const [innerHead = '', ...bodyParts] = inner.split(/\r?\n\r?\n/);
    const status = Number(/^HTTP\/[\d.]+\s+(\d{3})/.exec(innerHead)?.[1] ?? 0);
    const retryAfter = /^retry-after:\s*(.+)$/im.exec(innerHead)?.[1]?.trim() ?? null;
    const raw = bodyParts.join('\r\n\r\n').trim();
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
    }
    if (status) parts.set(Number(index), { status, body, retryAfter });
  }
  return parts;
}

export class GmailHttp {
  readonly #options: GmailHttpOptions;
  #boundaryCounter = 0;

  constructor(options: GmailHttpOptions) {
    this.#options = options;
  }

  #url(path: string, query: Record<string, QueryValue>): string {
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
    // Equal jitter: never zero, never more than the ceiling.
    return Math.round(ceiling / 2 + (this.#options.random() * ceiling) / 2);
  }

  /** GET a JSON resource. With `allowNotFound`, a 404 resolves to null instead of throwing. */
  async get<T>(
    path: string,
    query: Record<string, QueryValue> = {},
    { allowNotFound = false }: { allowNotFound?: boolean } = {},
  ): Promise<T | null> {
    const response = await this.#send('GET', this.#url(path, query), endpointName(path), {
      allowNotFound,
    });
    return response ? ((await response.json()) as T) : null;
  }

  /**
   * POST a JSON body. Resolves to the parsed response, null for an empty one (204), or the
   * thrown `ProviderError` mapping of the failure. Writes are set-state, so the retries on
   * network errors, 5xx and rate limits are safe.
   */
  async post<T>(path: string, body: unknown): Promise<T | null> {
    const response = await this.#send('POST', this.#url(path, {}), endpointName(path), {
      body: JSON.stringify(body),
      contentType: 'application/json',
    });
    const text = (await response?.text()) ?? '';
    return text ? (JSON.parse(text) as T) : null;
  }

  /** The HTTP batch endpoint (`/batch/gmail/v1` on the API host). */
  #batchUrl(): string {
    return new URL('/batch/gmail/v1', this.#options.baseUrl).toString();
  }

  /** Path of `path` below the base URL, as a batch part's request line wants it. */
  #partPath(path: string): string {
    return new URL(path, this.#options.baseUrl).pathname;
  }

  /**
   * Sends calls through Gmail's HTTP batch endpoint (multipart/mixed) and returns one result per
   * call, in order. Gmail runs a batch's parts in parallel and counts each against its
   * concurrent-request limit, so with a gate the calls go in chunks of at most the gate's slots
   * for this client, one chunk at a time, and a chunk with concurrency-refused parts shrinks the
   * following ones to what Gmail accepted. Parts refused for concurrency are retried (not a rate
   * signal, so `rateLimitAttempts` does not apply), as are parts that fail with a rate limit (up
   * to `rateLimitAttempts`) or 5xx; other part failures are returned for the caller to map. A
   * 401 in any part throws `auth_expired` and a scope refusal throws `auth_revoked`, as for a
   * single call.
   */
  async batch(calls: BatchCall[]): Promise<BatchPartResult[]> {
    const { gate, retry: policy } = this.#options;
    const results = new Array<BatchPartResult>(calls.length);
    const queue = calls.map((call, index) => ({ index, call, attempts: 0 }));
    let chunkSize = Math.min(
      GMAIL_HTTP_BATCH_LIMIT,
      gate ? gate.slots(this.#options.gateKind ?? 'read') : GMAIL_HTTP_BATCH_LIMIT,
    );
    while (queue.length > 0) {
      const chunk = queue.splice(0, chunkSize);
      for (const item of chunk) item.attempts += 1;
      const boundary = `batch_${this.#boundaryCounter++}_${Math.round(this.#options.random() * 1e9)}`;
      const parts = chunk.map(({ index, call }) => {
        const url = new URL(this.#url(call.path, call.query ?? {}));
        const lines = [
          `--${boundary}`,
          'Content-Type: application/http',
          `Content-ID: <item-${index}>`,
          '',
          `${call.method} ${this.#partPath(call.path)}${url.search} HTTP/1.1`,
        ];
        if (call.body !== undefined) {
          const json = JSON.stringify(call.body);
          lines.push('Content-Type: application/json', '', json);
        } else {
          lines.push('');
        }
        return lines.join('\r\n');
      });
      // Every part counts against the concurrent-request limit.
      const response = await this.#send('POST', this.#batchUrl(), 'batch', {
        body: `${parts.join('\r\n')}\r\n--${boundary}--\r\n`,
        contentType: `multipart/mixed; boundary=${boundary}`,
        weight: chunk.length,
        // Each part is charged as its own request; the envelope costs nothing.
        units: chunk.reduce(
          (sum, { call }) => sum + gmailQuotaUnits(call.method, gmailRequestPath(call.path)),
          0,
        ),
      });
      const parsed = parseBatchResponse(
        response?.headers.get('content-type') ?? '',
        (await response?.text()) ?? '',
      );
      const retry: typeof chunk = [];
      let retryAfter: number | null = null;
      /** The refusal behind the longest Retry-After (for a wait too long to take). */
      let retryRefusal: ProviderRefusal | undefined;
      let concurrencyRefused = 0;
      for (const item of chunk) {
        const part = parsed.get(item.index);
        if (!part) {
          // A part missing from the response is retried like a failed one.
          if (item.attempts < policy.maxAttempts) retry.push(item);
          else results[item.index] = { status: 503, body: null, reason: '' };
          continue;
        }
        const reason = reasonOf(part.body);
        const name = endpointName(item.call.path);
        if (part.status === 401) throw new ProviderError('auth_expired', `Gmail ${name}: 401`);
        if (part.status === 403 && SCOPE_REASONS.has(reason)) {
          throw new ProviderError('auth_revoked', `Gmail ${name}: 403 ${reason}`);
        }
        const refusal =
          part.status >= 400 ? refusalOf(part.status, part.body, part.retryAfter) : undefined;
        if (refusal?.throttle === 'concurrency') {
          concurrencyRefused += 1;
          gate?.refused();
        } else if (refusal?.throttle === 'rate') {
          this.#options.onRateLimited?.(refusal.retryAfterMs ?? null);
          this.#options.onRefusal?.(refusal);
        }
        if (refusal?.throttle || part.status >= 500) {
          if (refusal?.retryAfterMs !== undefined && refusal.retryAfterMs >= (retryAfter ?? 0)) {
            retryAfter = refusal.retryAfterMs;
            retryRefusal = refusal;
          }
          const limit =
            refusal?.throttle === 'rate'
              ? (policy.rateLimitAttempts ?? policy.maxAttempts)
              : policy.maxAttempts;
          if (item.attempts < limit) {
            retry.push(item);
            continue;
          }
        }
        results[item.index] = {
          status: part.status,
          body: part.body,
          reason,
          ...(refusal ? { refusal } : {}),
        };
      }
      if (concurrencyRefused > 0) {
        chunkSize = Math.max(1, Math.min(chunkSize, chunk.length - concurrencyRefused));
      }
      if (retry.length === 0) continue;
      const attempt = Math.max(...retry.map((item) => item.attempts));
      const delay = retryAfter ?? this.#backoff(attempt);
      if (delay > policy.maxRetryAfterMs) {
        // Named after what the parts said (a rate refusal, or a 5xx with a long Retry-After).
        throw new ProviderError(
          retryRefusal?.throttle ? 'rate_limited' : 'provider',
          `Gmail batch: ${retryRefusal?.status ?? 503}`,
          delay,
          retryRefusal,
        );
      }
      await this.#options.sleep(delay, this.#options.signal);
      // Retried parts go first, in order.
      queue.unshift(...retry);
    }
    return results;
  }

  /** One request with auth, retries and error mapping. Null only for an allowed 404. */
  async #send(
    method: HttpMethod,
    url: string,
    name: string,
    {
      allowNotFound = false,
      body,
      contentType,
      weight = 1,
      headers: extraHeaders,
      timeoutMs,
      accept,
      mapError,
      units = gmailQuotaUnits(method, gmailRequestPath(url)),
    }: SendOptions,
  ): Promise<Response | null> {
    const { retry, signal } = this.#options;
    let refreshedAuth = false;
    for (let attempt = 1; ; attempt += 1) {
      signal?.throwIfAborted();
      // Every attempt is a request Gmail charges for (a refused one too, as far as we know).
      if (this.#options.beforeRequest) await this.#options.beforeRequest(units);
      else this.#options.onRequest?.(units);
      const token = await this.#options.credentials.getAccessToken();
      let response: Response;
      // A slot per request in flight; held until the response arrives, not across retry waits.
      const release = await this.#options.gate?.acquire(
        this.#options.gateKind ?? 'read',
        weight,
        signal,
      );
      // A stalled request is abandoned (and retried as a network failure), freeing its slot.
      const timeout = AbortSignal.timeout(timeoutMs ?? this.#options.requestTimeoutMs ?? 60_000);
      try {
        response = await this.#options.fetch(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(contentType ? { 'content-type': contentType } : {}),
            ...extraHeaders,
          },
          ...(body !== undefined
            ? {
                // A view with a plain ArrayBuffer type, not a copy of the upload.
                body:
                  typeof body === 'string'
                    ? body
                    : new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength),
              }
            : {}),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        release?.();
        if (signal?.aborted) throw error;
        if (attempt >= retry.maxAttempts) {
          throw new ProviderError('network', `Gmail ${name}: network error`);
        }
        await this.#options.sleep(this.#backoff(attempt), signal);
        continue;
      }
      release?.();

      if (response.ok || accept?.(response.status)) return response;

      const status = response.status;
      const errorBody: unknown = await response.json().catch(() => ({}));
      const reason = reasonOf(errorBody);
      const refusal = refusalOf(status, errorBody, response.headers.get('retry-after'));

      if (status === 404 && allowNotFound) return null;
      const mapped = status === 401 ? undefined : mapError?.(status, errorBody, refusal);
      if (mapped) throw mapped;
      if (status === 401) {
        // One retry with a freshly requested token covers an expiry between fetch and use.
        if (!refreshedAuth) {
          refreshedAuth = true;
          continue;
        }
        throw new ProviderError('auth_expired', `Gmail ${name}: 401`);
      }
      const rateLimited = refusal.throttle !== undefined;
      if (rateLimited || status >= 500) {
        const retryAfter = refusal.retryAfterMs ?? null;
        if (refusal.throttle === 'concurrency') this.#options.gate?.refused();
        else if (rateLimited) {
          this.#options.onRateLimited?.(retryAfter);
          this.#options.onRefusal?.(refusal);
        }
        const tooLong = retryAfter !== null && retryAfter > retry.maxRetryAfterMs;
        const delay = retryAfter ?? this.#backoff(attempt);
        const limit = rateLimited
          ? (retry.rateLimitAttempts ?? retry.maxAttempts)
          : retry.maxAttempts;
        if (attempt >= limit || tooLong) {
          // A throttle carries only Gmail's own Retry-After: the caller paces the rest.
          throw rateLimited
            ? new ProviderError('rate_limited', `Gmail ${name}: ${status}`, retryAfter, refusal)
            : new ProviderError('provider', `Gmail ${name}: ${status}`, delay, refusal);
        }
        await this.#options.sleep(delay, signal);
        continue;
      }
      if (status === 404) {
        throw new ProviderError('not_found', `Gmail ${name}: 404`, null, refusal);
      }
      if (status === 403 && SCOPE_REASONS.has(reason)) {
        throw new ProviderError('auth_revoked', `Gmail ${name}: 403 ${reason}`);
      }
      if (status === 400 && method !== 'GET') {
        throw new ProviderError(
          'invalid_request',
          `Gmail ${name}: 400${reason ? ` ${reason}` : ''}`,
          null,
          refusal,
        );
      }
      throw new ProviderError(
        'provider',
        `Gmail ${name}: ${status}${reason ? ` ${reason}` : ''}`,
        null,
        refusal,
      );
    }
  }

  /**
   * One request with the client's auth, gate, retry policy and error mapping, for calls the JSON
   * helpers do not cover: uploads (bytes, `multipart/related`), PUT and DELETE, resumable
   * sessions (`accept` 308), and absolute URLs (the upload endpoint; the caller checks a
   * session URI's host before passing it). `name` stands for the endpoint in error messages, so
   * no ID or query string reaches them. Null only for an allowed 404.
   */
  request(method: HttpMethod, url: string, name: string, options: SendOptions = {}) {
    return this.#send(method, url, name, options);
  }

  /** The absolute URL of `path` below the base URL, with `query`. */
  url(path: string, query: Record<string, QueryValue> = {}): string {
    return this.#url(path, query);
  }

  /** GET that throws on 404 like any other error. */
  async getOrThrow<T>(path: string, query: Record<string, QueryValue> = {}): Promise<T> {
    return (await this.get<T>(path, query)) as T;
  }
}
