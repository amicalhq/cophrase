// SPDX-License-Identifier: AGPL-3.0-only

import { ServerEvent, type TransportRequest, type TransportResponse } from '@cophrase/contracts';
import type { ConnectionAwareTransport, ConnectionState } from './connection.ts';
import { TransportError } from './errors.ts';

export interface HttpTransportOptions {
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Defaults to the global `EventSource`. When neither exists, `subscribe` delivers nothing. */
  EventSource?: typeof EventSource;
  /** Defaults to `include`, so cookies are sent on cross-origin requests. */
  credentials?: RequestCredentials;
  /** Extra headers on every request. */
  headers?: Record<string, string>;
  /** Delay before reopening an event stream the browser gave up on. Default 5000 ms. */
  reconnectDelayMs?: number;
  /**
   * Abort requests (including reading the body) after this long, so a stalled request
   * cannot wedge callers such as the sync loop. Default 30000 ms; 0 disables.
   */
  timeoutMs?: number;
  /**
   * Names of named SSE events (`event: <name>`) to accept besides `SERVER_EVENT_NAMES`, for
   * events a server module adds. Unnamed events are accepted whatever their type.
   */
  eventNames?: readonly string[];
}

/** The server events every server may send, by name. */
export const SERVER_EVENT_NAMES = [
  'changes',
  'capabilities',
  'scopes_revoked',
  'scopes_granted',
  'ai_chat',
  'workspace_added',
  'workspace_removed',
  'workspace_changed',
] as const;

/** The HTTP transport; `registerEventName` accepts one more named SSE event. */
export interface HttpTransport extends ConnectionAwareTransport {
  /**
   * Accept named SSE events of this name too (see `HttpTransportOptions.eventNames`), now and on
   * every stream opened later. Returns a function that stops accepting it.
   */
  registerEventName(name: string): () => void;
}

/**
 * HTTP transport: JSON over `fetch`, server events over SSE (`GET /v1/events`),
 * blobs as absolute HTTP URLs. One `EventSource` is shared by all subscribers and closed
 * when the last one unsubscribes.
 */
export function createHttpTransport(
  baseUrl: string,
  options: HttpTransportOptions = {},
): HttpTransport {
  const base = baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const EventSourceImpl = options.EventSource ?? globalThis.EventSource;
  const credentials = options.credentials ?? 'include';
  const reconnectDelayMs = options.reconnectDelayMs ?? 5000;
  const timeoutMs = options.timeoutMs ?? 30_000;

  const eventListeners = new Set<(event: ServerEvent) => void>();
  const connectionListeners = new Set<(state: ConnectionState) => void>();
  let source: EventSource | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let connection: ConnectionState = 'closed';
  const eventNames = new Set<string>([...SERVER_EVENT_NAMES, ...(options.eventNames ?? [])]);
  const onMessage = (event: MessageEvent) => deliver(String(event.data));

  const url = (path: string) => `${base}${path.startsWith('/') ? path : `/${path}`}`;

  function setConnection(state: ConnectionState) {
    if (state === connection) return;
    connection = state;
    for (const listener of connectionListeners) listener(state);
  }

  function deliver(raw: string) {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = ServerEvent.safeParse(json);
    // A module's (dotted) event reaches every listener; a malformed one is dropped.
    if (!parsed.success) return;
    for (const listener of eventListeners) listener(parsed.data);
  }

  function open() {
    if (source || !EventSourceImpl) return;
    const es = new EventSourceImpl(url('/v1/events'), {
      withCredentials: credentials === 'include',
    });
    source = es;
    es.addEventListener('message', onMessage);
    // Servers may name events (`event: changes`) or send them unnamed; accept both.
    for (const name of eventNames) es.addEventListener(name, onMessage as EventListener);
    es.addEventListener('open', () => setConnection('open'));
    es.addEventListener('error', () => {
      setConnection('closed');
      // CLOSED means the browser will not retry (e.g. a 4xx); retry ourselves.
      if (es.readyState === 2 && source === es) {
        es.close();
        source = undefined;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          if (eventListeners.size > 0) open();
        }, reconnectDelayMs);
      }
    });
  }

  function close() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    source?.close();
    source = undefined;
    setConnection('closed');
  }

  return {
    async request(request: TransportRequest): Promise<TransportResponse> {
      const headers: Record<string, string> = {
        accept: 'application/json',
        ...options.headers,
        ...request.headers,
      };
      const init: RequestInit = { method: request.method, credentials, headers };
      if (request.body instanceof Uint8Array || request.body instanceof ArrayBuffer) {
        // Raw bytes (upload parts) are sent as they are.
        headers['content-type'] = 'application/octet-stream';
        init.body = request.body as BodyInit;
      } else if (request.body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(request.body);
      }
      const controller = new AbortController();
      init.signal = controller.signal;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Race a timer as well as aborting, so a fetch that ignores its signal still settles.
      const timedOut =
        timeoutMs > 0
          ? new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort();
                reject(new TransportError(`Request ${request.method} ${request.path} timed out`));
              }, timeoutMs);
            })
          : undefined;
      timedOut?.catch(() => {}); // Handled via guard(); avoid an unhandled rejection between awaits.
      const guard = <T>(promise: Promise<T>): Promise<T> =>
        timedOut ? Promise.race([promise, timedOut]) : promise;

      try {
        let response: Response;
        try {
          response = await guard(doFetch(url(request.path), init));
        } catch (error) {
          if (error instanceof TransportError) throw error;
          throw new TransportError(`Request to ${request.path} failed`, error);
        }
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
        let text: string;
        try {
          text = await guard(response.text());
        } catch (error) {
          if (error instanceof TransportError) throw error;
          throw new TransportError(`Reading the response to ${request.path} failed`, error);
        }
        let body: unknown = null;
        if (text.length > 0) {
          const isJson = (responseHeaders['content-type'] ?? '').includes('json');
          try {
            body = isJson ? JSON.parse(text) : text;
          } catch {
            body = text;
          }
        }
        return { status: response.status, headers: responseHeaders, body };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },

    subscribe(onEvent) {
      eventListeners.add(onEvent);
      open();
      return () => {
        eventListeners.delete(onEvent);
        if (eventListeners.size === 0) close();
      };
    },

    onConnection(listener) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },

    blobUrl(path: string): string {
      return url(path);
    },

    registerEventName(name: string) {
      const added = !eventNames.has(name);
      if (added) {
        eventNames.add(name);
        source?.addEventListener(name, onMessage as EventListener);
      }
      return () => {
        if (!added) return;
        eventNames.delete(name);
        source?.removeEventListener(name, onMessage as EventListener);
      };
    },
  };
}
