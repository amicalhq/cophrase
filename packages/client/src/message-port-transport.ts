// SPDX-License-Identifier: AGPL-3.0-only

import {
  ServerEvent,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from '@cophrase/contracts';
import type { ConnectionAwareTransport, ConnectionState } from './connection.ts';
import { TransportError } from './errors.ts';

/**
 * MessagePort protocol, version 1. Used in the desktop app between the renderer and
 * the embedded server. All messages are structured-clone friendly plain objects tagged
 * with `v` and `kind`.
 *
 * Request channel (both directions on one port):
 *   client → server  `{ v: 1, kind: 'request', id, request: TransportRequest }`
 *   server → client  `{ v: 1, kind: 'response', id, response: TransportResponse }`
 *                    `{ v: 1, kind: 'error', id, error: { message } }` when the request could not
 *                    be dispatched at all. API errors are ordinary responses with a 4xx/5xx status.
 * `id` is chosen by the client and unique per port; the server echoes it.
 *
 * Event channel (server → client only; may be the same port or a dedicated one):
 *   `{ v: 1, kind: 'event', event: ServerEvent }`
 *   `{ v: 1, kind: 'connection', state: 'open' | 'closed' }` when the event channel
 *   behind this port drops or reopens; events sent while it was closed are lost, so the client
 *   pulls the feed when it reopens. A server whose events cannot drop (the built-in server) never
 *   sends it.
 * The server pushes events unconditionally; there is no subscribe handshake.
 *
 * Unknown `kind`s, versions and malformed events are ignored, so either side can add
 * message kinds without breaking peers that do not know them.
 */
export const PORT_PROTOCOL_VERSION = 1 as const;

export interface PortRequestMessage {
  v: typeof PORT_PROTOCOL_VERSION;
  kind: 'request';
  id: string;
  request: TransportRequest;
}

export interface PortResponseMessage {
  v: typeof PORT_PROTOCOL_VERSION;
  kind: 'response';
  id: string;
  response: TransportResponse;
}

export interface PortErrorMessage {
  v: typeof PORT_PROTOCOL_VERSION;
  kind: 'error';
  id: string;
  error: { message: string };
}

export interface PortEventMessage {
  v: typeof PORT_PROTOCOL_VERSION;
  kind: 'event';
  event: ServerEvent;
}

export interface PortConnectionMessage {
  v: typeof PORT_PROTOCOL_VERSION;
  kind: 'connection';
  state: ConnectionState;
}

export type PortMessage =
  | PortRequestMessage
  | PortResponseMessage
  | PortErrorMessage
  | PortEventMessage
  | PortConnectionMessage;

/**
 * The subset of the DOM/Electron `MessagePort` API this transport needs. `close` fires when
 * the other side goes away (where the platform supports it); pending requests then fail.
 */
export interface MessagePortLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message' | 'close', listener: (event: { data?: unknown }) => void): void;
  removeEventListener(
    type: 'message' | 'close',
    listener: (event: { data?: unknown }) => void,
  ): void;
  start?(): void;
}

export interface MessagePortTransportOptions {
  /** Port for request/response messages. */
  requests: MessagePortLike;
  /** Port for server events. Defaults to `requests`. */
  events?: MessagePortLike;
  /** URL scheme for `blobUrl`. Default `cophrase`. */
  blobScheme?: string;
  /** Reject requests with no response after this long. Default 30000 ms; 0 disables. */
  timeoutMs?: number;
}

function isPortMessage(value: unknown): value is PortMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { v?: unknown }).v === PORT_PROTOCOL_VERSION &&
    typeof (value as { kind?: unknown }).kind === 'string'
  );
}

