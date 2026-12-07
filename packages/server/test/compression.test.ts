// SPDX-License-Identifier: AGPL-3.0-only

// Response compression: `br` before `gzip` by `Accept-Encoding`, JSON and text only (never
// images, other blobs or event streams), never ranges, `HEAD` or small bodies, and a validator
// per coding.
import { DEMO_COMMANDS, DEMO_NOTE_ENTITY } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  carriesMintedToken,
  isCompressibleType,
  keepUncompressed,
  negotiateEncoding,
} from '../src/compression.ts';
import { createInProcessDispatcher } from '../src/dispatcher.ts';
import { defineModule } from '../src/module.ts';
import {
  DEMO_MODULES,
  DRIVERS,
  createTestApp,
  createTestDatabase,
  sendCommand,
} from './helpers.ts';

const TEXT = 'All work and no play. '.repeat(400);
const MAC = 'A'.repeat(43);
const PROXY_TOKEN = `v1.usr_${'0'.repeat(26)}.1790000000.${MAC}`;
const SIGNED_TOKEN = `s1.ses_${'0'.repeat(26)}.1790000000.${MAC}`;

const compressionModule = defineModule({
  id: 'compression-test',
  routes(api) {
    api.fastify.get('/v1/compression-test/small', { config: { apiScope: 'read' } }, () => ({
      ok: true,
    }));
    api.fastify.get(
      '/v1/compression-test/stream-type',
      { config: { apiScope: 'read' } },
      (_request, reply) => reply.header('content-type', 'text/event-stream').send(`data: ${TEXT}`),
    );
    const big = { text: TEXT };
    api.fastify.get(
      '/v1/compression-test/opted-out',
      { config: { apiScope: 'read', compress: false } },
      () => big,
    );
    api.fastify.get('/v1/compression-test/cookie', { config: { apiScope: 'read' } }, (_r, reply) =>
      reply.header('set-cookie', 'session=secret; HttpOnly').send(big),
    );
    api.fastify.get(
      '/v1/compression-test/no-store',
      { config: { apiScope: 'read' } },
      (_request, reply) => reply.header('cache-control', 'private, no-store').send(big),
    );
    api.fastify.get('/connect/compression-test', { config: { apiScope: 'read' } }, () => big);
    api.fastify.get('/v1/compression-test/big', { config: { apiScope: 'read' } }, () => big);
    api.fastify.get(
      '/v1/compression-test/flagged',
      { config: { apiScope: 'read' } },
      (_r, reply) => {
        keepUncompressed(reply);
        return reply.send(big);
      },
    );
    // A rendering carrying minted tokens, with no opt-out of its own.
    api.fastify.get('/v1/compression-test/tokens', { config: { apiScope: 'read' } }, () => ({
      html: `${TEXT}<img src="/v1/image-proxy?u=x&amp;t=${PROXY_TOKEN}">`,
    }));
    api.fastify.get('/v1/compression-test/signed', { config: { apiScope: 'read' } }, () => ({
      html: `${TEXT}<img src="/v1/mail/blobs/a?workspace=org&amp;st=${SIGNED_TOKEN}">`,
    }));
    api.blob('/v1/compression-test/image', () =>
      Promise.resolve({ contentType: 'image/png', body: Buffer.from(TEXT) }),
    );
    api.blob('/v1/compression-test/text', () =>
      Promise.resolve({ contentType: 'text/plain; charset=utf-8', body: Buffer.from(TEXT) }),
    );
    api.blob('/v1/compression-test/text-stream', () =>
      Promise.resolve({
        contentType: 'text/csv',
        body: Readable.from([Buffer.from(TEXT), Buffer.from(TEXT)]),
        length: TEXT.length * 2,
      }),
    );
  },
});

