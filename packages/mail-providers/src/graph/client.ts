// SPDX-License-Identifier: AGPL-3.0-only

// Minimal Microsoft Graph HTTP client: auth, immutable IDs, throttling with Retry-After, JSON
// batching (reads and writes) and error mapping.
import { ProviderError, type ProviderRefusal } from '../adapter.ts';
import type { GateKind, RequestGate } from '../gate.ts';

export const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
/** Sent on every request so message and folder IDs survive moves. */
export const IMMUTABLE_ID_PREFER = 'IdType="ImmutableId"';
/** Graph JSON batching accepts at most 20 requests per batch. */
export const BATCH_LIMIT = 20;

/** Error codes Graph returns when a delta token can no longer be used. */
const SYNC_STATE_CODES = new Set([
  'syncstatenotfound',
  'syncstateinvalid',
  'resyncrequired',
  'errorsyncstatenotfound',
  'errorinvalidsyncstatedata',
]);

export interface GraphClientOptions {
  getAccessToken: () => Promise<string>;
  fetch: typeof globalThis.fetch;
  baseUrl: string;
  signal?: AbortSignal;
  /** Retries for 429/503/504 before giving up with `rate_limited`. */
  maxRetries: number;
  /** A Retry-After longer than this is surfaced to the caller instead of waited out. */
  maxRetryWaitMs: number;
  sleep: (ms: number) => Promise<void>;
  /**
   * The mailbox's request gate, shared with its calendar adapter (Outlook allows four requests
   * in flight per app and mailbox). GETs take read slots, other methods write slots; a JSON
   * batch counts its sub-requests. Held until the response headers arrive, not across retries.
   */
  gate?: RequestGate;
}

export interface GraphErrorBody {
  error?: { code?: string; message?: string; innerError?: { code?: string } };
}

interface BatchResponse {
  responses: Array<{
    id: string;
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
  }>;
}

export interface BatchResult<T> {
  status: number;
  body: T | null;
  code: string | null;
  /** Throttled items whose retries ran out (`onExhausted: 'return'`). */
  retryAfterMs?: number | null;
}

export interface BatchRequest {
  method: 'GET' | 'PATCH' | 'POST';
  /** Relative to the version root, e.g. `/me/messages/{id}`. */
  url: string;
  /** JSON body (sent as an object, as JSON batching expects). */
  body?: unknown;
}

export class GraphHttpError extends ProviderError {
  readonly status: number;
  readonly graphCode: string | null;

  constructor(
    code: ProviderError['code'],
    status: number,
    graphCode: string | null,
    retryAfterMs: number | null = null,
    refusal?: ProviderRefusal,
  ) {
    super(
      code,
      `Graph request failed (${status}${graphCode ? ` ${graphCode}` : ''})`,
      retryAfterMs,
      refusal,
    );
    this.status = status;
    this.graphCode = graphCode;
  }
}

function retryAfterMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

/** Graph's error code when it looks like one; free text never reaches error messages. */
function graphCodeOf(body: unknown): string | null {
  const error = (body as GraphErrorBody | null)?.error;
  const code = error?.innerError?.code ?? error?.code ?? null;
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : null;
}

/**
 * Outlook refused the request for too many in flight on the mailbox (per app): a 429 whose code
 * or message names the concurrency limit. Outlook usually answers code `ApplicationThrottled`
 * with the message "Application is over its MailboxConcurrency limit.", so the message is read
 * for detection only (it never reaches an error message). Unconfirmed live: WP-M/WP-O record
 * the exact code and message on a real account.
 */
export function isConcurrencyRefusal(status: number, body: unknown): boolean {
  if (status !== 429) return false;
  const error = (body as GraphErrorBody | null)?.error;
  const texts = [error?.code, error?.innerError?.code, error?.message];
  return texts.some((text) => typeof text === 'string' && /concurrency/i.test(text));
}

export function isSyncStateError(status: number, code: string | null): boolean {
  return status === 410 || (code !== null && SYNC_STATE_CODES.has(code.toLowerCase()));
}

