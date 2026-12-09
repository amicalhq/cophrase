// SPDX-License-Identifier: AGPL-3.0-only

// What a client with a bounded cache uses: the feed's `since` (thread changes older than the
// window left out, the cursor still moving past them, paging resuming after a cut), body
// prefetch (`POST /v1/mail/bodies`) and byte ranges on the mail blob routes.
import {
  BODY_PREFETCH_MAX,
  BODY_PREFETCH_MAX_BYTES,
  BODY_PREFETCH_MAX_MS,
  BodyPrefetchResponse,
  ChangesResponse,
  MessageBody,
  type Change,
  type ThreadSummary,
} from '@cophrase/contracts';
import { type DatabaseHandle, type LocalIdentity } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FilesystemBlobCache } from '../src/blob-cache.ts';
import {
  deleteMessages,
  upsertBodies,
  upsertFolders,
  upsertMessages,
  type MailboxRef,
} from '../src/repository.ts';
import { attachments } from '../src/schema.ts';
import { passThroughSanitize } from '../src/testing.ts';
import {
  DRIVERS,
  GMAIL_FOLDERS,
  addMailbox,
  attachment,
  createMailApp,
  createMailDatabase,
  getJson,
  message,
  otherIdentity,
} from './helpers.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 20);
/** The window's start: 30 days back. */
const SINCE = new Date(NOW - 30 * DAY).toISOString();

