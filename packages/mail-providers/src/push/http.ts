// SPDX-License-Identifier: AGPL-3.0-only

// The small JSON client the push subscription calls share. Subscriptions are created and renewed a
// few times a day per account, so these calls skip the sync adapters' pacing and batching: one
// request, one retry with a fresh token after a 401, errors as `PushRequestError` with a code that
// is safe to store (never a URL, token or response body). For the logs, a refusal also carries the
// provider's error code and a short, scrubbed copy of its message (URLs, addresses, host names and long
// token-like strings removed): these calls manage subscriptions, so the message names no mail.
import { ProviderError } from '../adapter.ts';

export interface PushClientContext {
  fetch?: typeof globalThis.fetch;
  /** The account's current access token (OAuth). */
  getAccessToken: () => Promise<string>;
  signal?: AbortSignal;
}

function codeFor(status: number): ProviderError['code'] {
  if (status === 401) return 'auth_expired';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 403 || status === 409) return 'invalid_request';
  return 'provider';
}

/** A push-management call the provider refused, with what it said (for logs only). */
export class PushRequestError extends ProviderError {
  readonly status: number;
  /** The provider's error code when identifier-shaped (Graph `error.code`, Google `reason`). */
  readonly providerCode: string | null;
  /** The provider's error message, scrubbed and cut to 200 characters. */
  readonly providerMessage: string | null;

  constructor(
    code: ProviderError['code'],
    name: string,
    status: number,
    retryAfter: number | null,
    providerCode: string | null,
    providerMessage: string | null,
  ) {
    super(code, `${name}: HTTP ${status}${providerCode ? ` ${providerCode}` : ''}`, retryAfter);
    this.name = 'PushRequestError';
    this.status = status;
    this.providerCode = providerCode;
    this.providerMessage = providerMessage;
  }
}

const IDENTIFIER = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The provider's message without URLs, addresses, host names or IPs, or token-like runs, at most
 * 200 characters.
 */
export function scrubProviderMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/[^\s@<>"']+@[^\s@<>"']+/g, '<address>')
    .replace(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}\b/gi, '<host>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<host>')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return null;
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** Graph `{ error: { code, message, innerError } }`, Google `{ error: { status, message, errors } }`. */
function refusalOf(text: string): { code: string | null; message: string | null } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { code: null, message: null };
  }
  const error = (body as { error?: unknown } | null)?.error;
  if (!error || typeof error !== 'object') return { code: null, message: null };
  const e = error as {
    code?: unknown;
    message?: unknown;
    status?: unknown;
    innerError?: { code?: unknown };
    errors?: { reason?: unknown }[];
  };
  const candidates = [
    e.code,
    e.innerError?.code,
    Array.isArray(e.errors) ? e.errors[0]?.reason : undefined,
    e.status,
  ];
  const code = candidates.find(
    (value): value is string => typeof value === 'string' && IDENTIFIER.test(value),
  );
  return { code: code ?? null, message: scrubProviderMessage(e.message) };
}

/** At most this much of a refusal's body is read: an error object, never a page of HTML. */
export const REFUSAL_BODY_LIMIT = 4096;

/** The first `limit` bytes of the body as text; the rest is cancelled unread. */
async function cappedText(response: Response, limit = REFUSAL_BODY_LIMIT): Promise<string> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = limit - size;
      const chunk = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(chunk);
      size += chunk.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function retryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

/** One push-management request; resolves to the parsed JSON body, or null for an empty one. */
export async function pushRequest<T>(
  context: PushClientContext,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  name: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T | null> {
  const fetch = context.fetch ?? globalThis.fetch;
  for (let attempt = 0; ; attempt += 1) {
    const token = await context.getAccessToken();
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          ...headers,
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
      });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      throw new ProviderError('network', `${name}: request failed to complete`);
    }
    if (response.status === 401 && attempt === 0) {
      await response.body?.cancel();
      continue;
    }
    if (!response.ok) {
      const refusal = refusalOf(await cappedText(response).catch(() => ''));
      throw new PushRequestError(
        codeFor(response.status),
        name,
        response.status,
        retryAfterMs(response.headers.get('retry-after')),
        refusal.code,
        refusal.message,
      );
    }
    const text = await response.text();
    if (text.trim() === '') return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ProviderError('provider', `${name}: response is not JSON`);
    }
  }
}
