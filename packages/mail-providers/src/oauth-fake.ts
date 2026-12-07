// SPDX-License-Identifier: AGPL-3.0-only

// An in-memory OAuth 2.0 authorization server for tests: the consent step (`authorize`, which
// returns the redirect a browser would follow) and the token endpoint (authorization code with
// PKCE S256, refresh token). The Gmail and Graph fakes route their provider's token URL here,
// so one injected `fetch` serves both the API and token exchange. Opens no port.
import { createHash, randomBytes } from 'node:crypto';

export interface FakeOAuthClient {
  clientId: string;
  /** Confidential clients must send it; public clients omit it. */
  clientSecret?: string;
  /**
   * Registered redirect URIs, matched exactly. `loopback` accepts any
   * `http://127.0.0.1:<port>/<path>` (native apps, RFC 8252).
   */
  redirectUris: readonly string[] | 'loopback';
}

export interface OAuthFakeOptions {
  clients?: FakeOAuthClient[];
  /** Issue a new refresh token on every refresh (Microsoft does; Google does not). */
  rotateRefreshTokens?: boolean;
  accessTokenTtlSeconds?: number;
  /** Called with every access token issued; the API fake starts accepting it. */
  onAccessToken?: (token: string) => void;
  /** Token prefix, to tell providers apart in tests. */
  prefix?: string;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: string;
  used: boolean;
}

