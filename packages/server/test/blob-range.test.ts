// SPDX-License-Identifier: AGPL-3.0-only

// Blob routes answer `HEAD`, one `Range` (206 with `Content-Range`), `If-Range` and
// `If-None-Match`, and 416 past the end, for bytes and for streams of known length; a stream of
// unknown length is served whole.
import type { DatabaseHandle } from '@cophrase/db';
import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseByteRange, sliceStream } from '../src/blob-response.ts';
import { defineModule } from '../src/module.ts';
import { DEMO_MODULES, DRIVERS, createTestApp, createTestDatabase } from './helpers.ts';

const BYTES = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

/** A stream of `BYTES` in small chunks, as a store would read it. */
function chunked(): Readable {
  return Readable.from(
    (function* () {
      for (let offset = 0; offset < BYTES.length; offset += 64) {
        yield BYTES.subarray(offset, offset + 64);
      }
    })(),
  );
}

/** What the probe routes saw: ranges opened and whether a stream body was read. */
const seen = { opened: [] as [number, number][], read: false, destroyed: false };

function probeStream(): Readable {
  return new Readable({
    read() {
      seen.read = true;
      this.push(BYTES);
      this.push(null);
    },
    destroy(error, done) {
      seen.destroyed = true;
      done(error);
    },
  });
}

const rangeModule = defineModule({
  id: 'range-test',
  routes(api) {
    api.blob('/v1/range-test/bytes', () =>
      Promise.resolve({ contentType: 'application/pdf', body: new Uint8Array(BYTES) }),
    );
    api.blob('/v1/range-test/stream', () =>
      Promise.resolve({
        contentType: 'video/mp4',
        body: chunked(),
        length: BYTES.length,
        etag: '"stream-v1"',
      }),
    );
    api.blob('/v1/range-test/probe', () =>
      Promise.resolve({ contentType: 'video/mp4', body: probeStream(), length: BYTES.length }),
    );
    // A seekable source: only the bytes sent are opened.
    api.blob('/v1/range-test/seekable', () =>
      Promise.resolve({
        contentType: 'video/mp4',
        length: BYTES.length,
        etag: '"seek-v1"',
        openRange: (start: number, end: number) => {
          seen.opened.push([start, end]);
          return Promise.resolve(Readable.from([BYTES.subarray(start, end + 1)]));
        },
      }),
    );
    // Its bytes went between the lookup and the read.
    api.blob('/v1/range-test/gone', () =>
      Promise.resolve({
        contentType: 'video/mp4',
        length: BYTES.length,
        etag: '"gone-v1"',
        cacheControl: 'private, max-age=31536000, immutable',
        openRange: () => Promise.resolve(null),
      }),
    );
    api.blob('/v1/range-test/unsized', () =>
      Promise.resolve({ contentType: 'application/octet-stream', body: chunked() }),
    );
  },
});

