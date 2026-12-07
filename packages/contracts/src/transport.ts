// SPDX-License-Identifier: Apache-2.0

import type { ServerEvent } from './events.ts';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface TransportRequest {
  method: HttpMethod;
  /** Path including query string, e.g. `/v1/changes?cursor=12`. */
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * How a client reaches its server. Over a network: HTTPS + SSE. In the desktop app:
 * MessagePort to the embedded server + a `cophrase://` scheme for blobs.
 */
export interface Transport {
  request(request: TransportRequest): Promise<TransportResponse>;
  /** Server events; returns an unsubscribe function. */
  subscribe(onEvent: (event: ServerEvent) => void): () => void;
  /** A URL the renderer can load directly (images, downloads) for a server path. */
  blobUrl(path: string): string;
}