interface Grant {
  clientId: string;
  scope: string;
  revoked: boolean;
}

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function tokenError(status: number, error: string, description: string): Response {
  return new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/[A-Za-z0-9/_-]*$/;

export class OAuthFake {
  readonly clients = new Map<string, FakeOAuthClient>();
  /** Token endpoint calls by grant type. */
  readonly calls = { authorizationCode: 0, refreshToken: 0 };
  /** Delay before answering a refresh, to test single-flight. */
  refreshDelayMs = 0;
  /** Fail the next N token requests with 503 (transient). */
  failNext = 0;

  #held: { reached: () => void; answer: Promise<'invalid_grant' | undefined> } | null = null;
  readonly #options: OAuthFakeOptions;
  #codes = new Map<string, PendingCode>();
  /** Scopes granted so far per client (the fake has one user per client). */
  #consented = new Map<string, Set<string>>();
  #grants = new Map<string, Grant>();
  #counter = 0;

  constructor(options: OAuthFakeOptions = {}) {
    this.#options = options;
    for (const client of options.clients ?? []) this.clients.set(client.clientId, client);
  }

  registerClient(client: FakeOAuthClient): void {
    this.clients.set(client.clientId, client);
  }

  /** Every refresh token now answers `invalid_grant` (the user revoked access). */
  revokeAll(): void {
    for (const grant of this.#grants.values()) grant.revoked = true;
  }

  /**
   * Holds the next refresh request. `reached` settles once it has arrived; `release` answers it
   * normally, or with `invalid_grant` whatever the state of its grant.
   */
  holdRefresh(): { reached: Promise<void>; release: (answer?: 'invalid_grant') => void } {
    let reached!: () => void;
    let release!: (answer?: 'invalid_grant') => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    const answer = new Promise<'invalid_grant' | undefined>((resolve) => (release = resolve));
    this.#held = { reached, answer };
    return { reached: arrived, release };
  }

  /** Live (not revoked) refresh tokens. */
  get activeRefreshTokens(): number {
    return [...this.#grants.values()].filter((grant) => !grant.revoked).length;
  }

  /**
   * The user approves the consent screen for `authorizeUrl`: returns the URL the browser is
   * redirected to (`redirect_uri?code=...&state=...`), or `?error=...` for an invalid request
   * whose redirect URI is valid. Throws when the redirect URI itself is not registered (a real
   * server shows an error page instead of redirecting).
   */
  authorize(
    authorizeUrl: string,
    options: { deny?: boolean; decline?: readonly string[] } = {},
  ): string {
    const url = new URL(authorizeUrl);
    const query = url.searchParams;
    const clientId = query.get('client_id') ?? '';
    const redirectUri = query.get('redirect_uri') ?? '';
    const client = this.clients.get(clientId);
    if (!client) throw new Error('fake authorize: unknown client_id');
    if (!this.#redirectAllowed(client, redirectUri)) {
      throw new Error('fake authorize: redirect_uri is not registered');
    }
    const back = new URL(redirectUri);
    const state = query.get('state');
    if (state !== null) back.searchParams.set('state', state);
    const fail = (error: string) => {
      back.searchParams.set('error', error);
      return back.toString();
    };
    if (options.deny) return fail('access_denied');
    if (query.get('response_type') !== 'code') return fail('unsupported_response_type');
    const challenge = query.get('code_challenge');
    if (!challenge || query.get('code_challenge_method') !== 'S256') return fail('invalid_request');
    // Granular consent: the user may untick requested scopes. With `include_granted_scopes`
    // (Google's incremental authorization) the grant also carries what this client was granted
    // before.
    const declined = new Set(options.decline ?? []);
    const granted = (query.get('scope') ?? '')
      .split(/\s+/)
      .filter((scope) => scope !== '' && !declined.has(scope));
    const consented = this.#consented.get(clientId) ?? new Set<string>();
    if (query.get('include_granted_scopes') === 'true') {
      for (const scope of consented) if (!granted.includes(scope)) granted.push(scope);
    }
    for (const scope of granted) consented.add(scope);
    this.#consented.set(clientId, consented);
    const code = `code-${++this.#counter}-${base64url(randomBytes(12))}`;
    this.#codes.set(code, {
      clientId,
      redirectUri,
      challenge,
      scope: granted.join(' '),
      used: false,
    });
    back.searchParams.set('code', code);
    return back.toString();
  }

  /** Serves a token endpoint request (`application/x-www-form-urlencoded` POST). */
  async handleToken(request: Request): Promise<Response> {
    if (request.method !== 'POST') return tokenError(405, 'invalid_request', 'POST only');
    if (this.failNext > 0) {
      this.failNext -= 1;
      return tokenError(503, 'temporarily_unavailable', 'Injected fault');
    }
    const form = new URLSearchParams(await request.text());
    const client = this.clients.get(form.get('client_id') ?? '');
    if (!client) return tokenError(401, 'invalid_client', 'Unknown client');
    if (client.clientSecret !== undefined && form.get('client_secret') !== client.clientSecret) {
      return tokenError(401, 'invalid_client', 'Bad client secret');
    }
    switch (form.get('grant_type')) {
      case 'authorization_code':
        this.calls.authorizationCode += 1;
        return this.#exchange(client, form);
      case 'refresh_token':
        this.calls.refreshToken += 1;
        if (this.refreshDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.refreshDelayMs));
        }
        if (this.#held) {
          const held = this.#held;
          this.#held = null;
          held.reached();
          if ((await held.answer) === 'invalid_grant') {
            return tokenError(400, 'invalid_grant', 'Token has been expired or revoked.');
          }
        }
        return this.#refresh(client, form);
      default:
        return tokenError(400, 'unsupported_grant_type', 'Unsupported grant type');
    }
  }

  #redirectAllowed(client: FakeOAuthClient, redirectUri: string): boolean {
    if (client.redirectUris === 'loopback') return LOOPBACK.test(redirectUri);
    return client.redirectUris.includes(redirectUri);
  }

  #exchange(client: FakeOAuthClient, form: URLSearchParams): Response {
    const code = this.#codes.get(form.get('code') ?? '');
    if (!code || code.used || code.clientId !== client.clientId) {
      return tokenError(400, 'invalid_grant', 'Bad or used code');
    }
    code.used = true;
    if (form.get('redirect_uri') !== code.redirectUri) {
      return tokenError(400, 'invalid_grant', 'redirect_uri mismatch');
    }
    const verifier = form.get('code_verifier') ?? '';
    const expected = base64url(createHash('sha256').update(verifier).digest());
    if (verifier.length < 43 || expected !== code.challenge) {
      return tokenError(400, 'invalid_grant', 'PKCE verification failed');
    }
    const refreshToken = this.#newGrant(client.clientId, code.scope);
    return this.#tokens(code.scope, refreshToken);
  }

  #refresh(client: FakeOAuthClient, form: URLSearchParams): Response {
    const token = form.get('refresh_token') ?? '';
    const grant = this.#grants.get(token);
    if (!grant || grant.revoked || grant.clientId !== client.clientId) {
      return tokenError(400, 'invalid_grant', 'Token has been expired or revoked.');
    }
    let rotated: string | undefined;
    if (this.#options.rotateRefreshTokens) {
      grant.revoked = true;
      rotated = this.#newGrant(client.clientId, grant.scope);
    }
    return this.#tokens(grant.scope, rotated);
  }

  #newGrant(clientId: string, scope: string): string {
    const token = `${this.#options.prefix ?? 'fake'}-refresh-${++this.#counter}-${base64url(randomBytes(12))}`;
    this.#grants.set(token, { clientId, scope, revoked: false });
    return token;
  }

  #tokens(scope: string, refreshToken: string | undefined): Response {
    const accessToken = `${this.#options.prefix ?? 'fake'}-access-${++this.#counter}-${base64url(randomBytes(12))}`;
    this.#options.onAccessToken?.(accessToken);
    return new Response(
      JSON.stringify({
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: this.#options.accessTokenTtlSeconds ?? 3599,
        scope,
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
      }),
      { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
    );
  }
}

/** Google's token endpoint host and path, as the fakes route them. */
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const MICROSOFT_LOGIN_ORIGIN = 'https://login.microsoftonline.com';
