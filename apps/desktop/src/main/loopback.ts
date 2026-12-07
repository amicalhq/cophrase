// SPDX-License-Identifier: AGPL-3.0-only

// The OAuth loopback listener (RFC 8252 section 7.3): the one exception to "the app opens no TCP
// port". During a desktop sign-in the main process listens on 127.0.0.1 only, on a random port,
// for exactly one callback, then closes; it also closes after a timeout. A callback counts only
// when it is a GET to the callback path, with `Host: 127.0.0.1:<port>` and the flow's `state`
// (set with `expectState` once the flow has started); anything else gets a 404 and the
// listener keeps waiting, so a stray or forged request cannot end the sign-in.
// The query is handed to the embedded server, which checks `state` and holds the PKCE verifier.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const LOOPBACK_HOST = '127.0.0.1';
export const CALLBACK_PATH = '/callback';
export const DEFAULT_LOOPBACK_TIMEOUT_MS = 5 * 60_000;

export class LoopbackTimeout extends Error {
  constructor() {
    super('The sign-in timed out');
    this.name = 'LoopbackTimeout';
  }
}

export class LoopbackClosed extends Error {
  constructor() {
    super('The sign-in was cancelled');
    this.name = 'LoopbackClosed';
  }
}

export interface LoopbackListener {
  /** `http://127.0.0.1:<port>/callback`, registered as the flow's redirect URI. */
  redirectUri: string;
  port: number;
  /** The callback's query; rejects on timeout or close. */
  callback: Promise<URLSearchParams>;
  /** The flow's `state`; until it is set every request is refused. */
  expectState(state: string): void;
  /** Stops listening (idempotent); a pending `callback` rejects with LoopbackClosed. */
  close(): void;
  /** Resolves when the socket is closed. */
  closed: Promise<void>;
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>CoPhrase</title></head>
<body style="font-family:system-ui,sans-serif;margin:3rem"><p>You can close this window and return to CoPhrase.</p></body></html>`;

function send(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  });
  response.end(body);
}

export async function openLoopbackListener(
  options: { timeoutMs?: number } = {},
): Promise<LoopbackListener> {
  let settle: { resolve: (query: URLSearchParams) => void; reject: (error: Error) => void };
  const callback = new Promise<URLSearchParams>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // Callers may close without awaiting the callback.
  callback.catch(() => {});
  let done = false;
  let expectedState: string | undefined;
  const expected: { host?: string } = {};
  const timeout: { timer?: NodeJS.Timeout } = {};

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', `http://${LOOPBACK_HOST}`);
    if (
      done ||
      request.method !== 'GET' ||
      url.pathname !== CALLBACK_PATH ||
      expected.host === undefined ||
      request.headers.host !== expected.host ||
      expectedState === undefined ||
      url.searchParams.get('state') !== expectedState
    ) {
      send(response, 404, '');
      return;
    }
    done = true;
    send(response, 200, PAGE);
    settle.resolve(url.searchParams);
    // One callback only: stop listening once the page is written.
    response.on('finish', () => finish());
  });
  server.keepAliveTimeout = 1;
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;

  let closedResolve: () => void;
  const closed = new Promise<void>((resolve) => {
    closedResolve = resolve;
  });
  let closing = false;
  const finish = (error?: Error) => {
    if (timeout.timer) clearTimeout(timeout.timer);
    if (!done) {
      done = true;
      settle.reject(error ?? new LoopbackClosed());
    }
    if (closing) return;
    closing = true;
    server.close(() => closedResolve());
    server.closeAllConnections();
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: LOOPBACK_HOST, port: 0, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  expected.host = `${LOOPBACK_HOST}:${port}`;
  timeout.timer = setTimeout(
    () => finish(new LoopbackTimeout()),
    options.timeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS,
  );
  return {
    redirectUri: `http://${LOOPBACK_HOST}:${port}${CALLBACK_PATH}`,
    port,
    callback,
    expectState(state) {
      expectedState = state;
    },
    close: () => finish(),
    closed,
  };
}
