// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createGmailAdapter } from './gmail/adapter.ts';
import { GmailFake } from './gmail/fake.ts';
import { createGraphAdapter } from './graph/adapter.ts';
import { GraphFake } from './graph/fake.ts';

const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function authorizeUrl(params: Record<string, string>): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

async function token(fetch: typeof globalThis.fetch, url: string, form: Record<string, string>) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
  return { status: response.status, body: (await response.json()) as Record<string, string> };
}

describe('OAuth token endpoints in the fakes', () => {
  it('Gmail: code exchange with PKCE, then the API accepts the issued token', async () => {
    const fake = new GmailFake({
      oauth: { clients: [{ clientId: 'app', redirectUris: 'loopback' }] },
    });
    const redirect = fake.oauth.authorize(
      authorizeUrl({
        client_id: 'app',
        redirect_uri: 'http://127.0.0.1:5000/callback',
        response_type: 'code',
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
        state: 's1',
      }),
    );
    const back = new URL(redirect);
    expect(back.searchParams.get('state')).toBe('s1');
    const code = back.searchParams.get('code')!;
    const form = {
      grant_type: 'authorization_code',
      client_id: 'app',
      code,
      redirect_uri: 'http://127.0.0.1:5000/callback',
      code_verifier: VERIFIER,
    };
    const wrongVerifier = await token(fake.fetch, 'https://oauth2.googleapis.com/token', {
      ...form,
      code_verifier: 'w'.repeat(43),
    });
    expect(wrongVerifier.body.error).toBe('invalid_grant');
    // A failed attempt burns the code, as a real server does.
    const replay = await token(fake.fetch, 'https://oauth2.googleapis.com/token', form);
    expect(replay.body.error).toBe('invalid_grant');

    const second = new URL(
      fake.oauth.authorize(
        authorizeUrl({
          client_id: 'app',
          redirect_uri: 'http://127.0.0.1:5000/callback',
          response_type: 'code',
          code_challenge: CHALLENGE,
          code_challenge_method: 'S256',
        }),
      ),
    );
    const ok = await token(fake.fetch, 'https://oauth2.googleapis.com/token', {
      ...form,
      code: second.searchParams.get('code')!,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.refresh_token).toBeTruthy();
    const accessToken = ok.body.access_token!;
    const adapter = createGmailAdapter({
      credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(accessToken) },
      fetch: fake.fetch,
    });
    await expect(adapter.getProfile()).resolves.toMatchObject({ address: fake.address });

    const refreshed = await token(fake.fetch, 'https://oauth2.googleapis.com/token', {
      grant_type: 'refresh_token',
      client_id: 'app',
      refresh_token: ok.body.refresh_token!,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.refresh_token).toBeUndefined();
    fake.oauth.revokeAll();
    const revoked = await token(fake.fetch, 'https://oauth2.googleapis.com/token', {
      grant_type: 'refresh_token',
      client_id: 'app',
      refresh_token: ok.body.refresh_token!,
    });
    expect(revoked.status).toBe(400);
    expect(revoked.body.error).toBe('invalid_grant');
  });

  it('refuses unregistered redirect URIs and plain PKCE', () => {
    const fake = new GmailFake({
      oauth: { clients: [{ clientId: 'web', redirectUris: ['http://localhost:8080/cb'] }] },
    });
    expect(() =>
      fake.oauth.authorize(
        authorizeUrl({ client_id: 'web', redirect_uri: 'http://localhost:8080/cb/' }),
      ),
    ).toThrow(/redirect_uri/);
    const plain = new URL(
      fake.oauth.authorize(
        authorizeUrl({
          client_id: 'web',
          redirect_uri: 'http://localhost:8080/cb',
          response_type: 'code',
          code_challenge: VERIFIER,
          code_challenge_method: 'plain',
        }),
      ),
    );
    expect(plain.searchParams.get('error')).toBe('invalid_request');
  });

  it('Graph: rotates refresh tokens and the API accepts the new access token', async () => {
    const fake = new GraphFake({
      oauth: { clients: [{ clientId: 'ms', redirectUris: 'loopback' }] },
    });
    const back = new URL(
      fake.oauth.authorize(
        authorizeUrl({
          client_id: 'ms',
          redirect_uri: 'http://127.0.0.1:6000/callback',
          response_type: 'code',
          code_challenge: CHALLENGE,
          code_challenge_method: 'S256',
        }),
      ),
    );
    const url = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
    const ok = await token(fake.fetch, url, {
      grant_type: 'authorization_code',
      client_id: 'ms',
      code: back.searchParams.get('code')!,
      redirect_uri: 'http://127.0.0.1:6000/callback',
      code_verifier: VERIFIER,
    });
    expect(ok.status).toBe(200);
    const refreshed = await token(fake.fetch, url, {
      grant_type: 'refresh_token',
      client_id: 'ms',
      refresh_token: ok.body.refresh_token!,
    });
    expect(refreshed.body.refresh_token).toBeTruthy();
    expect(refreshed.body.refresh_token).not.toBe(ok.body.refresh_token);
    const old = await token(fake.fetch, url, {
      grant_type: 'refresh_token',
      client_id: 'ms',
      refresh_token: ok.body.refresh_token!,
    });
    expect(old.body.error).toBe('invalid_grant');
    const accessToken = refreshed.body.access_token!;
    const adapter = createGraphAdapter(
      {
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(accessToken) },
        fetch: fake.fetch,
      },
      { baseUrl: fake.baseUrl },
    );
    await expect(adapter.getProfile()).resolves.toMatchObject({ address: fake.address });
  });

  it('grants what the user kept ticked, plus earlier grants with include_granted_scopes', async () => {
    const fake = new GmailFake({
      oauth: { clients: [{ clientId: 'app', redirectUris: 'loopback' }] },
    });
    const redirectUri = 'http://127.0.0.1:5000/callback';
    const grant = async (params: Record<string, string>, decline: string[] = []) => {
      const back = new URL(
        fake.oauth.authorize(
          authorizeUrl({
            client_id: 'app',
            redirect_uri: redirectUri,
            response_type: 'code',
            code_challenge: CHALLENGE,
            code_challenge_method: 'S256',
            ...params,
          }),
          { decline },
        ),
      );
      const { body } = await token(fake.fetch, 'https://oauth2.googleapis.com/token', {
        grant_type: 'authorization_code',
        client_id: 'app',
        code: back.searchParams.get('code')!,
        redirect_uri: redirectUri,
        code_verifier: VERIFIER,
      });
      return body.scope!.split(' ');
    };
    expect(await grant({ scope: 'mail calendar contacts' }, ['calendar'])).toEqual([
      'mail',
      'contacts',
    ]);
    // Incremental: only calendar asked, earlier scopes carried along.
    expect(await grant({ scope: 'calendar', include_granted_scopes: 'true' })).toEqual([
      'calendar',
      'mail',
      'contacts',
    ]);
    // Without the flag the grant is only what was asked.
    expect(await grant({ scope: 'calendar' })).toEqual(['calendar']);
  });
});