function errorFor(
  status: number,
  code: string | null,
  retryAfter: number | null,
  concurrency = false,
): GraphHttpError {
  if (status === 401) return new GraphHttpError('auth_expired', status, code);
  // A gateway failure is transient, not a permanent provider refusal. Let the caller
  // recover without blindly replaying a write whose upstream outcome may be unknown.
  if (status === 502) return new GraphHttpError('network', status, code);
  if (isSyncStateError(status, code)) return new GraphHttpError('cursor_expired', status, code);
  if (status === 404) return new GraphHttpError('not_found', status, code);
  if (status === 429 && concurrency) {
    // Not a rate signal: callers narrow requests in flight instead of slowing down.
    return new GraphHttpError('rate_limited', status, code, retryAfter, {
      status,
      ...(code ? { reason: code } : {}),
      ...(retryAfter !== null ? { retryAfterMs: retryAfter } : {}),
      throttle: 'concurrency',
    });
  }
  if (status === 429 || status === 503 || status === 504)
    return new GraphHttpError('rate_limited', status, code, retryAfter);
  return new GraphHttpError('provider', status, code);
}

const RETRYABLE = new Set([429, 503, 504]);

export class GraphClient {
  readonly baseUrl: string;
  private readonly options: GraphClientOptions;

  constructor(options: GraphClientOptions) {
    this.options = options;
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
  }

  /** Resolves a path (`/me/...`) or a Graph-issued absolute link (nextLink, deltaLink). */
  resolve(pathOrUrl: string): string {
    if (!/^https?:\/\//i.test(pathOrUrl)) return `${this.baseUrl}${pathOrUrl}`;
    // Only ever send the bearer token back to the configured Graph host.
    const base = new URL(this.baseUrl);
    const target = new URL(pathOrUrl);
    if (target.origin !== base.origin) {
      throw new ProviderError('provider', 'Refusing to follow a link to another host');
    }
    return pathOrUrl;
  }

  private async backoff(attempt: number, retryAfter: number | null): Promise<boolean> {
    if (attempt >= this.options.maxRetries) return false;
    const wait = retryAfter ?? 500 * 2 ** attempt;
    if (wait > this.options.maxRetryWaitMs) return false;
    await this.options.sleep(wait);
    return true;
  }

  /** Raw request with auth, the immutable-ID preference and retries on throttling. */
  async request(
    pathOrUrl: string,
    init: {
      method?: string;
      body?: string;
      prefer?: string[];
      /** Extra request headers (e.g. `If-Match`); they cannot replace auth or Prefer. */
      headers?: Record<string, string>;
      /** The body's Content-Type (default `application/json`; base64 MIME is `text/plain`). */
      contentType?: string;
      /** The gate lane (default: `read` for GET, else `write`). */
      gateKind?: GateKind;
      /** Requests Graph counts (a JSON batch's sub-requests). Default 1. */
      gateWeight?: number;
    } = {},
  ): Promise<Response> {
    const url = this.resolve(pathOrUrl);
    const gateKind = init.gateKind ?? ((init.method ?? 'GET') === 'GET' ? 'read' : 'write');
    let refreshedAuth = false;
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.options.getAccessToken();
      const headers: Record<string, string> = {
        ...init.headers,
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        Prefer: [IMMUTABLE_ID_PREFER, ...(init.prefer ?? [])].join(', '),
      };
      if (init.body !== undefined) headers['Content-Type'] = init.contentType ?? 'application/json';
      let response: Response;
      // A batch counts its sub-requests, but never more than reads may take now: after a
      // refusal narrowed reads, a wide batch would otherwise wait for them to widen again.
      const gate = this.options.gate;
      const weight =
        gate && gateKind === 'read'
          ? Math.min(init.gateWeight ?? 1, gate.readLimit)
          : (init.gateWeight ?? 1);
      const release = await gate?.acquire(gateKind, weight, this.options.signal);
      try {
        response = await this.options.fetch(url, {
          method: init.method ?? 'GET',
          headers,
          ...(init.body !== undefined ? { body: init.body } : {}),
          ...(this.options.signal ? { signal: this.options.signal } : {}),
        });
      } catch (error) {
        if (this.options.signal?.aborted) throw error;
        throw new ProviderError('network', 'Graph request failed to complete');
      } finally {
        release?.();
      }
      if (response.ok) return response;
      if (response.status === 401 && !refreshedAuth) {
        // One retry with a freshly requested token covers an expiry between fetch and use.
        refreshedAuth = true;
        await response.body?.cancel();
        continue;
      }
      const retryAfter = retryAfterMs(response.headers.get('retry-after'));
      if (RETRYABLE.has(response.status)) {
        const body: unknown = await response.json().catch(() => null);
        const code = graphCodeOf(body);
        // Over the mailbox's concurrency limit (another client of the app): narrow the gate.
        const concurrency = isConcurrencyRefusal(response.status, body);
        if (concurrency) this.options.gate?.refused();
        if (await this.backoff(attempt, retryAfter)) continue;
        throw errorFor(response.status, code, retryAfter, concurrency);
      }
      const body: unknown = await response.json().catch(() => null);
      throw errorFor(response.status, graphCodeOf(body), retryAfter);
    }
  }