describe('byte ranges', () => {
  it('destroys the source when a slice is destroyed (a client that went away)', async () => {
    const source = Readable.from(
      (async function* () {
        for (;;) {
          yield BYTES;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      })(),
    );
    const slice = sliceStream(source, 10, 1_000_000);
    await new Promise((resolve) => slice.once('data', resolve));
    slice.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(source.destroyed).toBe(true);
  });

  it('destroys the source once the slice has its bytes', async () => {
    const source = Readable.from([BYTES, BYTES, BYTES]);
    const chunks: Buffer[] = [];
    for await (const chunk of sliceStream(source, 990, 1009)) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).equals(Buffer.concat([BYTES, BYTES]).subarray(990, 1010))).toBe(
      true,
    );
    expect(source.destroyed).toBe(true);
  });

  it('parses one range within the size', () => {
    expect(parseByteRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseByteRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 });
  });

  it('answers unsatisfiable past the end, nothing for what it ignores', () => {
    expect(parseByteRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-0', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=0-', 0)).toBe('unsatisfiable');
    expect(parseByteRange(undefined, 100)).toBeNull();
    expect(parseByteRange('bytes=0-1,5-6', 100)).toBeNull();
    expect(parseByteRange('bytes=9-1', 100)).toBeNull();
    expect(parseByteRange('items=0-1', 100)).toBeNull();
    expect(parseByteRange('bytes=-', 100)).toBeNull();
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`blob ranges on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      ({ app } = await createTestApp(handle, { modules: [...DEMO_MODULES, rangeModule] }));
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    const get = (url: string, headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url, headers });

    for (const route of ['/v1/range-test/bytes', '/v1/range-test/stream']) {
      it(`serves ${route} whole, in a range and as HEAD`, async () => {
        const whole = await get(route);
        expect(whole.statusCode).toBe(200);
        expect(whole.rawPayload.equals(BYTES)).toBe(true);
        expect(whole.headers['accept-ranges']).toBe('bytes');
        expect(whole.headers['content-length']).toBe(String(BYTES.length));
        const etag = whole.headers.etag as string;
        expect(etag).toMatch(/^"[^"]+"$/);

        const part = await get(route, { range: 'bytes=100-299' });
        expect(part.statusCode).toBe(206);
        expect(part.headers['content-range']).toBe(`bytes 100-299/${BYTES.length}`);
        expect(part.headers['content-length']).toBe('200');
        expect(part.headers.etag).toBe(etag);
        expect(part.rawPayload.equals(BYTES.subarray(100, 300))).toBe(true);

        const tail = await get(route, { range: 'bytes=-10' });
        expect(tail.statusCode).toBe(206);
        expect(tail.rawPayload.equals(BYTES.subarray(990))).toBe(true);

        const resumed = await get(route, { range: 'bytes=900-', 'if-range': etag });
        expect(resumed.statusCode).toBe(206);
        expect(resumed.rawPayload.equals(BYTES.subarray(900))).toBe(true);
        // Changed since: the whole body.
        const changed = await get(route, { range: 'bytes=900-', 'if-range': '"other"' });
        expect(changed.statusCode).toBe(200);
        expect(changed.rawPayload.equals(BYTES)).toBe(true);

        const past = await get(route, { range: `bytes=${BYTES.length}-` });
        expect(past.statusCode).toBe(416);
        expect(past.headers['content-range']).toBe(`bytes */${BYTES.length}`);
        expect(past.rawPayload.byteLength).toBe(0);

        const several = await get(route, { range: 'bytes=0-1,5-6' });
        expect(several.statusCode).toBe(200);
        expect(several.rawPayload.equals(BYTES)).toBe(true);

        const unchanged = await get(route, { 'if-none-match': etag });
        expect(unchanged.statusCode).toBe(304);
        expect(unchanged.rawPayload.byteLength).toBe(0);

        const head = await app.inject({ method: 'HEAD', url: route });
        expect(head.statusCode).toBe(200);
        expect(head.headers['content-length']).toBe(String(BYTES.length));
        expect(head.headers['content-type']).toBe(whole.headers['content-type']);
        expect(head.headers['accept-ranges']).toBe('bytes');
        expect(head.headers.etag).toBe(etag);
        expect(head.rawPayload.byteLength).toBe(0);
      });
    }

    it('answers HEAD from the headers alone, never reading a stream body', async () => {
      seen.read = false;
      seen.destroyed = false;
      const head = await app.inject({ method: 'HEAD', url: '/v1/range-test/probe' });
      expect(head.statusCode).toBe(200);
      expect(head.headers['content-length']).toBe(String(BYTES.length));
      expect(seen.read).toBe(false);
      expect(seen.destroyed).toBe(true);
      const ranged = await app.inject({
        method: 'HEAD',
        url: '/v1/range-test/probe',
        headers: { range: 'bytes=0-9' },
      });
      expect(ranged.statusCode).toBe(206);
      expect(ranged.headers['content-length']).toBe('10');
      expect(seen.read).toBe(false);
    });

    it('opens only the bytes it sends from a seekable source', async () => {
      seen.opened = [];
      const part = await get('/v1/range-test/seekable', { range: 'bytes=600-699' });
      expect(part.statusCode).toBe(206);
      expect(part.rawPayload.equals(BYTES.subarray(600, 700))).toBe(true);
      const whole = await get('/v1/range-test/seekable');
      expect(whole.rawPayload.equals(BYTES)).toBe(true);
      expect(whole.headers.etag).toBe('"seek-v1"');
      await app.inject({ method: 'HEAD', url: '/v1/range-test/seekable' });
      expect(await get('/v1/range-test/seekable', { 'if-none-match': '"seek-v1"' })).toMatchObject({
        statusCode: 304,
      });
      expect(seen.opened).toEqual([
        [600, 699],
        [0, BYTES.length - 1],
      ]);
    });

    it('answers 404 without the blob’s headers when its bytes are gone', async () => {
      for (const headers of [{}, { range: 'bytes=10-19' }] as Record<string, string>[]) {
        const response = await get('/v1/range-test/gone', headers);
        expect(response.statusCode).toBe(404);
        expect(response.json()).toMatchObject({ code: 'not_found' });
        for (const name of ['etag', 'content-range', 'accept-ranges', 'cache-control']) {
          expect(response.headers[name], name).toBeUndefined();
        }
      }
    });

    it('serves a stream of unknown length whole, without offering ranges', async () => {
      const response = await get('/v1/range-test/unsized', { range: 'bytes=0-9' });
      expect(response.statusCode).toBe(200);
      expect(response.headers['accept-ranges']).toBeUndefined();
      expect(response.rawPayload.equals(BYTES)).toBe(true);
    });

    it('serves the example blob route in ranges', async () => {
      const whole = await get('/v1/demo/blobs/abc_123');
      const part = await get('/v1/demo/blobs/abc_123', { range: 'bytes=0-7' });
      expect(part.statusCode).toBe(206);
      expect(part.rawPayload.equals(whole.rawPayload.subarray(0, 8))).toBe(true);
    });
  });
}
