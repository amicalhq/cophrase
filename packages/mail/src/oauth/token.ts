// SPDX-License-Identifier: AGPL-3.0-only

// Token endpoint calls (authorization code with PKCE, refresh). Results carry error codes only:
// token values, response bodies and provider messages never reach errors or logs.
import type { ResolvedClient } from './clients.ts';

export interface TokenSet {
  accessToken: string;
  /** Present on code exchange and when the provider rotates refresh tokens. */
  refreshToken: string | null;
  /** Epoch ms; null when the provider did not say. */
  expiresAt: number | null;
  scope: string | null;
}

export type TokenFailure =
  /** The code or refresh token is invalid, used, expired or revoked. */
  | 'invalid_grant'
  /** The client ID or secret was refused (configuration). */
  | 'invalid_client'
  /** Network failure, timeout, 5xx or 429: try again later. */
  | 'temporary'
  /** Anything else the endpoint answered. */
  | 'rejected';

export type TokenResult = { ok: true; tokens: TokenSet } | { ok: false; error: TokenFailure };

export interface TokenRequestOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
}

async function post(
  client: ResolvedClient,
  form: Record<string, string>,
  options: TokenRequestOptions,
): Promise<TokenResult> {
  const fetch = options.fetch ?? globalThis.fetch;
  const body = new URLSearchParams({ ...form, client_id: client.clientId });
  if (client.clientSecret) body.set('client_secret', client.clientSecret);
  let response: Response;
  try {
    response = await fetch(client.endpoints.tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
  } catch {
    return { ok: false, error: 'temporary' };
  }
  let json: Record<string, unknown>;
  try {
    json = (await response.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, error: response.status >= 500 ? 'temporary' : 'rejected' };
  }
  if (!response.ok) {
    if (response.status >= 500 || response.status === 429) return { ok: false, error: 'temporary' };
    if (json.error === 'invalid_grant') return { ok: false, error: 'invalid_grant' };
    if (json.error === 'invalid_client' || json.error === 'unauthorized_client') {
      return { ok: false, error: 'invalid_client' };
    }
    return { ok: false, error: 'rejected' };
  }
  const accessToken = json.access_token;
  if (typeof accessToken !== 'string' || accessToken === '')
    return { ok: false, error: 'rejected' };
  const expiresIn = typeof json.expires_in === 'number' ? json.expires_in : Number(json.expires_in);
  const now = (options.now ?? Date.now)();
  return {
    ok: true,
    tokens: {
      accessToken,
      refreshToken:
        typeof json.refresh_token === 'string' && json.refresh_token !== ''
          ? json.refresh_token
          : null,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : null,
      scope: typeof json.scope === 'string' ? json.scope : null,
    },
  };
}

export function exchangeCode(
  client: ResolvedClient,
  input: { code: string; redirectUri: string; codeVerifier: string },
  options: TokenRequestOptions = {},
): Promise<TokenResult> {
  return post(
    client,
    {
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    },
    options,
  );
}

export function refreshAccessToken(
  client: ResolvedClient,
  refreshToken: string,
  options: TokenRequestOptions = {},
): Promise<TokenResult> {
  return post(client, { grant_type: 'refresh_token', refresh_token: refreshToken }, options);
}

/**
 * Revokes a token at the client's revocation endpoint (RFC 7009). `revoked` when the endpoint
 * accepted it, or answered 400 for a token it no longer knows (revoked either way); `transient`
 * on a network failure, 5xx or 429 (try again); `refused` on any other answer; `unsupported`
 * without an endpoint. Never throws; the token never reaches a log or error.
 */
export async function revokeToken(
  client: ResolvedClient,
  token: string,
  options: TokenRequestOptions = {},
): Promise<'revoked' | 'transient' | 'refused' | 'unsupported'> {
  const url = client.endpoints.revokeUrl;
  if (!url) return 'unsupported';
  const fetch = options.fetch ?? globalThis.fetch;
  const body = new URLSearchParams({ token, client_id: client.clientId });
  if (client.clientSecret) body.set('client_secret', client.clientSecret);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok || response.status === 400) return 'revoked';
    return response.status >= 500 || response.status === 429 ? 'transient' : 'refused';
  } catch {
    return 'transient';
  }
}