  async json<T>(pathOrUrl: string, prefer?: string[]): Promise<T> {
    const response = await this.request(pathOrUrl, prefer ? { prefer } : {});
    return (await response.json()) as T;
  }

  async bytes(pathOrUrl: string): Promise<Uint8Array> {
    const response = await this.request(pathOrUrl);
    return new Uint8Array(await response.arrayBuffer());
  }

  /**
   * GETs many relative URLs through JSON batching (20 per batch). Throttled sub-requests are
   * retried; other failures are returned per item so callers can skip deleted messages.
   */
  batchGet<T>(urls: string[]): Promise<Array<BatchResult<T>>> {
    return this.batch<T>(
      urls.map((url) => ({ method: 'GET', url })),
      { onExhausted: 'throw' },
    );
  }

  /**
   * Sends sub-requests through JSON batching, 20 per batch, batches in sequence (so a later
   * request on the same message lands after an earlier one in another batch; callers keep one
   * request per message per batch). Throttled sub-requests (429/503/504, or missing from the
   * response) are retried with the largest `Retry-After` seen. When retries run out,
   * `onExhausted: 'throw'` throws `rate_limited`; `'return'` reports them per item (writes keep
   * the results of the sub-requests that succeeded). A 401 in any sub-request throws.
   */
  async batch<T>(
    requests: BatchRequest[],
    { onExhausted }: { onExhausted: 'throw' | 'return' },
  ): Promise<Array<BatchResult<T>>> {
    const results = new Array<BatchResult<T>>(requests.length);
    for (let start = 0; start < requests.length; start += BATCH_LIMIT) {
      let pending = requests
        .slice(start, start + BATCH_LIMIT)
        .map((request, offset) => ({ index: start + offset, request }));
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        const response = await this.request('/$batch', {
          method: 'POST',
          gateKind: pending.every(({ request }) => request.method === 'GET') ? 'read' : 'write',
          gateWeight: pending.length,
          body: JSON.stringify({
            requests: pending.map(({ index, request }) => ({
              id: String(index),
              method: request.method,
              url: request.url,
              headers: {
                Prefer: IMMUTABLE_ID_PREFER,
                ...(request.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
              },
              ...(request.body !== undefined ? { body: request.body } : {}),
            })),
          }),
        });
        const batch = (await response.json()) as BatchResponse;
        const retry: typeof pending = [];
        let concurrency = false;
        let retryAfter: number | null = null;
        const statuses = new Map<number, number>();
        for (const item of batch.responses) {
          const index = Number(item.id);
          const original = pending.find((p) => p.index === index);
          if (!original) continue;
          if (RETRYABLE.has(item.status)) {
            retry.push(original);
            statuses.set(index, item.status);
            if (isConcurrencyRefusal(item.status, item.body)) {
              concurrency = true;
              this.options.gate?.refused();
            }
            const header = Object.entries(item.headers ?? {}).find(
              ([name]) => name.toLowerCase() === 'retry-after',
            )?.[1];
            const ms = retryAfterMs(header);
            if (ms !== null) retryAfter = Math.max(retryAfter ?? 0, ms);
            continue;
          }
          if (item.status === 401) throw errorFor(401, graphCodeOf(item.body), null);
          const ok = item.status >= 200 && item.status < 300;
          results[index] = {
            status: item.status,
            body: ok ? (item.body as T) : null,
            code: ok ? null : graphCodeOf(item.body),
          };
        }
        // A sub-request missing from the response is retried like a throttled one.
        for (const item of pending) {
          if (results[item.index] === undefined && !retry.includes(item)) retry.push(item);
        }
        if (retry.length > 0 && !(await this.backoff(attempt, retryAfter))) {
          if (onExhausted === 'throw') throw errorFor(429, null, retryAfter, concurrency);
          for (const item of retry) {
            results[item.index] = {
              status: statuses.get(item.index) ?? 429,
              body: null,
              code: null,
              retryAfterMs: retryAfter,
            };
          }
          break;
        }
        pending = retry;
      }
    }
    return results;
  }
}
