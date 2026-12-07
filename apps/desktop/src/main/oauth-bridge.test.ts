// SPDX-License-Identifier: AGPL-3.0-only

import type { TransportRequest, TransportResponse } from '@cophrase/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isObject } from '../shared/ports.ts';
import { portPair } from '../shared/test-ports.ts';
import { createPortRequester, isAuthorizeUrl, runDesktopOAuth } from './oauth-bridge.ts';

const FLOW = 'oaf_01kabcdefghjkmnpqrstvwxyz0';

function json(status: number, body: unknown): TransportResponse {
  return { status, headers: { 'content-type': 'application/json' }, body };
}

/** A stand-in embedded server: start returns a consent URL carrying `state`. */
function fakeServer(options: { completeStatus?: number; state?: string } = {}) {
  const requests: TransportRequest[] = [];
  const request = vi.fn((req: TransportRequest): Promise<TransportResponse> => {
    requests.push(req);
    if (req.path === '/v1/mail/oauth/gmail/start') {
      const body = req.body as { redirectUri: string };
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.searchParams.set('state', options.state ?? 'expected-state');
      url.searchParams.set('redirect_uri', body.redirectUri);
      return Promise.resolve(
        json(200, { flowId: FLOW, authorizeUrl: url.toString(), redirectUri: body.redirectUri }),
      );
    }
    if (req.path === '/v1/mail/oauth/complete') {
      return Promise.resolve(
        options.completeStatus && options.completeStatus !== 200
          ? json(options.completeStatus, {
              code: 'provider_error',
              message: 'The provider refused the sign-in',
              details: { reason: 'exchange_failed' },
            })
          : json(200, { mailboxId: 'mbx_01kabcdefghjkmnpqrstvwxyz0' }),
      );
    }
    return Promise.resolve(json(404, { code: 'not_found', message: 'nope' }));
  });
  return { request, requests };
}

/** The system browser: follows the consent page back to the loopback redirect. */
function browser(query: (state: string) => string) {
  return vi.fn(async (authorizeUrl: string) => {
    const url = new URL(authorizeUrl);
    const redirect = url.searchParams.get('redirect_uri')!;
    // Not awaited: the bridge waits for the callback after openExternal returns.
    void fetch(`${redirect}?${query(url.searchParams.get('state')!)}`).then((r) => r.text());
    return Promise.resolve();
  });
}

describe('desktop OAuth bridge', () => {
  it('starts a loopback flow, checks state and hands code and state to the server', async () => {
    const server = fakeServer();
    const openExternal = browser((state) => `code=the-code&state=${state}`);
    const result = await runDesktopOAuth({
      provider: 'gmail',
      request: server.request,
      openExternal,
    });
    expect(result).toEqual({ mailboxId: 'mbx_01kabcdefghjkmnpqrstvwxyz0' });
    const [start, complete] = server.requests;
    expect(start!.body).toMatchObject({ client: 'desktop' });
    expect((start!.body as { redirectUri: string }).redirectUri).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
    );
    expect(complete!.body).toEqual({ flowId: FLOW, state: 'expected-state', code: 'the-code' });
    expect(openExternal).toHaveBeenCalledOnce();
  });

  it('signs in with a saved OAuth client when one is named, but not for "Connect calendar"', async () => {
    const own = 'oac_01kabcdefghjkmnpqrstvwxyz0';
    const server = fakeServer();
    await runDesktopOAuth({
      provider: 'gmail',
      request: server.request,
      openExternal: browser((state) => `code=the-code&state=${state}`),
      oauthClientId: own,
    });
    expect(server.requests[0]!.body).toMatchObject({ client: 'desktop', oauthClientId: own });

    // The calendar route takes the client from the mailbox and refuses any other field.
    const calendar = '/v1/mail/mailboxes/mbx_01kabcdefghjkmnpqrstvwxyz0/oauth/calendar/start';
    const refused = fakeServer();
    await expect(
      runDesktopOAuth({
        provider: 'gmail',
        request: refused.request,
        openExternal: browser((state) => `code=the-code&state=${state}`),
        oauthClientId: own,
        startPath: calendar,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(refused.requests[0]!.path).toBe(calendar);
    expect(refused.requests[0]!.body).not.toHaveProperty('oauthClientId');
  });

  it('ignores a callback with another state and waits for the real one', async () => {
    const server = fakeServer();
    const statuses: number[] = [];
    const openExternal = vi.fn((authorizeUrl: string) => {
      const url = new URL(authorizeUrl);
      const redirect = url.searchParams.get('redirect_uri')!;
      const state = url.searchParams.get('state')!;
      void (async () => {
        statuses.push((await fetch(`${redirect}?code=stolen&state=forged`)).status);
        statuses.push((await fetch(`${redirect}?code=real&state=${state}`)).status);
      })();
      return Promise.resolve();
    });
    await runDesktopOAuth({ provider: 'gmail', request: server.request, openExternal });
    await vi.waitFor(() => expect(statuses).toEqual([404, 200]));
    expect(server.requests.map((r) => r.path)).toEqual([
      '/v1/mail/oauth/gmail/start',
      '/v1/mail/oauth/complete',
    ]);
    expect((server.requests[1]!.body as { code: string }).code).toBe('real');
  });

  it('passes consent errors to the server and reports its reason', async () => {
    const server = fakeServer({ completeStatus: 502 });
    const openExternal = browser((state) => `error=access_denied&state=${state}`);
    await expect(
      runDesktopOAuth({ provider: 'gmail', request: server.request, openExternal }),
    ).rejects.toMatchObject({ code: 'exchange_failed' });
    expect(server.requests[1]!.body).toEqual({
      flowId: FLOW,
      state: 'expected-state',
      error: 'access_denied',
    });
  });

  it('cancels and closes the listener when aborted', async () => {
    const server = fakeServer();
    const controller = new AbortController();
    const openExternal = vi.fn(() => {
      setTimeout(() => controller.abort(), 10);
      return Promise.resolve();
    });
    await expect(
      runDesktopOAuth({
        provider: 'gmail',
        request: server.request,
        openExternal,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    const redirect = (server.requests[0]!.body as { redirectUri: string }).redirectUri;
    await expect(fetch(redirect)).rejects.toThrow();
  });

  it('opens only https consent pages on provider hosts', () => {
    expect(isAuthorizeUrl('https://accounts.google.com/o/oauth2/v2/auth?x=1')).toBe(true);
    expect(isAuthorizeUrl('https://login.microsoftonline.com/common/oauth2/v2.0/authorize')).toBe(
      true,
    );
    for (const url of [
      'http://accounts.google.com/o/oauth2/v2/auth',
      'https://accounts.google.com.evil.test/',
      'https://user@accounts.google.com/',
      'https://accounts.google.com:8443/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'not a url',
    ]) {
      expect(isAuthorizeUrl(url)).toBe(false);
    }
  });
});

describe('port requester', () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  it('speaks the port protocol to the embedded server', async () => {
    const pair = portPair();
    close = pair.close;
    pair.b.onMessage((data) => {
      if (!isObject(data) || data.kind !== 'request') return;
      pair.b.post({
        v: 1,
        kind: 'response',
        id: data.id,
        response: json(200, { echo: (data.request as TransportRequest).path }),
      });
    });
    const requester = createPortRequester(pair.a);
    const response = await requester.request({ method: 'GET', path: '/v1/session' });
    expect(response.body).toEqual({ echo: '/v1/session' });
    requester.close();
  });
});
