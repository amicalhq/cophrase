// SPDX-License-Identifier: AGPL-3.0-only

// The upstream client: a server with `AVATAR_UPSTREAM` asks that server's public lookup endpoint
// instead of resolving itself, then downloads each found image once from the returned `url`
// into its own image store, so its clients load it from this server (the desktop through
// `cophrase://`) and rendering never goes to the network.
//
// The upstream's lookup endpoint is chosen by the operator, so it is reached with the platform
// `fetch` (it may be on the operator's own network). Its answers are not trusted beyond that:
// - the answer is checked against the contract;
// - an image is fetched only from exactly `<image base><sha256>`, where the image base is this
//   server's configuration (`AVATAR_UPSTREAM_IMAGE_BASE`, default the upstream's own
//   `/v1/public/avatars/i/`), never a URL the answer names; https only, through the SSRF-safe
//   avatar fetcher (pinned public address, size cap, no redirects off-policy);
// - the bytes must hash to the answer's sha256 and sniff as its type (SVG only for a brand
//   answer, through the BIMI allowlist), within the size caps.
import { PublicAvatarLookupResponse, type PublicAvatarKey } from '@cophrase/contracts';
import type { AvatarFetcher } from '../fetch.ts';
import { BIMI_MAX_SVG_BYTES, safeSvg } from './bimi.ts';
import { checkRaster, PUBLIC_IMAGE_LIMITS } from './image.ts';
import { sha256Hex } from './images.ts';

export const UPSTREAM_LIMITS = {
  timeoutMs: 5_000,
  maxAnswerBytes: 4 * 1024,
} as const;

export type UpstreamFetch = (url: string, init: RequestInit) => Promise<Response>;

export type UpstreamAnswer =
  | { kind: 'response'; response: PublicAvatarLookupResponse }
  | { kind: 'error'; code: string; retryAfterMs?: number };

async function readCapped(response: Response, limit: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    if (read > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(read);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/**
 * Why bytes can't be a public avatar of `mimeType` (an answer of `kind`), or null when they can:
 * SVG only for a brand and through the BIMI allowlist, rasters sniffed as exactly that type.
 */
export function validateImage(
  bytes: Uint8Array,
  mimeType: string,
  kind: 'brand' | 'gravatar',
): string | null {
  if (mimeType === 'image/svg+xml') {
    return kind === 'brand' && bytes.byteLength <= BIMI_MAX_SVG_BYTES && safeSvg(bytes)
      ? null
      : 'not_svg';
  }
  const checked = checkRaster(bytes);
  return checked.ok && checked.info.type === mimeType ? null : 'not_image';
}

export interface UpstreamClient {
  lookup(key: PublicAvatarKey): Promise<UpstreamAnswer>;
  /** The found image's bytes, verified; null when they don't check out. */
  image(
    answer: Extract<PublicAvatarLookupResponse, { status: 'found' }>,
  ): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: string }>;
}

/** The upstream's image base when none is configured: its own image route. */
export function defaultUpstreamImageBase(url: string): string {
  return `${new URL(url).origin}/v1/public/avatars/i/`;
}

export function createUpstreamClient(options: {
  /** The upstream server's origin (`https://api.example.com`). */
  url: string;
  /** Where its images load from, ending in `/`; default its own image route. */
  imageBase?: string | undefined;
  /** The SSRF-safe avatar fetcher images come through. */
  fetcher: AvatarFetcher;
  fetch?: UpstreamFetch;
  timeoutMs?: number;
}): UpstreamClient {
  const origin = new URL(options.url).origin;
  const imageBase = options.imageBase ?? defaultUpstreamImageBase(options.url);
  const doFetch: UpstreamFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? UPSTREAM_LIMITS.timeoutMs;
  const get = (url: string, accept: string) =>
    doFetch(url, {
      method: 'GET',
      headers: { accept },
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(timeoutMs),
    });

  return {
    async lookup(key) {
      let response: Response;
      try {
        response = await get(
          `${origin}/v1/public/avatars/lookup?k=${encodeURIComponent(key)}`,
          'application/json',
        );
      } catch {
        return { kind: 'error', code: 'upstream_unreachable' };
      }
      if (response.status === 429) {
        await response.body?.cancel().catch(() => {});
        const retry = Number(response.headers.get('retry-after'));
        return {
          kind: 'error',
          code: 'upstream_rate_limited',
          ...(Number.isFinite(retry) && retry > 0 ? { retryAfterMs: retry * 1000 } : {}),
        };
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return { kind: 'error', code: `upstream_http_${response.status}` };
      }
      try {
        const body = await readCapped(response, UPSTREAM_LIMITS.maxAnswerBytes);
        if (!body) return { kind: 'error', code: 'upstream_invalid' };
        const parsed = PublicAvatarLookupResponse.safeParse(
          JSON.parse(new TextDecoder().decode(body)),
        );
        return parsed.success
          ? { kind: 'response', response: parsed.data }
          : { kind: 'error', code: 'upstream_invalid' };
      } catch {
        return { kind: 'error', code: 'upstream_invalid' };
      }
    },

    async image(answer) {
      // Only exactly where this server expects the upstream's images, https only.
      const expected = `${imageBase}${answer.image}`;
      if (answer.url !== expected || !expected.startsWith('https://')) {
        return { ok: false, code: 'upstream_url' };
      }
      const svg = answer.mimeType === 'image/svg+xml';
      const r = await options.fetcher(expected, {
        maxBytes: svg ? BIMI_MAX_SVG_BYTES : PUBLIC_IMAGE_LIMITS.maxBytes,
        accept: answer.mimeType,
      });
      if (!r.ok) return { ok: false, code: r.code };
      if (r.status !== 200) return { ok: false, code: `upstream_http_${r.status}` };
      const bytes = r.body;
      if (sha256Hex(bytes) !== answer.image) return { ok: false, code: 'upstream_mismatch' };
      const refused = validateImage(bytes, answer.mimeType, answer.kind);
      return refused ? { ok: false, code: refused } : { ok: true, bytes };
    },
  };
}
