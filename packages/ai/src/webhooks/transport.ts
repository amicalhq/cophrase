// SPDX-License-Identifier: AGPL-3.0-only

// One HTTP attempt to a webhook endpoint. The URL is checked with the webhook egress policy
// (`webhookUrlPolicy`: `https:` only outside the desktop app, private, loopback and link-local
// targets refused unless `allowPrivateWebhookTargets`) right before the attempt, every attempt,
// since DNS can change; outside the desktop app the connection is pinned to the checked address
// (`pinnedFetch`), so an answer that changes between check and connect cannot redirect it.
// Redirects are refused in both modes. The attempt times out after `webhookTimeoutMs`; at most
// 64 KB of the response is read and then discarded: the body never leaves this function, is never
// stored and never reaches a model. Failures come back as safe codes only (never a URL, header or body).
import { AI_LIMITS, type Deployment } from '@cophrase/contracts';
import type { ResolvedAddress } from '@cophrase/mail';
import { fetch as undiciFetch } from 'undici';
import type { AiDeps } from '../contribution.ts';
import { checkBaseUrl, pinnedFetch, webhookUrlPolicy } from '../providers/base-url.ts';

/** Response bytes read before the rest is dropped. */
export const WEBHOOK_RESPONSE_CAP_BYTES = 64 * 1024;

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export type WebhookAttemptResult =
  | { kind: 'response'; status: number; retryAfterMs: number | null; latencyMs: number }
  /** Refused before connecting (`not_https`, `blocked_address`, `no_address`, ...). */
  | { kind: 'refused'; code: string }
  /** No usable response: `timeout`, `redirect`, `network`, `aborted`. */
  | { kind: 'error'; code: string; latencyMs: number };

/** Opens the connection for one attempt (`pinned` null in the desktop app). */
export type WebhookFetchFor = (url: URL, pinned: ResolvedAddress | null) => typeof globalThis.fetch;

export interface WebhookTransport {
  fetchFor: WebhookFetchFor;
  timeoutMs: number;
}

const defaultFetchFor: WebhookFetchFor = (url, pinned) =>
  pinned
    ? pinnedFetch(url.hostname, pinned)
    : (((input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) =>
        undiciFetch(input, { ...init, redirect: 'error' })) as unknown as typeof globalThis.fetch);

const overrides = new WeakMap<AiDeps, Partial<WebhookTransport>>();

/**
 * Test seam: replaces how attempts connect (and their timeout) for one module composition. The
 * egress check still runs first; only the connection after it is replaced.
 */
export function setWebhookTransport(deps: AiDeps, transport: Partial<WebhookTransport>): void {
  overrides.set(deps, transport);
}

function transportOf(deps: AiDeps): WebhookTransport {
  const override = overrides.get(deps);
  return {
    fetchFor: override?.fetchFor ?? defaultFetchFor,
    timeoutMs: override?.timeoutMs ?? AI_LIMITS.webhookTimeoutMs,
  };
}

function retryAfter(value: string | null, now: number): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** Reads and drops at most `WEBHOOK_RESPONSE_CAP_BYTES` of the body. */
async function discardBody(response: Response): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  let read = 0;
  try {
    while (read < WEBHOOK_RESPONSE_CAP_BYTES) {
      const chunk = await reader.read();
      if (chunk.done) return;
      read += (chunk.value as Uint8Array).byteLength;
    }
  } catch {
    // The status is what counts; a broken body changes nothing.
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function errorCode(error: unknown, timedOut: boolean, aborted: boolean): string {
  if (timedOut) return 'timeout';
  if (aborted) return 'aborted';
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const message = (e as { message?: unknown }).message;
    if (typeof message === 'string' && /redirect/i.test(message)) return 'redirect';
    if (typeof message === 'string' && message === 'blocked_address') return 'blocked_address';
  }
  return 'network';
}

/** One attempt: egress check, then a POST with a timeout (see the header). */
export async function attemptWebhook(
  deps: AiDeps,
  deployment: Deployment,
  request: WebhookRequest,
  signal?: AbortSignal,
): Promise<WebhookAttemptResult> {
  const checked = await checkBaseUrl(request.url, webhookUrlPolicy(deps.options, deployment));
  if (!checked.ok) return { kind: 'refused', code: checked.reason };
  const transport = transportOf(deps);
  const fetch = transport.fetchFor(checked.url, checked.pinned);
  const timeout = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort(new Error('timeout'));
  }, transport.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const started = performance.now();
  try {
    const response = await fetch(checked.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'error',
      signal: combined,
    });
    const latencyMs = Math.round(performance.now() - started);
    // A 3xx that reached us (redirects are refused by the fetch) is not followed either.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return { kind: 'error', code: 'redirect', latencyMs };
    }
    const after = retryAfter(response.headers.get('retry-after'), Date.now());
    await discardBody(response);
    return { kind: 'response', status: response.status, retryAfterMs: after, latencyMs };
  } catch (error) {
    return {
      kind: 'error',
      code: errorCode(error, timedOut, signal?.aborted ?? false),
      latencyMs: Math.round(performance.now() - started),
    };
  } finally {
    clearTimeout(timer);
  }
}