interface Pending {
  resolve: (response: TransportResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** Transport over MessagePorts. See the protocol description above. */
export class MessagePortTransport implements Transport, ConnectionAwareTransport {
  readonly #requests: MessagePortLike;
  readonly #events: MessagePortLike;
  readonly #blobScheme: string;
  readonly #timeoutMs: number;
  readonly #pending = new Map<string, Pending>();
  readonly #listeners = new Set<(event: ServerEvent) => void>();
  readonly #connectionListeners = new Set<(state: ConnectionState) => void>();
  /** Random per-instance prefix, so ids never collide across transports sharing a server. */
  readonly #idPrefix = `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  #nextId = 1;
  #closed = false;

  constructor(options: MessagePortTransportOptions) {
    this.#requests = options.requests;
    this.#events = options.events ?? options.requests;
    this.#blobScheme = options.blobScheme ?? 'cophrase';
    this.#timeoutMs = options.timeoutMs ?? 30_000;

    this.#requests.addEventListener('message', this.#onRequestPortMessage);
    this.#requests.addEventListener('close', this.#onPortClose);
    this.#requests.start?.();
    if (this.#events !== this.#requests) {
      this.#events.addEventListener('message', this.#onEventPortMessage);
      this.#events.start?.();
    }
  }

  request(request: TransportRequest): Promise<TransportResponse> {
    if (this.#closed) return Promise.reject(new TransportError('Transport is closed'));
    const id = `${this.#idPrefix}-${this.#nextId++}`;
    return new Promise<TransportResponse>((resolve, reject) => {
      const timer =
        this.#timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new TransportError(`Request ${request.method} ${request.path} timed out`));
            }, this.#timeoutMs)
          : undefined;
      this.#pending.set(id, { resolve, reject, timer });
      const message: PortRequestMessage = {
        v: PORT_PROTOCOL_VERSION,
        kind: 'request',
        id,
        request,
      };
      try {
        this.#requests.postMessage(message);
      } catch (error) {
        if (timer) clearTimeout(timer);
        this.#pending.delete(id);
        reject(new TransportError('Could not post request', error));
      }
    });
  }

  subscribe(onEvent: (event: ServerEvent) => void): () => void {
    this.#listeners.add(onEvent);
    return () => this.#listeners.delete(onEvent);
  }

  /** Notified when a `connection` message arrives (only `open` matters: pull the feed). */
  onConnection(listener: (state: ConnectionState) => void): () => void {
    this.#connectionListeners.add(listener);
    return () => this.#connectionListeners.delete(listener);
  }

  /** `/v1/demo/blobs/x` → `cophrase://demo/blobs/x`, served by the main-process protocol handler. */
  blobUrl(path: string): string {
    const rest = path.replace(/^\/+/, '').replace(/^v1\//, '');
    return `${this.#blobScheme}://${rest}`;
  }

  /** Stop listening and reject in-flight requests. Does not close the ports (the owner does). */
  close(): void {
    this.#shutDown('Transport closed');
  }

  /** The request port closed: nothing can answer, so fail pending and later requests. */
  #onPortClose = () => {
    this.#shutDown('Server connection closed');
  };

  #shutDown(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#requests.removeEventListener('message', this.#onRequestPortMessage);
    this.#requests.removeEventListener('close', this.#onPortClose);
    if (this.#events !== this.#requests)
      this.#events.removeEventListener('message', this.#onEventPortMessage);
    for (const [id, pending] of this.#pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new TransportError(reason));
      this.#pending.delete(id);
    }
    this.#listeners.clear();
    this.#connectionListeners.clear();
  }

  #onRequestPortMessage = (event: { data?: unknown }) => {
    const message = event.data;
    if (!isPortMessage(message)) return;
    if (message.kind === 'response' || message.kind === 'error') {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.kind === 'response') pending.resolve(message.response);
      else pending.reject(new TransportError(message.error.message));
    } else if (this.#events === this.#requests) {
      this.#onEvent(message);
    }
  };

  #onEventPortMessage = (event: { data?: unknown }) => {
    const message = event.data;
    if (isPortMessage(message)) this.#onEvent(message);
  };

  #onEvent(message: PortMessage) {
    if (message.kind === 'event') this.#deliver(message.event);
    else if (
      message.kind === 'connection' &&
      (message.state === 'open' || message.state === 'closed')
    ) {
      for (const listener of this.#connectionListeners) listener(message.state);
    }
  }

  #deliver(raw: unknown) {
    const parsed = ServerEvent.safeParse(raw);
    if (!parsed.success) return;
    for (const listener of this.#listeners) listener(parsed.data);
  }
}
