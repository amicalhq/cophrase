// SPDX-License-Identifier: AGPL-3.0-only

// Pub/Sub push authentication: the push subscription sends an OIDC token (a Google-signed RS256
// JWT) in `Authorization: Bearer`. It is accepted only when its signature checks out against
// Google's published keys (`jwksUrl`), it comes from Google's issuer, it is meant for
// the configured audience, it names the configured service account with a verified email, and it
// is within its lifetime. Keys are cached for the time the key endpoint allows (5 minutes to a
// day) and fetched again when stale or for an unknown key id. Every fetch, also one that failed,
// waits at least a minute before the next, and a fetch gives up after 5 s, so a slow or failing
// key endpoint never holds up or multiplies requests. Keys stay in use until new ones arrive.
import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
/** Clock skew tolerated on `iat` and `exp`. */
const SKEW_S = 60;
const MIN_REFETCH_MS = 60_000;
const DEFAULT_CACHE_MS = 3_600_000;
const MIN_CACHE_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_CACHE_MS = 86_400_000;
const MAX_TOKEN_LENGTH = 8192;

export interface OidcVerifierOptions {
  jwksUrl: string;
  audience: string;
  /** The service account the push subscription authenticates as. */
  email: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

/** Why a token was refused (logged, never shown to the sender). */
export type OidcRefusal =
  | 'malformed'
  | 'algorithm'
  | 'unknown_key'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'email'
  | 'expired'
  | 'not_yet_valid'
  | 'keys_unavailable';

export type OidcResult = { ok: true } | { ok: false; reason: OidcRefusal };

function decodePart(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function cacheMs(header: string | null): number {
  const maxAge = /max-age=(\d+)/i.exec(header ?? '')?.[1];
  if (maxAge === undefined) return DEFAULT_CACHE_MS;
  return Math.max(MIN_CACHE_MS, Math.min(MAX_CACHE_MS, Number(maxAge) * 1000));
}

export class OidcVerifier {
  #options: OidcVerifierOptions;
  #keys = new Map<string, KeyObject>();
  #expiresAt = 0;
  #fetchedAt = Number.NEGATIVE_INFINITY;
  #loading: Promise<void> | null = null;

  constructor(options: OidcVerifierOptions) {
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  async #load(): Promise<void> {
    this.#loading ??= (async () => {
      try {
        this.#fetchedAt = this.#now();
        const response = await (this.#options.fetch ?? globalThis.fetch)(this.#options.jwksUrl, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return;
        }
        const body = (await response.json()) as { keys?: unknown };
        const keys = new Map<string, KeyObject>();
        for (const jwk of Array.isArray(body.keys) ? body.keys : []) {
          const entry = jwk as JsonWebKey & { kid?: unknown };
          if (typeof entry.kid !== 'string' || entry.kty !== 'RSA') continue;
          try {
            keys.set(entry.kid, createPublicKey({ key: entry, format: 'jwk' }));
          } catch {
            // A key we cannot read is skipped; the others still verify.
          }
        }
        if (keys.size > 0) {
          this.#keys = keys;
          this.#expiresAt = this.#now() + cacheMs(response.headers.get('cache-control'));
        }
      } catch {
        // Unreachable key endpoint: keep the keys we have; tokens with unknown keys are refused.
      } finally {
        this.#loading = null;
      }
    })();
    await this.#loading;
  }

  async #key(kid: string): Promise<KeyObject | undefined> {
    const now = this.#now();
    const due = now >= this.#expiresAt || !this.#keys.has(kid);
    if (due && now - this.#fetchedAt >= MIN_REFETCH_MS) await this.#load();
    return this.#keys.get(kid);
  }

  async verify(token: string): Promise<OidcResult> {
    if (token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'malformed' };
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
      return { ok: false, reason: 'malformed' };
    }
    const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];
    const header = decodePart(headerPart);
    const claims = decodePart(claimsPart);
    if (!header || !claims) return { ok: false, reason: 'malformed' };
    if (header.alg !== 'RS256') return { ok: false, reason: 'algorithm' };
    if (typeof header.kid !== 'string') return { ok: false, reason: 'unknown_key' };
    const key = await this.#key(header.kid);
    if (!key) {
      return { ok: false, reason: this.#keys.size === 0 ? 'keys_unavailable' : 'unknown_key' };
    }
    const signed = verify(
      'RSA-SHA256',
      Buffer.from(`${headerPart}.${claimsPart}`),
      key,
      Buffer.from(signaturePart, 'base64url'),
    );
    if (!signed) return { ok: false, reason: 'signature' };
    if (typeof claims.iss !== 'string' || !ISSUERS.has(claims.iss)) {
      return { ok: false, reason: 'issuer' };
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(this.#options.audience)) return { ok: false, reason: 'audience' };
    if (
      typeof claims.email !== 'string' ||
      claims.email.toLowerCase() !== this.#options.email.toLowerCase() ||
      claims.email_verified !== true
    ) {
      return { ok: false, reason: 'email' };
    }
    const now = Math.floor(this.#now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp + SKEW_S <= now) {
      return { ok: false, reason: 'expired' };
    }
    if (typeof claims.iat === 'number' && claims.iat - SKEW_S > now) {
      return { ok: false, reason: 'not_yet_valid' };
    }
    return { ok: true };
  }
}
