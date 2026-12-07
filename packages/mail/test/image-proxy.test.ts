// SPDX-License-Identifier: AGPL-3.0-only

// The image proxy through the mail module on PGlite and (with TEST_DATABASE_URL) Postgres: the
// capability, bodies served with proxied image URLs only when images are allowed, and the
// public route (no cookie) with its token, user and address checks. Remote hosts are a local
// HTTP server behind an injected resolver and dialer.
import { IMAGE_PROXY_PATH, type CapabilitiesResponse } from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity, users } from '@cophrase/db';
import { createSanitizer } from '@cophrase/sanitize';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImageProxy } from '../src/image-proxy/proxy.ts';
import type { DialTarget, Resolver } from '../src/net/safe-request.ts';
import { sanitizerFrom } from '../src/options.ts';
import { upsertBodies, upsertFolders, upsertMessages, type MailboxRef } from '../src/repository.ts';
import { messages } from '../src/schema.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

const PUBLIC_URL = 'https://mail.example.org';
const KEY = randomBytes(32).toString('base64');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const HTML =
  '<p>Hi</p><img src="https://img.example.com/a.png?s=1&amp;t=2" alt="a">' +
  '<img src="https://inside.example.com/b.png" alt="b">';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`image proxy on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let identity: LocalIdentity;
    let gmail: MailboxRef;
    let messageId = '';
    let port = 0;
    const served: { path: string; cookie: string | undefined }[] = [];
    const dialed: DialTarget[] = [];
    const remote = createServer((request, response) => {
      served.push({ path: request.url ?? '', cookie: request.headers.cookie });
      response.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    });
    const resolve: Resolver = (hostname) =>
      Promise.resolve([
        { address: hostname === 'inside.example.com' ? '10.0.0.7' : '93.184.215.14', family: 4 },
      ]);
    const dial = (target: DialTarget) =>
      new Promise<Socket>((done, fail) => {
        dialed.push(target);
        const socket = connect(port, '127.0.0.1');
        socket.once('connect', () => done(socket));
        socket.once('error', fail);
      });
    const escaped = PUBLIC_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    beforeAll(async () => {
      await new Promise<void>((done) => remote.listen(0, '127.0.0.1', done));
      port = (remote.address() as AddressInfo).port;
      handle = await createMailDatabase(driver);
      ({ app, identity } = await createMailApp(handle, {
        sanitize: sanitizerFrom(
          createSanitizer({
            policyVersion: 'test',
            urlPattern: new RegExp(
              `^${escaped}/v1/(?:mail/blobs/[^\\s,"'()\\\\<>]{1,2040}|image-proxy\\?[^\\s,"'()\\\\<>]{1,16384})$`,
            ),
          }),
        ),
        blobUrl: (path) => `${PUBLIC_URL}${path}`,
        imageProxy: { key: KEY, publicUrl: PUBLIC_URL, resolve, dial },
      }));
      gmail = await addMailbox(handle, identity);
      await handle.db.transaction((tx) => upsertFolders(tx, gmail, GMAIL_FOLDERS));
      const item = message({ subject: 'pictures' });
      await handle.db.transaction((tx) => upsertMessages(tx, gmail, [item]));
      await handle.db.transaction((tx) =>
        upsertBodies(tx, gmail, [
          { providerMessageId: item.providerMessageId, html: HTML, text: 'Hi' },
        ]),
      );
      const [row] = await handle.db
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.providerMessageId, item.providerMessageId));
      messageId = row!.id;
    });

    afterAll(async () => {
      await app?.close();
      await handle?.close();
      remote.closeAllConnections();
      await new Promise<void>((done) => remote.close(() => done()));
    });

    const proxiedUrls = (html: string) =>
      [...html.matchAll(/src="([^"]+)"/g)].map((m) => m[1]!.replaceAll('&amp;', '&'));

    it('reports the imageProxy capability', async () => {
      const { body } = await getJson<CapabilitiesResponse>(app, '/v1/capabilities');
      expect(body.capabilities.imageProxy).toEqual({ version: 1 });
    });

    it('keeps blocked images blocked and proxies allowed ones', async () => {
      const blocked = await getJson<{ html: string; remoteImages: number }>(
        app,
        `/v1/mail/messages/${messageId}/body`,
      );
      expect(blocked.body.remoteImages).toBe(2);
      expect(blocked.body.html).not.toContain(IMAGE_PROXY_PATH);

      const allowed = await getJson<{ html: string; remoteImagesAllowed: boolean }>(
        app,
        `/v1/mail/messages/${messageId}/body?remoteImages=allow`,
      );
      expect(allowed.body.remoteImagesAllowed).toBe(true);
      const urls = proxiedUrls(allowed.body.html);
      expect(urls).toHaveLength(2);
      for (const url of urls)
        expect(url.startsWith(`${PUBLIC_URL}${IMAGE_PROXY_PATH}?`)).toBe(true);
      expect(new URL(urls[0]!).searchParams.get('u')).toBe('https://img.example.com/a.png?s=1&t=2');
      expect(new URL(urls[0]!).searchParams.get('t')).toContain(`v1.${identity.userId}.`);
      expect(allowed.body.html).not.toMatch(/src="https:\/\/img\.example\.com/);
    });

    it('serves an allowed image without a cookie, and refuses private hosts', async () => {
      const { body } = await getJson<{ html: string }>(
        app,
        `/v1/mail/messages/${messageId}/body?remoteImages=allow`,
      );
      const [image, inside] = proxiedUrls(body.html).map((url) => {
        const parsed = new URL(url);
        return `${parsed.pathname}${parsed.search}`;
      });
      const response = await app.inject({ method: 'GET', url: image! });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('image/png');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.rawPayload.equals(PNG)).toBe(true);
      expect(served).toEqual([{ path: '/a.png?s=1&t=2', cookie: undefined }]);

      const refused = await app.inject({ method: 'GET', url: inside! });
      expect(refused.statusCode).toBe(502);
      expect(refused.body).toBe('');
      expect(dialed.map((d) => d.servername)).toEqual(['img.example.com']);
    });

    it('refuses missing tokens and users that no longer exist', async () => {
      const missing = await app.inject({
        method: 'GET',
        url: `${IMAGE_PROXY_PATH}?u=${encodeURIComponent('https://img.example.com/a.png')}`,
      });
      expect(missing.statusCode).toBe(403);
      const other = await otherIdentity(handle);
      const minted = new ImageProxy({ key: KEY, publicUrl: PUBLIC_URL })
        .minter(other.userId)
        .proxy('https://img.example.com/c.png')!;
      const path = minted.slice(PUBLIC_URL.length);
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(200);
      await handle.db.delete(users).where(eq(users.id, other.userId));
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(403);
    });
  });
}