describe('content coding', () => {
  it('prefers br, then gzip, honouring q=0 and *', () => {
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
    expect(negotiateEncoding('gzip')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip;q=0.5')).toBe('gzip');
    expect(negotiateEncoding('*')).toBe('br');
    expect(negotiateEncoding('*;q=0, gzip')).toBe('gzip');
    expect(negotiateEncoding('identity')).toBeNull();
    expect(negotiateEncoding('deflate')).toBeNull();
    expect(negotiateEncoding(undefined)).toBeNull();
  });

  it('recognises minted tokens in a body', () => {
    expect(carriesMintedToken(`src="x?u=y&amp;t=${PROXY_TOKEN}"`)).toBe(true);
    expect(carriesMintedToken(Buffer.from(`"st=${SIGNED_TOKEN}"`))).toBe(true);
    expect(carriesMintedToken('{"threads":[{"id":"thr_1","subject":"v1.usr_ hello"}]}')).toBe(
      false,
    );
  });

  it('compresses text types only', () => {
    expect(isCompressibleType('application/json; charset=utf-8')).toBe(true);
    expect(isCompressibleType('text/html')).toBe(true);
    expect(isCompressibleType('application/problem+json')).toBe(true);
    expect(isCompressibleType('image/svg+xml')).toBe(true);
    for (const type of [
      'text/event-stream',
      'image/png',
      'video/mp4',
      'application/zip',
      'application/pdf',
      'application/octet-stream',
      undefined,
    ]) {
      expect(isCompressibleType(type), type).toBe(false);
    }
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`response compression on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let snapshotUrl: string;

    beforeAll(async () => {
      handle = await createTestDatabase(driver);
      const created = await createTestApp(handle, {
        modules: [...DEMO_MODULES, compressionModule],
      });
      app = created.app;
      for (let i = 0; i < 30; i += 1) {
        await sendCommand(app, DEMO_COMMANDS.create, { id: newId('dmn'), text: `note ${i}` });
      }
      snapshotUrl = `/v1/snapshot?entity=${DEMO_NOTE_ENTITY}&scopeType=organization&scopeId=${created.identity.organizationId}`;
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    const get = (url: string, headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url, headers });

    it('compresses API answers with br or gzip, as asked', async () => {
      const plain = await get(snapshotUrl);
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.headers.vary).toContain('Accept-Encoding');
      const viaBr = await get(snapshotUrl, { 'accept-encoding': 'gzip, deflate, br' });
      expect(viaBr.headers['content-encoding']).toBe('br');
      expect(viaBr.headers['content-length']).toBe(String(viaBr.rawPayload.byteLength));
      expect(viaBr.rawPayload.byteLength).toBeLessThan(plain.rawPayload.byteLength);
      expect(brotliDecompressSync(viaBr.rawPayload).toString()).toBe(plain.body);
      const viaGzip = await get(snapshotUrl, { 'accept-encoding': 'gzip' });
      expect(viaGzip.headers['content-encoding']).toBe('gzip');
      expect(gunzipSync(viaGzip.rawPayload).toString()).toBe(plain.body);
    });

    it('never compresses in process', async () => {
      const dispatcher = createInProcessDispatcher(app);
      const answer = await dispatcher.request({
        method: 'GET',
        path: snapshotUrl,
        headers: { 'accept-encoding': 'br' },
      });
      expect(answer.headers['content-encoding']).toBeUndefined();
      expect(answer.body).toMatchObject({ hasMore: false });
      const blob = await dispatcher.blob({
        method: 'GET',
        path: '/v1/compression-test/text',
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(Buffer.from(blob.body).toString()).toBe(TEXT);
    });

    it('never compresses what carries or reflects a credential (BREACH)', async () => {
      const headers = { 'accept-encoding': 'br, gzip' };
      const control = await get('/v1/compression-test/big', headers);
      expect(control.headers['content-encoding']).toBe('br');
      for (const url of [
        '/v1/compression-test/opted-out',
        '/v1/compression-test/flagged',
        '/v1/compression-test/tokens',
        '/v1/compression-test/signed',
        '/v1/compression-test/cookie',
        '/v1/compression-test/no-store',
        '/connect/compression-test',
        '/v1/session',
        '/v1/no-such-route',
      ]) {
        const response = await get(url, headers);
        expect(response.headers['content-encoding'], url).toBeUndefined();
      }
      const opted = await get('/v1/compression-test/opted-out', headers);
      expect(opted.json()).toEqual({ text: TEXT });
    });

    it('leaves small bodies, images, event streams and HEAD alone', async () => {
      const headers = { 'accept-encoding': 'br, gzip' };
      for (const url of [
        '/v1/compression-test/small',
        '/v1/compression-test/image',
        '/v1/compression-test/stream-type',
      ]) {
        const response = await get(url, headers);
        expect(response.statusCode, url).toBe(200);
        expect(response.headers['content-encoding'], url).toBeUndefined();
      }
      const image = await get('/v1/compression-test/image', headers);
      expect(image.rawPayload.toString()).toBe(TEXT);
      const head = await app.inject({ method: 'HEAD', url: '/v1/compression-test/text', headers });
      expect(head.headers['content-encoding']).toBeUndefined();
      expect(head.headers['content-length']).toBe(String(TEXT.length));
    });

    it('never compresses blob routes, so validators and ranges name the stored bytes', async () => {
      const plain = await get('/v1/compression-test/text');
      for (const url of ['/v1/compression-test/text', '/v1/compression-test/text-stream']) {
        const response = await get(url, { 'accept-encoding': 'br, gzip' });
        expect(response.statusCode, url).toBe(200);
        expect(response.headers['content-encoding'], url).toBeUndefined();
      }
      const again = await get('/v1/compression-test/text', { 'accept-encoding': 'gzip' });
      expect(again.headers.etag).toBe(plain.headers.etag);
      expect(again.body).toBe(TEXT);
    });
  });
}
