// SPDX-License-Identifier: AGPL-3.0-only

// Desktop OAuth: the main process opens the loopback listener, asks the embedded server to start
// a flow for that redirect, opens the consent page in the system browser, checks that the
// callback carries the flow's `state`, and hands code and state back to the server, which owns
// the PKCE verifier, exchanges the code and stores the tokens. Main sees the authorization code
// (useless without the verifier) and never a token; the renderer gets only the mailbox id.
import {
  PORT_PROTOCOL_VERSION,
  type PortRequestMessage,
  type PortResponseMessage,
} from '@cophrase/client';
import type { TransportRequest, TransportResponse } from '@cophrase/contracts';
import { isObject, type InternalPort } from '../shared/ports.ts';
import { openLoopbackListener, type LoopbackListener } from './loopback.ts';

export type OAuthLinkProvider = 'gmail' | 'microsoft';

export type ServerRequest = (request: TransportRequest) => Promise<TransportResponse>;

/** Requests to the embedded server over a client port pair the main process owns. */
export function createPortRequester(
  port: InternalPort,
  options: { timeoutMs?: number } = {},
): { request: ServerRequest; close: () => void } {
  const pending = new Map<
    string,
    { resolve: (response: TransportResponse) => void; reject: (error: Error) => void }
  >();
  let next = 1;
  const stop = port.onMessage((data) => {
    if (!isObject(data) || data.v !== PORT_PROTOCOL_VERSION || typeof data.id !== 'string') return;
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.kind === 'response') entry.resolve((data as unknown as PortResponseMessage).response);
    else entry.reject(new Error('The embedded server could not answer'));
  });
  return {
    request(request) {
      const id = `main-${next++}`;
      return new Promise<TransportResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('The embedded server did not answer'));
        }, options.timeoutMs ?? 60_000);
        pending.set(id, {
          resolve: (response) => {
            clearTimeout(timer);
            resolve(response);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        const message: PortRequestMessage = {
          v: PORT_PROTOCOL_VERSION,
          kind: 'request',
          id,
          request,
        };
        port.post(message);
      });
    },
    close() {
      stop();
      for (const entry of pending.values()) entry.reject(new Error('Closed'));
      pending.clear();
    },
  };
}

/** A sign-in failure the renderer may show; `code` comes from the server or this bridge. */
export class OAuthLinkError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'OAuthLinkError';
    this.code = code;
  }
}

function failure(response: TransportResponse, fallback: string): OAuthLinkError {
  const body = isObject(response.body) ? response.body : {};
  const details = isObject(body.details) ? body.details : {};
  const code =
    typeof details.reason === 'string'
      ? details.reason
      : typeof body.code === 'string'
        ? body.code
        : 'failed';
  const message = typeof body.message === 'string' ? body.message : fallback;
  return new OAuthLinkError(code, message);
}

export interface DesktopOAuthOptions {
  provider: OAuthLinkProvider;
  request: ServerRequest;
  /** Opens the consent page in the system browser (validated by the caller). */
  openExternal: (url: string) => Promise<void>;
  loginHint?: string;
  /** One of the person's saved OAuth clients to sign in with; the built-in one when omitted. */
  oauthClientId?: string;
  /**
   * The start route; default `/v1/mail/oauth/<provider>/start`. "Connect calendar" for a linked
   * mailbox starts at `/v1/mail/mailboxes/<id>/oauth/calendar/start` (no login hint there).
   */
  startPath?: string;
  /** Aborting closes the listener; the flow ends with `cancelled`. */
  signal?: AbortSignal;
  /** Injected for tests. */
  listen?: () => Promise<LoopbackListener>;
}

export async function runDesktopOAuth(
  options: DesktopOAuthOptions,
): Promise<{ mailboxId: string }> {
  const listener = await (options.listen ?? (() => openLoopbackListener()))();
  const abort = () => listener.close();
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    if (options.signal?.aborted) throw new OAuthLinkError('cancelled', 'The sign-in was cancelled');
    const started = await options.request({
      method: 'POST',
      path: options.startPath ?? `/v1/mail/oauth/${options.provider}/start`,
      body: {
        client: 'desktop',
        redirectUri: listener.redirectUri,
        ...(options.loginHint && !options.startPath ? { loginHint: options.loginHint } : {}),
        // "Connect calendar" signs in with the client the mailbox was linked with.
        ...(options.oauthClientId && !options.startPath
          ? { oauthClientId: options.oauthClientId }
          : {}),
      },
    });
    if (started.status !== 200 || !isObject(started.body)) {
      throw failure(started, 'Sign-in could not start');
    }
    const { flowId, authorizeUrl, redirectUri } = started.body;
    if (
      typeof flowId !== 'string' ||
      typeof authorizeUrl !== 'string' ||
      redirectUri !== listener.redirectUri
    ) {
      throw new OAuthLinkError('failed', 'Sign-in could not start');
    }
    const expectedState = new URL(authorizeUrl).searchParams.get('state');
    if (!expectedState) throw new OAuthLinkError('failed', 'Sign-in could not start');
    listener.expectState(expectedState);
    await options.openExternal(authorizeUrl);

    const query = await listener.callback.catch((error: unknown) => {
      throw new OAuthLinkError(
        error instanceof Error && error.name === 'LoopbackTimeout' ? 'timeout' : 'cancelled',
        error instanceof Error ? error.message : 'The sign-in was cancelled',
      );
    });
    // A callback for another sign-in (or a forged one) never reaches the server.
    if (query.get('state') !== expectedState) {
      throw new OAuthLinkError('invalid_flow', 'The sign-in response did not match');
    }
    const code = query.get('code');
    const error = query.get('error');
    const completed = await options.request({
      method: 'POST',
      path: '/v1/mail/oauth/complete',
      body: {
        flowId,
        state: expectedState,
        ...(code ? { code } : {}),
        ...(error ? { error: error.slice(0, 200) } : {}),
      },
    });
    if (completed.status !== 200 || !isObject(completed.body)) {
      throw failure(completed, 'Sign-in failed');
    }
    const { mailboxId } = completed.body;
    if (typeof mailboxId !== 'string') throw new OAuthLinkError('failed', 'Sign-in failed');
    return { mailboxId };
  } finally {
    options.signal?.removeEventListener('abort', abort);
    listener.close();
  }
}

/** Only provider consent pages open from a sign-in: https on a known authorization host. */
export const AUTHORIZE_HOSTS: ReadonlySet<string> = new Set([
  'accounts.google.com',
  'login.microsoftonline.com',
]);

export function isAuthorizeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      AUTHORIZE_HOSTS.has(parsed.hostname) &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.port === ''
    );
  } catch {
    return false;
  }
}
