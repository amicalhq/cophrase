// SPDX-License-Identifier: AGPL-3.0-only

// In-process dispatch for the embedded deployment: requests go through Fastify `inject()`
// (no socket is opened), and events come from the same hub that feeds SSE. The desktop app
// bridges `request` and `subscribe` over MessagePort.
import type { ServerEvent, TransportRequest, TransportResponse } from '@cophrase/contracts';
import type { FastifyInstance } from 'fastify';
import { BLOB_ONLY_HEADER } from './server.ts';

export interface InProcessBlobRequest {
  method: 'GET' | 'HEAD';
  /** Server path including the query, e.g. `/v1/demo/blobs/abc`. */
  path: string;
  headers?: Record<string, string>;
  /** Aborts the in-flight request. */
  signal?: AbortSignal;
}

export interface InProcessBlobResponse {
  status: number;
  headers: Record<string, string>;
  /** The raw body (an exact-size copy). */
  body: Uint8Array;
}

export interface InProcessDispatcher {
  request: (request: TransportRequest) => Promise<TransportResponse>;
  /**
   * Fetches a blob route (`ModuleApi.blob`) as raw bytes. Any other route answers 404
   * without running. `inject()` buffers the whole body, so a large blob is held in memory whole.
   */
  blob: (request: InProcessBlobRequest) => Promise<InProcessBlobResponse>;
  /**
   * Server events for the local organization and those addressed to the local user (never
   * another user's); returns an unsubscribe function.
   */
  subscribe: (onEvent: (event: ServerEvent) => void) => () => void;
}

function flattenHeaders(
  headers: Record<string, string | string[] | number | undefined>,
): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    flat[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return flat;
}

/**
 * JSON bodies are parsed, text stays a string, anything else (blobs) is returned as a
 * `Uint8Array`, which structured clone and MessagePort transfer handle.
 */
function decodeBody(contentType: string, payload: Buffer): unknown {
  if (payload.length === 0) return null;
  if (/^application\/(.+\+)?json/i.test(contentType)) return JSON.parse(payload.toString('utf8'));
  if (/^text\//i.test(contentType) && !/event-stream/i.test(contentType)) {
    return payload.toString('utf8');
  }
  // A copy: the payload may be a view into a shared pool buffer, which a MessagePort
  // send or transfer would otherwise carry (or detach) whole.
  return new Uint8Array(payload);
}

/** A request body that is raw bytes (`Uint8Array` or `ArrayBuffer`), as a Buffer. */
function binaryBody(body: unknown): Buffer | undefined {
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return undefined;
}

/** In process nothing is worth compressing: callers always get the bytes as they are. */
function withoutCoding(headers: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'accept-encoding'),
  );
}

export function createInProcessDispatcher(app: FastifyInstance): InProcessDispatcher {
  const runtime = app.cophrase;
  const local = runtime.localIdentity;
  return {
    async request(request) {
      if (request.path.split('?')[0] === '/v1/events') {
        return {
          status: 400,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: { code: 'bad_request', message: 'In process, use subscribe() for events' },
        };
      }
      const hasBody = request.body !== undefined && request.method !== 'GET';
      // Bytes (upload parts) go as they are; anything else is JSON.
      const binary = hasBody ? binaryBody(request.body) : undefined;
      const response = await app.inject({
        method: request.method,
        url: request.path,
        headers: {
          ...withoutCoding(request.headers),
          ...(hasBody
            ? { 'content-type': binary ? 'application/octet-stream' : 'application/json' }
            : {}),
        },
        ...(hasBody ? { payload: binary ?? JSON.stringify(request.body) } : {}),
      });
      const headers = flattenHeaders(response.headers);
      return {
        status: response.statusCode,
        headers,
        body: decodeBody(headers['content-type'] ?? '', response.rawPayload),
      };
    },
    async blob(request) {
      const { signal } = request;
      signal?.throwIfAborted();
      const injected = app.inject({
        method: request.method,
        url: request.path,
        headers: { ...withoutCoding(request.headers), [BLOB_ONLY_HEADER]: '1' },
        ...(signal ? { signal } : {}),
      });
      // inject() honours the signal only while streaming the request; also stop waiting.
      const response = signal
        ? await new Promise<Awaited<typeof injected>>((resolve, reject) => {
            const onAbort = () => reject(signal.reason as Error);
            signal.addEventListener('abort', onAbort, { once: true });
            injected
              .then(resolve, reject)
              .finally(() => signal.removeEventListener('abort', onAbort));
          })
        : await injected;
      return {
        status: response.statusCode,
        headers: flattenHeaders(response.headers),
        body: new Uint8Array(response.rawPayload),
      };
    },
    subscribe(onEvent) {
      if (!local) throw new Error('subscribe() needs the local identity (embedded deployment)');
      return runtime.events.subscribe(local.organizationId, onEvent, { userId: local.userId });
    },
  };
}
