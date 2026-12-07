// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it } from 'vitest';
import {
  BLOB_CHUNK_BYTES,
  BLOB_CHUNKS_AHEAD,
  chunks,
  createBlobClient,
  serveBlobs,
  type BlobRequest,
} from './blob-stream.ts';
import { isObject } from './ports.ts';
import { portPair } from './test-ports.ts';

let close: (() => void) | undefined;
afterEach(() => close?.());

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    parts.push(next.value);
  }
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

describe('chunks', () => {
  it('splits a body into views of at most the chunk size', () => {
    const body = new Uint8Array(10);
    expect([...chunks(body, 4)].map((chunk) => chunk.byteLength)).toEqual([4, 4, 2]);
    expect([...chunks(new Uint8Array(0), 4)]).toEqual([]);
  });
});

describe('blob streaming', () => {
  it('streams a large body in chunks and reassembles it', async () => {
    const pair = portPair();
    close = pair.close;
    const body = new Uint8Array(BLOB_CHUNK_BYTES * 3 + 123).map((_, i) => i % 251);
    const requests: BlobRequest[] = [];
    serveBlobs(pair.b, (request) => {
      requests.push(request);
      return Promise.resolve({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body,
      });
    });
    const chunkSizes: number[] = [];
    pair.a.onMessage((data) => {
      if (isObject(data) && data.kind === 'blob-chunk')
        chunkSizes.push((data.chunk as Uint8Array).byteLength);
    });

    const client = createBlobClient(pair.a);
    const response = await client.fetch({
      method: 'GET',
      path: '/v1/demo/blobs/x',
      headers: { range: 'bytes=0-' },
    });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(await readAll(response.body)).toEqual(body);
    expect(chunkSizes).toEqual([BLOB_CHUNK_BYTES, BLOB_CHUNK_BYTES, BLOB_CHUNK_BYTES, 123]);
    expect(requests).toEqual([
      { method: 'GET', path: '/v1/demo/blobs/x', headers: { range: 'bytes=0-' } },
    ]);
  });

  it('sends no body for HEAD and passes statuses through', async () => {
    const pair = portPair();
    close = pair.close;
    serveBlobs(pair.b, () =>
      Promise.resolve({ status: 404, headers: {}, body: new Uint8Array(5) }),
    );
    const client = createBlobClient(pair.a);
    const response = await client.fetch({ method: 'HEAD', path: '/v1/x', headers: {} });
    expect(response.status).toBe(404);
    expect((await readAll(response.body)).byteLength).toBe(0);
  });

  it('rejects when the server side fails before the head', async () => {
    const pair = portPair();
    close = pair.close;
    serveBlobs(pair.b, () => Promise.reject(new Error('boom')));
    const client = createBlobClient(pair.a);
    await expect(client.fetch({ method: 'GET', path: '/v1/x', headers: {} })).rejects.toThrow(
      'boom',
    );
  });

  it('sends only as many chunks as the reader pulls', async () => {
    const pair = portPair();
    close = pair.close;
    const body = new Uint8Array(BLOB_CHUNK_BYTES * 50);
    let sent = 0;
    serveBlobs(pair.b, () => Promise.resolve({ status: 200, headers: {}, body }));
    pair.a.onMessage((data) => {
      if (isObject(data) && data.kind === 'blob-chunk') sent += 1;
    });
    const client = createBlobClient(pair.a);
    const response = await client.fetch({ method: 'GET', path: '/v1/x', headers: {} });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Nothing is read yet: only the queue's high-water mark is in flight.
    expect(sent).toBeLessThanOrEqual(BLOB_CHUNKS_AHEAD + 1);
    const reader = response.body.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toBeLessThanOrEqual(BLOB_CHUNKS_AHEAD + 3);
  });

  it('aborts the load when the reader goes away before the head', async () => {
    const pair = portPair();
    close = pair.close;
    let aborted = false;
    serveBlobs(
      pair.b,
      (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    );
    const client = createBlobClient(pair.a);
    const controller = new AbortController();
    const pending = client.fetch({ method: 'GET', path: '/v1/x', headers: {} }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toThrow('Aborted');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(aborted).toBe(true);
  });
});
