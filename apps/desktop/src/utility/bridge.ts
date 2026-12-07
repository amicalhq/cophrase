// SPDX-License-Identifier: AGPL-3.0-only

// Bridges one renderer's ports to the in-process dispatcher, speaking the MessagePort
// protocol v1 of @cophrase/client: requests and responses on one port, events on another.
import {
  PORT_PROTOCOL_VERSION,
  type PortErrorMessage,
  type PortEventMessage,
  type PortResponseMessage,
} from '@cophrase/client';
import type { TransportRequest } from '@cophrase/contracts';
import type { InProcessDispatcher } from '@cophrase/server';
import { isObject, type InternalPort } from '../shared/ports.ts';

/**
 * Structured clone copies a typed array's whole backing buffer, not just the view. Binary
 * bodies can be views into Node's shared Buffer pool, so copy them to an exact-size array
 * before they cross to the renderer.
 */
export function ownBytes(body: unknown): unknown {
  return ArrayBuffer.isView(body)
    ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice()
    : body;
}

export interface ClientBridge {
  close(): void;
}

/** Runs one renderer request; the utility process puts it in the interactive lane. */
export type RequestRunner = <T>(fn: () => Promise<T>) => Promise<T>;

const direct: RequestRunner = (fn) => fn();

export function bridgeClient(
  dispatcher: InProcessDispatcher,
  requests: InternalPort,
  events: InternalPort,
  run: RequestRunner = direct,
): ClientBridge {
  let closed = false;
  const stopRequests = requests.onMessage((data) => {
    if (!isObject(data) || data.v !== PORT_PROTOCOL_VERSION || data.kind !== 'request') return;
    if (typeof data.id !== 'string' || !isObject(data.request)) return;
    const id = data.id;
    const request = data.request as unknown as TransportRequest;
    run(() => dispatcher.request(request)).then(
      (response) => {
        if (closed) return;
        const message: PortResponseMessage = {
          v: PORT_PROTOCOL_VERSION,
          kind: 'response',
          id,
          response: { ...response, body: ownBytes(response.body) },
        };
        requests.post(message);
      },
      (error: unknown) => {
        if (closed) return;
        const message: PortErrorMessage = {
          v: PORT_PROTOCOL_VERSION,
          kind: 'error',
          id,
          error: { message: error instanceof Error ? error.message : 'Request failed' },
        };
        requests.post(message);
      },
    );
  });
  const unsubscribe = dispatcher.subscribe((event) => {
    if (closed) return;
    const message: PortEventMessage = { v: PORT_PROTOCOL_VERSION, kind: 'event', event };
    events.post(message);
  });
  return {
    close() {
      if (closed) return;
      closed = true;
      stopRequests();
      unsubscribe();
    },
  };
}