async function feed(app: FastifyInstance, query: string): Promise<Change[][]> {
  const pages: Change[][] = [];
  let cursor = '0';
  for (;;) {
    const { status, body } = await getJson<ChangesResponse>(
      app,
      `/v1/changes?cursor=${cursor}&${query}`,
    );
    expect(status, JSON.stringify(body)).toBe(200);
    const page = ChangesResponse.parse(body);
    // The cursor only moves forward, dropped changes or not.
    expect(BigInt(page.cursor) >= BigInt(cursor)).toBe(true);
    pages.push(page.changes);
    cursor = page.cursor;
    if (!page.hasMore) return pages;
  }
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`sync for a bounded cache on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let box: MailboxRef;
    const recent: string[] = [];
    const old: string[] = [];

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      const created = await createMailApp(handle);
      app = created.app;
      box = await addMailbox(handle, created.identity);
      await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      // Interleaved, so cuts fall between kept and dropped changes.
      const batch = Array.from({ length: 12 }, (_, i) =>
        message({
          providerMessageId: `m${i}`,
          providerThreadId: `t${i}`,
          internalDate: new Date(i % 2 === 0 ? NOW - i * DAY : NOW - (40 + i) * DAY),
          subject: `Thread ${i}`,
          folders: ['INBOX'],
        }),
      );
      for (const item of batch) {
        await handle.db.transaction((tx) => upsertMessages(tx, box, [item]));
      }
      const { body } = await getJson<{ threads: ThreadSummary[] }>(
        app,
        `/v1/mail/threads?mailboxId=${box.id}&limit=50`,
      );
      for (const thread of body.threads) {
        (Date.parse(thread.sortAt) >= Date.parse(SINCE) ? recent : old).push(thread.id);
      }
      expect(recent).toHaveLength(6);
      expect(old).toHaveLength(6);
    });
    afterAll(async () => {
      await app?.close();
      await handle?.close();
    });

    it('sends threads older than the window as dataless deletes, and nothing else changes', async () => {
      const all = (await feed(app, 'limit=1000')).flat();
      const windowed = (await feed(app, `limit=1000&since=${encodeURIComponent(SINCE)}`)).flat();
      const threadIds = (changes: Change[], op: Change['op']) =>
        new Set(changes.filter((c) => c.entity === 'thread' && c.op === op).map((c) => c.entityId));
      expect([...threadIds(all, 'upsert')].sort()).toEqual([...recent, ...old].sort());
      expect([...threadIds(windowed, 'upsert')].sort()).toEqual([...recent].sort());
      expect([...threadIds(windowed, 'delete')].sort()).toEqual([...old].sort());
      for (const change of windowed.filter((c) => c.op === 'delete' && old.includes(c.entityId))) {
        expect(change.data).toBeUndefined();
      }
      // Same changes, same order: only old threads' upserts became deletes.
      expect(windowed.map((c) => c.seq)).toEqual(all.map((c) => c.seq));
      const others = (changes: Change[]) => changes.filter((c) => c.entity !== 'thread');
      expect(others(windowed)).toEqual(others(all));
      // Messages travel inside threads: the feed has no message changes to window.
      expect(all.some((c) => c.entity === 'message')).toBe(false);
    });

    it('ends on the same cursor and resumes after every cut', async () => {
      const whole = await feed(app, `limit=1000&since=${encodeURIComponent(SINCE)}`);
      const total = whole.flat();
      for (const limit of [1, 2, 3, 5]) {
        const pages = await feed(app, `limit=${limit}&since=${encodeURIComponent(SINCE)}`);
        // Some pages come back empty (every change in them dropped) and still advance.
        expect(pages.flat()).toEqual(total);
        expect(new Set(pages.flat().map((c) => c.seq)).size).toBe(total.length);
      }
      const unwindowed = await getJson<ChangesResponse>(app, '/v1/changes?cursor=0&limit=1000');
      const windowed = await getJson<ChangesResponse>(
        app,
        `/v1/changes?cursor=0&limit=1000&since=${encodeURIComponent(SINCE)}`,
      );
      expect(windowed.body.cursor).toBe(unwindowed.body.cursor);
    });

    it('deletes a cached thread that leaves the window', async () => {
      await handle.db.transaction((tx) =>
        upsertMessages(tx, box, [
          message({
            providerMessageId: 'leaving-old',
            providerThreadId: 'leaving',
            subject: 'Leaving',
            internalDate: new Date(NOW - 60 * DAY),
            folders: ['INBOX'],
          }),
          message({
            providerMessageId: 'leaving-new',
            providerThreadId: 'leaving',
            subject: 'Leaving',
            internalDate: new Date(NOW - DAY),
            folders: ['INBOX'],
          }),
        ]),
      );
      const since = encodeURIComponent(SINCE);
      const before = (await feed(app, `limit=1000&since=${since}`)).flat();
      const leaving = before.findLast(
        (c) =>
          c.entity === 'thread' && (c.data as ThreadSummary | undefined)?.subject === 'Leaving',
      )!;
      expect(leaving.op).toBe('upsert');
      const cursor = (await getJson<ChangesResponse>(app, '/v1/changes?cursor=0&limit=1000')).body
        .cursor;
      // Its newest message is deleted: the thread's position falls before the window.
      await handle.db.transaction((tx) => deleteMessages(tx, box, ['leaving-new']));
      const after = await getJson<ChangesResponse>(
        app,
        `/v1/changes?cursor=${cursor}&limit=1000&since=${since}`,
      );
      const change = after.body.changes.find(
        (c) => c.entity === 'thread' && c.entityId === leaving.entityId,
      );
      expect(change).toMatchObject({ op: 'delete', entityId: leaving.entityId });
      expect(change!.data).toBeUndefined();
      // Without the window the same change is an upsert.
      const plain = await getJson<ChangesResponse>(app, `/v1/changes?cursor=${cursor}&limit=1000`);
      expect(
        plain.body.changes.find((c) => c.entity === 'thread' && c.entityId === leaving.entityId),
      ).toMatchObject({ op: 'upsert' });
    });

    it('refuses a since that is not a timestamp', async () => {
      const { status } = await getJson(app, '/v1/changes?cursor=0&since=yesterday');
      expect(status).toBe(400);
    });
  });
}

const LOGO = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 7) % 256));
const DOC = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 199));

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`body prefetch and blob ranges on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    let app: FastifyInstance;
    let otherApp: FastifyInstance;
    let cacheDir: string;
    let box: MailboxRef;
    let identity: LocalIdentity;
    const ids = new Map<string, Id<'msg'>>();
    let foreign: Id<'msg'>;
    let cache: FilesystemBlobCache;
    let fetches = 0;

    beforeAll(async () => {
      handle = await createMailDatabase(driver);
      cacheDir = await mkdtemp(join(tmpdir(), 'cophrase-mail-prefetch-'));
      cache = new FilesystemBlobCache({ dir: cacheDir });
      const options = {
        sanitize: passThroughSanitize,
        blobUrl: (path: string) => `https://mail.example${path}`,
        blobCache: cache,
        fetchBlob: (request: { attachment: { providerRef: string } }) => {
          fetches += 1;
          return Promise.resolve(request.attachment.providerRef === 'logo' ? LOGO : DOC);
        },
        fetchBody: (request: { providerMessageId: string }) =>
          request.providerMessageId === 'broken'
            ? Promise.reject(new ProviderError('network', 'Provider unreachable'))
            : Promise.resolve({ html: '<p>fetched</p>', text: 'fetched' }),
      };
      const created = await createMailApp(handle, options);
      app = created.app;
      identity = created.identity;
      box = await addMailbox(handle, created.identity);
      await handle.db.transaction((tx) => upsertFolders(tx, box, GMAIL_FOLDERS));
      const result = await handle.db.transaction((tx) =>
        upsertMessages(tx, box, [
          message({
            providerMessageId: 'stored',
            attachments: [
              attachment({
                providerRef: 'logo',
                contentId: '<logo@x>',
                inline: true,
                mimeType: 'image/png',
              }),
              attachment({
                providerRef: 'doc',
                filename: 'report.pdf',
                mimeType: 'application/pdf',
              }),
            ],
          }),
          message({ providerMessageId: 'fetched' }),
          message({ providerMessageId: 'broken' }),
        ]),
      );
      for (const key of ['stored', 'fetched', 'broken']) ids.set(key, result.messageIds.get(key)!);
      await handle.db.transaction((tx) =>
        upsertBodies(tx, box, [
          {
            providerMessageId: 'stored',
            html: '<p>Hi</p><img src="cid:logo@x">',
            text: 'Hi',
          },
        ]),
      );
      const other = await otherIdentity(handle);
      otherApp = (await createMailApp(handle, options, other)).app;
      const otherBox = await addMailbox(handle, other);
      await handle.db.transaction((tx) => upsertFolders(tx, otherBox, GMAIL_FOLDERS));
      const theirs = await handle.db.transaction((tx) =>
        upsertMessages(tx, otherBox, [message({ providerMessageId: 'theirs' })]),
      );
      foreign = theirs.messageIds.get('theirs')!;
    });
    afterAll(async () => {
      await app?.close();
      await otherApp?.close();
      await handle?.close();
      await rm(cacheDir, { recursive: true, force: true });
    });

    const prefetch = (messageIds: string[]) =>
      app.inject({ method: 'POST', url: '/v1/mail/bodies', payload: { messageIds } });

    it('answers each readable body as the single route does, and lists the rest', async () => {
      const unknown = newId('msg');
      const response = await prefetch([
        ids.get('stored')!,
        ids.get('fetched')!,
        foreign,
        ids.get('broken')!,
        unknown,
        ids.get('stored')!,
      ]);
      expect(response.statusCode, response.body).toBe(200);
      const body = BodyPrefetchResponse.parse(response.json());
      expect(body.bodies.map((entry) => entry.messageId)).toEqual([
        ids.get('stored'),
        ids.get('fetched'),
      ]);
      expect(body.missing).toEqual([foreign, ids.get('broken'), unknown]);
      const single = await getJson<MessageBody>(app, `/v1/mail/messages/${ids.get('stored')}/body`);
      expect(body.bodies[0]!.body).toEqual(MessageBody.parse(single.body));
      expect(body.bodies[0]!.body.html).toContain(
        `https://mail.example/v1/mail/blobs/messages/${ids.get('stored')}/cid/logo%40x`,
      );
      expect(body.bodies[1]!.body).toMatchObject({ html: '<p>fetched</p>', text: 'fetched' });
    });

    it('stops at the size budget and lists the rest as missing', async () => {
      const big = `<p>${'x'.repeat(3 * 1024 * 1024)}</p>`;
      const stored = await handle.db.transaction(async (tx) => {
        const result = await upsertMessages(
          tx,
          box,
          Array.from({ length: 4 }, (_, i) => message({ providerMessageId: `big${i}` })),
        );
        await upsertBodies(
          tx,
          box,
          Array.from({ length: 4 }, (_, i) => ({
            providerMessageId: `big${i}`,
            html: big,
            text: null,
          })),
        );
        return result;
      });
      const bigIds = Array.from({ length: 4 }, (_, i) => stored.messageIds.get(`big${i}`)!);
      const response = await prefetch(bigIds);
      const body = BodyPrefetchResponse.parse(response.json());
      // 3 MB each against 8 MB: three fit before the budget is reached.
      expect(body.bodies.map((entry) => entry.messageId)).toEqual(bigIds.slice(0, 3));
      expect(body.missing).toEqual([bigIds[3]]);
      expect(BODY_PREFETCH_MAX_BYTES).toBe(8 * 1024 * 1024);
    });

    it('takes between one and the most messages', async () => {
      expect((await prefetch([])).statusCode).toBe(400);
      const most = Array.from({ length: BODY_PREFETCH_MAX }, () => newId('msg'));
      const full = await prefetch(most);
      expect(full.statusCode).toBe(200);
      expect(BodyPrefetchResponse.parse(full.json()).missing).toHaveLength(BODY_PREFETCH_MAX);
      expect((await prefetch([...most, newId('msg')])).statusCode).toBe(400);
      expect((await prefetch(['not-an-id'])).statusCode).toBe(400);
    });

    it('serves a cached attachment by its hash, reading only what it sends', async () => {
      const [doc] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.providerRef, 'doc'));
      const url = `/v1/mail/blobs/attachments/${doc!.id}`;
      await app.inject({ method: 'GET', url });
      const [cached] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.id, doc!.id));
      const fetched = fetches;
      const whole = vi.spyOn(cache, 'get');
      const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=4000-' } });
      expect(part.statusCode).toBe(206);
      expect(part.rawPayload.equals(DOC.subarray(4000))).toBe(true);
      expect(part.headers.etag).toBe(`"${cached!.blobCacheKey}"`);
      const head = await app.inject({ method: 'HEAD', url });
      expect(head.headers['content-length']).toBe(String(DOC.length));
      const unchanged = await app.inject({
        method: 'GET',
        url,
        headers: { 'if-none-match': `"${cached!.blobCacheKey}"` },
      });
      expect(unchanged.statusCode).toBe(304);
      // Neither the provider nor a whole-file read of the cache.
      expect(fetches).toBe(fetched);
      expect(whole).not.toHaveBeenCalled();
      whole.mockRestore();
    });

    it('fetches an attachment again when its cached file is gone', async () => {
      const [doc] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.providerRef, 'doc'));
      const url = `/v1/mail/blobs/attachments/${doc!.id}`;
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
      const [cached] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.id, doc!.id));
      const key = cached!.blobCacheKey!;
      // Evicted behind the cache's back (another process, a cleanup).
      await rm(join(cacheDir, key.slice(0, 2), key), { force: true });
      const before = fetches;
      const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=0-99' } });
      expect(part.statusCode).toBe(206);
      expect(part.rawPayload.equals(DOC.subarray(0, 100))).toBe(true);
      expect(part.headers.etag).toBe(`"${key}"`);
      expect(fetches).toBe(before + 1);
      // Cached again: the next read comes from the cache.
      const whole = await app.inject({ method: 'GET', url });
      expect(whole.rawPayload.equals(DOC)).toBe(true);
      expect(fetches).toBe(before + 1);
    });

    it('stops at the time budget and lists the rest as missing', async () => {
      const slow = await createMailApp(
        handle,
        {
          sanitize: passThroughSanitize,
          fetchBody: () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ html: '<p>slow</p>', text: 'slow' }), 200 * TIMING_SCALE),
            ),
          bodyPrefetchTimeMs: 300 * TIMING_SCALE,
        },
        identity,
      );
      try {
        const stored = await handle.db.transaction((tx) =>
          upsertMessages(
            tx,
            box,
            Array.from({ length: 5 }, (_, i) => message({ providerMessageId: `slow${i}` })),
          ),
        );
        const slowIds = Array.from({ length: 5 }, (_, i) => stored.messageIds.get(`slow${i}`)!);
        const response = await slow.app.inject({
          method: 'POST',
          url: '/v1/mail/bodies',
          payload: { messageIds: slowIds },
        });
        const body = BodyPrefetchResponse.parse(response.json());
        // 200 ms each against 300 ms, both times TIMING_SCALE: the second starts while up to 100 ms
        // of rendering and storing the first fits in the budget, and a third never starts; the rest
        // wait for the next request.
        expect(body.bodies.map((entry) => entry.messageId)).toEqual(slowIds.slice(0, 2));
        expect(body.missing).toEqual(slowIds.slice(2));
        expect(BODY_PREFETCH_MAX_MS).toBe(10_000);
      } finally {
        await slow.app.close();
      }
    });

    it('serves the cid and attachment routes in ranges, and as HEAD', async () => {
      const [doc] = await handle.db
        .select()
        .from(attachments)
        .where(eq(attachments.providerRef, 'doc'));
      const routes = [
        { url: `/v1/mail/blobs/messages/${ids.get('stored')}/cid/logo%40x`, bytes: LOGO },
        { url: `/v1/mail/blobs/attachments/${doc!.id}`, bytes: DOC },
      ];
      for (const { url, bytes } of routes) {
        const whole = await app.inject({ method: 'GET', url });
        expect(whole.statusCode, url).toBe(200);
        expect(whole.headers['accept-ranges']).toBe('bytes');
        expect(whole.headers['content-length']).toBe(String(bytes.length));
        expect(whole.headers.etag).toMatch(/^"[^"]+"$/);
        const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=10-109' } });
        expect(part.statusCode).toBe(206);
        expect(part.headers['content-range']).toBe(`bytes 10-109/${bytes.length}`);
        expect(part.headers['content-length']).toBe('100');
        expect(part.headers['content-type']).toBe(whole.headers['content-type']);
        expect(part.rawPayload.equals(bytes.subarray(10, 110))).toBe(true);
        const past = await app.inject({
          method: 'GET',
          url,
          headers: { range: `bytes=${bytes.length}-` },
        });
        expect(past.statusCode).toBe(416);
        expect(past.headers['content-range']).toBe(`bytes */${bytes.length}`);
        const head = await app.inject({ method: 'HEAD', url });
        expect(head.statusCode).toBe(200);
        expect(head.headers['content-length']).toBe(String(bytes.length));
        expect(head.headers['content-type']).toBe(whole.headers['content-type']);
        expect(head.rawPayload.byteLength).toBe(0);
        // Another workspace's caller gets nothing, ranged or not.
        const stranger = await otherApp.inject({
          method: 'GET',
          url,
          headers: { range: 'bytes=0-1' },
        });
        expect(stranger.statusCode).toBe(404);
      }
    });
  });
}
