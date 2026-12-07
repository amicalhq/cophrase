// SPDX-License-Identifier: AGPL-3.0-only

// Blob streaming between the main process (`cophrase://` handler) and the utility process
// (embedded server). Bodies cross the port in chunks, never as one large message, and only
// as fast as the reader pulls them (credit-based flow control):
//
//   main → utility   { kind: 'blob-request', id, method, path, headers }
//                    { kind: 'blob-pull', id, n }    the reader wants n more chunks
//                    { kind: 'blob-cancel', id }     the reader is gone; stop and abort
//   utility → main   { kind: 'blob-head', id, status, headers }
//                    { kind: 'blob-chunk', id, chunk: Uint8Array }   (at most BLOB_CHUNK_BYTES)
//                    { kind: 'blob-end', id }
//                    { kind: 'blob-error', id, message }
//
// The utility side loads bodies through Fastify `inject()`, which buffers a whole response in
// memory, so flow control here bounds the port and the main process, not the load itself.
// A large blob is therefore held whole in the utility process's memory while it is sent.
import { isObject, type InternalPort } from './ports.ts';

export const BLOB_CHUNK_BYTES = 64 * 1024;
/** Chunks the reader may buffer ahead. */
export const BLOB_CHUNKS_AHEAD = 4;

export interface BlobRequest {
  method: 'GET' | 'HEAD';
  /** Server path including the query, e.g. `/v1/demo/blobs/abc`. */
  path: string;
  headers: Record<string, string>;
}

export interface BlobResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

type ToServer =
  | ({ kind: 'blob-request'; id: number } & BlobRequest)
  | { kind: 'blob-pull'; id: number; n: number }
  | { kind: 'blob-cancel'; id: number };

type ToClient =
  | { kind: 'blob-head'; id: number; status: number; headers: Record<string, string> }
  | { kind: 'blob-chunk'; id: number; chunk: Uint8Array }
  | { kind: 'blob-end'; id: number }
  | { kind: 'blob-error'; id: number; message: string };

/** Splits `body` into views of at most `size` bytes (no copies). */
export function* chunks(body: Uint8Array, size = BLOB_CHUNK_BYTES): Generator<Uint8Array> {
  for (let offset = 0; offset < body.byteLength; offset += size) {
    yield body.subarray(offset, Math.min(offset + size, body.byteLength));
  }
}

interface Outgoing {
  abort: AbortController;
  /** Chunks the reader asked for and has not received yet. */
  credit: number;
  /** Remaining chunks once the body is loaded. */
  pending: Generator<Uint8Array> | undefined;
}

/** Utility side: answers blob requests with `load`, sending chunks as the reader pulls. */
export function serveBlobs(
  port: InternalPort,
  load: (request: BlobRequest, signal: AbortSignal) => Promise<BlobResponse>,
  options: { chunkBytes?: number } = {},
): () => void {
  const streams = new Map<number, Outgoing>();
  const send = (message: ToClient) => port.post(message);

  const pump = (id: number) => {
    const stream = streams.get(id);
    if (!stream?.pending) return;
    while (stream.credit > 0) {
      const next = stream.pending.next();
      if (next.done) {
        streams.delete(id);
        send({ kind: 'blob-end', id });
        return;
      }
      stream.credit -= 1;
      // A copy, so the posted message never carries a larger backing buffer.
      send({ kind: 'blob-chunk', id, chunk: next.value.slice() });
    }
  };

  return port.onMessage((data) => {
    if (!isObject(data) || typeof data.id !== 'number') return;
    const message = data as ToServer;
    const { id } = message;
    switch (message.kind) {
      case 'blob-cancel':
        streams.get(id)?.abort.abort();
        streams.delete(id);
        return;
      case 'blob-pull': {
        const stream = streams.get(id);
        if (!stream || !(message.n > 0)) return;
        stream.credit += message.n;
        pump(id);
        return;
      }
      case 'blob-request': {
        const stream: Outgoing = { abort: new AbortController(), credit: 0, pending: undefined };
        streams.set(id, stream);
        const { method, path, headers } = message;
        load({ method, path, headers }, stream.abort.signal).then(
          (response) => {
            if (streams.get(id) !== stream) return;
            send({ kind: 'blob-head', id, status: response.status, headers: response.headers });
            stream.pending =
              method === 'HEAD'
                ? chunks(new Uint8Array(0))
                : chunks(response.body, options.chunkBytes);
            // HEAD and empty bodies end without waiting for a pull.
            if (method === 'HEAD' || response.body.byteLength === 0) stream.credit += 1;
            pump(id);
          },
          (error: unknown) => {
            if (streams.get(id) !== stream) return;
            streams.delete(id);
            send({
              kind: 'blob-error',
              id,
              message: error instanceof Error ? error.message : 'Blob request failed',
            });
          },
        );
        return;
      }
    }
  });
}

export interface StreamedBlob {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array>;
}

interface Incoming {
  head: (head: { status: number; headers: Record<string, string> }) => void;
  fail: (error: Error) => void;
  controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  /** Resolves the outstanding `pull()` when a chunk, the end or an error arrives. */
  delivered: (() => void) | undefined;
}

/** Main side: `fetch` resolves at the head; the body pulls chunks as it is read. */
export function createBlobClient(port: InternalPort) {
  let nextId = 1;
  const streams = new Map<number, Incoming>();
  const post = (message: ToServer) => port.post(message);
  const settle = (entry: Incoming) => {
    entry.delivered?.();
    entry.delivered = undefined;
  };

  port.onMessage((data) => {
    if (!isObject(data) || typeof data.id !== 'number') return;
    const message = data as ToClient;
    const entry = streams.get(message.id);
    if (!entry) return;
    switch (message.kind) {
      case 'blob-head':
        entry.head({ status: message.status, headers: message.headers });
        break;
      case 'blob-chunk':
        entry.controller?.enqueue(message.chunk);
        settle(entry);
        break;
      case 'blob-end':
        streams.delete(message.id);
        entry.controller?.close();
        settle(entry);
        break;
      case 'blob-error':
        streams.delete(message.id);
        entry.fail(new Error(message.message));
        settle(entry);
        break;
    }
  });

  return {
    fetch(request: BlobRequest, signal?: AbortSignal): Promise<StreamedBlob> {
      const id = nextId++;
      return new Promise<StreamedBlob>((resolve, reject) => {
        let settled = false;
        const cancel = () => {
          if (!streams.delete(id)) return;
          post({ kind: 'blob-cancel', id });
          settle(entry);
        };
        const entry: Incoming = {
          controller: undefined,
          delivered: undefined,
          head: ({ status, headers }) => {
            settled = true;
            const body = new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  entry.controller = controller;
                },
                // One chunk of credit per pull; the stream calls pull again only after the
                // returned promise settles and while its queue is below the high-water mark.
                pull() {
                  if (!streams.has(id)) return;
                  post({ kind: 'blob-pull', id, n: 1 });
                  return new Promise<void>((done) => {
                    entry.delivered = done;
                  });
                },
                cancel,
              },
              new CountQueuingStrategy({ highWaterMark: BLOB_CHUNKS_AHEAD }),
            );
            resolve({ status, headers, body });
          },
          fail: (error) => {
            if (settled) entry.controller?.error(error);
            else {
              settled = true;
              reject(error);
            }
          },
        };
        streams.set(id, entry);
        signal?.addEventListener('abort', () => {
          cancel();
          entry.fail(new Error('Aborted'));
        });
        post({ kind: 'blob-request', id, ...request });
      });
    },
  };
}
