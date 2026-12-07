// SPDX-License-Identifier: AGPL-3.0-only

// Owned blobs and chunked uploads over the real server, on PGlite and Postgres (when
// TEST_DATABASE_URL is set): the upload routes over HTTP (inject) and the in-process
// dispatcher, size and per-user limits, expiry, sniffing and served headers, path safety,
// organization isolation, blob collection (including races with a writer that references a
// blob) and the file sweep.
import {
  MAX_ATTACHMENT_BYTES,
  MAX_PENDING_UPLOAD_BYTES,
  UPLOAD_EXPIRY_MS,
  UPLOAD_PART_BYTES,
  type CompleteUploadResponse,
  type CreateUploadResponse,
} from '@cophrase/contracts';
import {
  CORE_LOCAL_ONLY_TABLES,
  blobs as blobsTable,
  restoreLocalBackup,
  snapshotLocalData,
  uploads as uploadsTable,
  type DatabaseHandle,
  type LocalIdentity,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createInProcessDispatcher } from '../src/dispatcher.ts';
import { localDataTables } from '../src/embedded.ts';
import { defineModule, type ServerModule } from '../src/module.ts';
import {
  BLOB_GRACE_MS,
  BlobService,
  COLLECT_BLOBS_JOB,
  FilesystemBlobStore,
  type BlobStore,
  assertBlobKey,
  collectBlobs,
  createPlatformModule,
  isBlobKey,
  readAll,
  recordedMimeType,
  sniffImage,
  sweepBlobFiles,
} from '../src/modules/platform/index.ts';
import {
  DEMO_MODULES,
  DRIVERS,
  createIdentity,
  createTestApp,
  createTestDatabase,
} from './helpers.ts';

const HOUR = 3_600_000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'latin1');
const WEBP = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'latin1');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML = Buffer.from('<html><script>alert(1)</script></html>');

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** References a test "draft table" keeps, as a module would answer `blobReferences`. */
class References {
  readonly ids = new Set<Id<'blb'>>();
  /** While set, `blobReferences` waits for it (simulates a slow collector mid-transaction). */
  gate: Promise<void> | undefined;
  calls = 0;
}

function referencesModule(refs: References): ServerModule {
  return defineModule({
    id: 'test-refs',
    async blobReferences(_db, _organizationId, blobIds) {
      refs.calls += 1;
      if (refs.gate) await refs.gate;
      return new Set(blobIds.filter((id) => refs.ids.has(id)));
    },
  });
}

interface UploadOptions {
  id?: Id<'upl'>;
  filename?: string;
  mimeType?: string;
  declaredSha256?: string;
}

async function createUpload(app: FastifyInstance, bytes: Uint8Array, options: UploadOptions = {}) {
  const id = options.id ?? newId('upl');
  const response = await app.inject({
    method: 'POST',
    url: '/v1/uploads',
    payload: {
      id,
      filename: options.filename ?? 'file.bin',
      mimeType: options.mimeType ?? 'application/octet-stream',
      size: bytes.byteLength,
      sha256: options.declaredSha256 ?? sha256(bytes),
    },
  });
  return { id, response };
}

function putPart(app: FastifyInstance, id: string, part: number | string, bytes: Uint8Array) {
  return app.inject({
    method: 'PUT',
    url: `/v1/uploads/${id}/parts/${part}`,
    headers: { 'content-type': 'application/octet-stream' },
    payload: Buffer.from(bytes),
  });
}

function complete(app: FastifyInstance, id: string) {
  return app.inject({ method: 'POST', url: `/v1/uploads/${id}/complete` });
}

async function putAllParts(app: FastifyInstance, id: string, bytes: Uint8Array) {
  for (let offset = 0, part = 0; offset < bytes.byteLength; offset += UPLOAD_PART_BYTES, part++) {
    const response = await putPart(
      app,
      id,
      part,
      bytes.subarray(offset, offset + UPLOAD_PART_BYTES),
    );
    expect(response.statusCode, response.body).toBe(200);
  }
}

/** Create, send every part and complete; returns the completion body. */
async function uploadBytes(app: FastifyInstance, bytes: Uint8Array, options: UploadOptions = {}) {
  const { id, response } = await createUpload(app, bytes, options);
  expect(response.statusCode, response.body).toBe(200);
  await putAllParts(app, id, bytes);
  const done = await complete(app, id);
  expect(done.statusCode, done.body).toBe(200);
  return { uploadId: id, ...done.json<CompleteUploadResponse>() };
}

describe('blob store keys and filesystem', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cophrase-blobstore-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('accepts only server-built keys', () => {
    for (const key of ['blobs/org_x/ab/abc_blb_y', 'uploads/org_1/upl_2/0', 'staging/org/ff']) {
      expect(isBlobKey(key)).toBe(true);
    }
    for (const key of [
      '',
      '../etc/passwd',
      'blobs/../../etc',
      'blobs/./x',
      '/abs/path',
      'blobs//x',
      'blobs/x/',
      'Blobs/X',
      'blobs\\x',
      'blobs/.tmp',
      'blobs/x%2f..',
      'blobs/é',
      'blobs/x\u0000',
      `blobs/${'a'.repeat(129)}`,
    ]) {
      expect(() => assertBlobKey(key), key).toThrow('Invalid blob store key');
    }
  });

  it('refuses keys that leave the root on every call', async () => {
    const store = new FilesystemBlobStore({ root });
    await expect(store.put('../outside', new Uint8Array([1]))).rejects.toThrow();
    await expect(store.get('a/../../b')).rejects.toThrow();
    await expect(store.head('..')).rejects.toThrow();
    await expect(store.delete('/etc/passwd')).rejects.toThrow();
    await expect(store.deletePrefix('..')).rejects.toThrow();
    await expect(store.move('a', '../b')).rejects.toThrow();
    expect(existsSync(join(root, '..', 'outside'))).toBe(false);
  });

  it('writes atomically, reads, lists, moves and deletes', async () => {
    const store = new FilesystemBlobStore({ root });
    const written = await store.put('a/b/c', Buffer.from('hello'));
    expect(written).toEqual({ size: 5, sha256: sha256(Buffer.from('hello')) });
    expect((await readAll((await store.get('a/b/c'))!)).toString()).toBe('hello');
    expect(await store.head('a/b/c')).toMatchObject({ size: 5 });
    await store.move('a/b/c', 'a/d');
    expect(await store.get('a/b/c')).toBeNull();
    const keys = [];
    for await (const entry of store.list('a')) keys.push(entry.key);
    expect(keys).toEqual(['a/d']);
    await store.delete('a/d');
    await store.delete('a/d');
    expect(await store.head('a/d')).toBeNull();
  });

  it('never reads or lists through a symbolic link', async () => {
    const store = new FilesystemBlobStore({ root });
    const secret = join(root, '..', `cophrase-secret-${process.pid}`);
    await writeFile(secret, 'secret');
    try {
      await mkdir(join(root, 'a'), { recursive: true });
      await symlink(secret, join(root, 'a', 'link'));
      expect(await store.get('a/link')).toBeNull();
      expect(await store.head('a/link')).toBeNull();
      const keys = [];
      for await (const entry of store.list('a')) keys.push(entry.key);
      expect(keys).toEqual([]);
    } finally {
      await rm(secret, { force: true });
    }
  });

  it('refuses a root inside a database data directory', async () => {
    await writeFile(join(root, 'PG_VERSION'), '17');
    expect(() => new FilesystemBlobStore({ root: join(root, 'blobs') })).toThrow(
      'outside the database data directory',
    );
    expect(() => new FilesystemBlobStore({ root })).toThrow('outside the database data directory');
    expect(() => new FilesystemBlobStore({ root: 'relative/dir' })).toThrow('absolute');
  });
});

describe('sniffing', () => {
  it('recognises only PNG, JPEG, GIF and WebP by content', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(JPEG)).toBe('image/jpeg');
    expect(sniffImage(GIF)).toBe('image/gif');
    expect(sniffImage(WEBP)).toBe('image/webp');
    expect(sniffImage(SVG)).toBeNull();
    expect(sniffImage(HTML)).toBeNull();
    expect(sniffImage(PNG.subarray(0, 4))).toBeNull();
    expect(sniffImage(Buffer.from('RIFF\x10\x00\x00\x00WAVEfmt ', 'latin1'))).toBeNull();
  });

  it('never records an unsniffed image type', () => {
    expect(recordedMimeType(null, 'image/svg+xml')).toBe('application/octet-stream');
    expect(recordedMimeType(null, 'image/png')).toBe('application/octet-stream');
    expect(recordedMimeType(null, 'Application/PDF')).toBe('application/pdf');
    expect(recordedMimeType(null, 'not a type')).toBe('application/octet-stream');
    expect(recordedMimeType('image/gif', 'application/pdf')).toBe('image/gif');
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`owned blobs and uploads (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let root: string;
    let store: FilesystemBlobStore;
    let service: BlobService;
    let refs: References;
    let modules: ServerModule[];
    let clock: number;
    let alice: { app: FastifyInstance; identity: LocalIdentity };
    let bob: { app: FastifyInstance; identity: LocalIdentity }; // same organization
    let mallory: { app: FastifyInstance; identity: LocalIdentity }; // another organization

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'cophrase-blobs-'));
      store = new FilesystemBlobStore({ root });
      service = new BlobService({ store, now: () => clock });
      refs = new References();
      modules = [...DEMO_MODULES, createPlatformModule({ blobs: service }), referencesModule(refs)];
      handle = await createTestDatabase(driver);
      const a = await createTestApp(handle, { modules });
      alice = a;
      const bobIdentity = await createIdentity(handle, {
        organizationId: a.identity.organizationId,
      });
      bob = await createTestApp(handle, { modules, identity: bobIdentity });
      mallory = await createTestApp(handle, { modules, identity: await createIdentity(handle) });
    });

    afterAll(async () => {
      for (const app of [alice?.app, bob?.app, mallory?.app]) await app?.close();
      await handle?.close();
      await rm(root, { recursive: true, force: true });
    });

    beforeEach(async () => {
      clock = Date.now();
      refs.ids.clear();
      refs.gate = undefined;
      await handle.db.delete(uploadsTable);
      await handle.db.delete(blobsTable);
      await rm(root, { recursive: true, force: true });
      await mkdir(root, { recursive: true });
    });

    it('uploads in parts and serves the blob', async () => {
      const bytes = Buffer.alloc(UPLOAD_PART_BYTES + 1000, 7);
      bytes[0] = 0x25; // "%PDF"
      const { id, response } = await createUpload(alice.app, bytes, {
        filename: 'report.pdf',
        mimeType: 'application/pdf',
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id, partSize: UPLOAD_PART_BYTES, parts: 2 });
      expect(Date.parse(response.json<CreateUploadResponse>().expiresAt)).toBe(
        clock + UPLOAD_EXPIRY_MS,
      );

      // Parts can arrive in any order and be re-sent.
      expect((await putPart(alice.app, id, 1, bytes.subarray(UPLOAD_PART_BYTES))).json()).toEqual({
        part: 1,
      });
      await putPart(alice.app, id, 0, Buffer.alloc(UPLOAD_PART_BYTES, 1));
      await putPart(alice.app, id, 0, bytes.subarray(0, UPLOAD_PART_BYTES));
      const done = await complete(alice.app, id);
      expect(done.statusCode, done.body).toBe(200);
      const result = done.json<CompleteUploadResponse>();
      expect(result).toMatchObject({
        size: bytes.byteLength,
        mimeType: 'application/pdf',
        inlineImage: false,
      });

      // Completing again answers the same blob; the parts are gone.
      expect((await complete(alice.app, id)).json()).toEqual(result);
      const [upload] = await handle.db.select().from(uploadsTable).where(eq(uploadsTable.id, id));
      expect(upload).toMatchObject({ state: 'complete', blobId: result.blobId });
      expect(await store.head(`${upload!.storageKey}/0`)).toBeNull();

      const served = await alice.app.inject({
        method: 'GET',
        url: `/v1/blobs/${result.blobId}?filename=report.pdf`,
      });
      expect(served.statusCode).toBe(200);
      expect(served.rawPayload.equals(bytes)).toBe(true);
      expect(served.headers['content-type']).toBe('application/octet-stream');
      expect(served.headers['content-disposition']).toBe(
        `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
      );
      expect(served.headers['x-content-type-options']).toBe('nosniff');
      expect(served.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
      // A download resumes with a range, across the part boundary.
      expect(served.headers.etag).toBe(`"${sha256(bytes)}"`);
      const resumed = await alice.app.inject({
        method: 'GET',
        url: `/v1/blobs/${result.blobId}`,
        headers: { range: `bytes=${UPLOAD_PART_BYTES - 10}-`, 'if-range': served.headers.etag! },
      });
      expect(resumed.statusCode).toBe(206);
      expect(resumed.headers['content-range']).toBe(
        `bytes ${UPLOAD_PART_BYTES - 10}-${bytes.byteLength - 1}/${bytes.byteLength}`,
      );
      expect(resumed.rawPayload.equals(bytes.subarray(UPLOAD_PART_BYTES - 10))).toBe(true);

      // Bob, in the same organization, holds no reference to it: not found, as for no blob.
      expect(
        (await bob.app.inject({ method: 'GET', url: `/v1/blobs/${result.blobId}` })).statusCode,
      ).toBe(404);
    });

    it('works over the in-process dispatcher (desktop request channel)', async () => {
      const dispatcher = createInProcessDispatcher(alice.app);
      const id = newId('upl');
      const created = await dispatcher.request({
        method: 'POST',
        path: '/v1/uploads',
        body: {
          id,
          filename: 'pixel.png',
          mimeType: 'image/png',
          size: PNG.length,
          sha256: sha256(PNG),
        },
      });
      expect(created.status).toBe(200);
      const part = await dispatcher.request({
        method: 'PUT',
        path: `/v1/uploads/${id}/parts/0`,
        body: new Uint8Array(PNG),
      });
      expect(part).toMatchObject({ status: 200, body: { part: 0 } });
      const done = await dispatcher.request({ method: 'POST', path: `/v1/uploads/${id}/complete` });
      expect(done).toMatchObject({
        status: 200,
        body: { mimeType: 'image/png', inlineImage: true },
      });
      const blobId = (done.body as { blobId: string }).blobId;

      // `cophrase://blobs/<id>` reaches only the read route.
      const blob = await dispatcher.blob({ method: 'GET', path: `/v1/blobs/${blobId}` });
      expect(blob.status).toBe(200);
      expect(Buffer.from(blob.body).equals(PNG)).toBe(true);
      expect(blob.headers['content-type']).toBe('image/png');
      expect(blob.headers['content-disposition']).toBe('inline');
      expect(blob.headers['x-content-type-options']).toBe('nosniff');
      const viaBlobChannel = await dispatcher.blob({ method: 'GET', path: '/v1/uploads' });
      expect(viaBlobChannel.status).toBe(404);
    });

    it('sniffs inline images and serves everything else download-only', async () => {
      for (const [bytes, type] of [
        [PNG, 'image/png'],
        [JPEG, 'image/jpeg'],
        [GIF, 'image/gif'],
        [WEBP, 'image/webp'],
      ] as const) {
        const result = await uploadBytes(alice.app, bytes, {
          mimeType: 'application/octet-stream',
        });
        expect(result).toMatchObject({ mimeType: type, inlineImage: true });
      }
      const svg = await uploadBytes(alice.app, SVG, {
        mimeType: 'image/svg+xml',
        filename: 'a.svg',
      });
      expect(svg).toMatchObject({ mimeType: 'application/octet-stream', inlineImage: false });
      const fake = await uploadBytes(alice.app, HTML, { mimeType: 'image/png', filename: 'x.png' });
      expect(fake).toMatchObject({ mimeType: 'application/octet-stream', inlineImage: false });
      const html = await uploadBytes(alice.app, Buffer.concat([HTML, Buffer.from(' ')]), {
        mimeType: 'text/html',
      });
      expect(html).toMatchObject({ mimeType: 'text/html', inlineImage: false });
      for (const blobId of [svg.blobId, fake.blobId, html.blobId]) {
        const served = await alice.app.inject({ method: 'GET', url: `/v1/blobs/${blobId}` });
        expect(served.headers['content-type']).toBe('application/octet-stream');
        expect(served.headers['content-disposition']).toBe('attachment');
        expect(served.headers['x-content-type-options']).toBe('nosniff');
        expect(served.headers['content-security-policy']).toContain('sandbox');
      }
    });

    it('stores identical bytes once per organization', async () => {
      const first = await uploadBytes(alice.app, PNG);
      const second = await uploadBytes(bob.app, PNG);
      expect(second.blobId).toBe(first.blobId);
      const other = await uploadBytes(mallory.app, PNG);
      expect(other.blobId).not.toBe(first.blobId);
      const rows = await handle.db.select().from(blobsTable);
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((row) => row.storageKey)).size).toBe(2);
      for (const row of rows)
        expect(row.storageKey.startsWith(`blobs/${row.organizationId}/`)).toBe(true);
    });

    it('makes retried creates idempotent and refuses a reused id', async () => {
      const { id } = await createUpload(alice.app, PNG);
      const again = await createUpload(alice.app, PNG, { id });
      expect(again.response.statusCode).toBe(200);
      const changed = await createUpload(alice.app, JPEG, { id });
      expect(changed.response.statusCode).toBe(409);
      // Another user or organization cannot claim (or learn about) the id.
      expect((await createUpload(bob.app, PNG, { id })).response.statusCode).toBe(409);
      expect((await createUpload(mallory.app, PNG, { id })).response.statusCode).toBe(409);
    });

    it('refuses a mismatched sha256 and keeps the upload pending', async () => {
      const { id } = await createUpload(alice.app, PNG, { declaredSha256: sha256(JPEG) });
      await putAllParts(alice.app, id, PNG);
      const done = await complete(alice.app, id);
      expect(done.statusCode).toBe(400);
      expect(done.json()).toMatchObject({ code: 'bad_request', message: 'sha256 does not match' });
      expect(await handle.db.select().from(blobsTable)).toHaveLength(0);
      const [upload] = await handle.db.select().from(uploadsTable).where(eq(uploadsTable.id, id));
      expect(upload?.state).toBe('pending');
      const staging = [];
      for await (const entry of store.list('staging')) staging.push(entry.key);
      expect(staging).toEqual([]);
    });

    it('refuses oversize, undersize and out-of-range parts and oversize files', async () => {
      const bytes = Buffer.alloc(UPLOAD_PART_BYTES + 10, 3);
      const { id } = await createUpload(alice.app, bytes);
      // A part over the 4 MB request limit never reaches the handler.
      const tooBig = await putPart(alice.app, id, 0, Buffer.alloc(UPLOAD_PART_BYTES + 1));
      expect(tooBig.statusCode).toBe(400);
      // Each part must have exactly its size.
      expect((await putPart(alice.app, id, 0, Buffer.alloc(10))).statusCode).toBe(400);
      expect((await putPart(alice.app, id, 1, Buffer.alloc(11))).statusCode).toBe(400);
      expect((await putPart(alice.app, id, 1, Buffer.alloc(9))).statusCode).toBe(400);
      expect((await putPart(alice.app, id, 2, Buffer.alloc(10))).statusCode).toBe(400);
      for (const bad of ['-1', '01', 'abc', '1e2', '99999']) {
        expect((await putPart(alice.app, id, bad, Buffer.alloc(10))).statusCode, bad).toBe(400);
      }
      // Only raw bytes are accepted as a part.
      const json = await alice.app.inject({
        method: 'PUT',
        url: `/v1/uploads/${id}/parts/1`,
        payload: Array.from({ length: 10 }, () => 3),
      });
      expect(json.statusCode).toBe(400);
      // Missing parts block completion.
      expect((await putPart(alice.app, id, 1, Buffer.alloc(10, 3))).statusCode).toBe(200);
      const done = await complete(alice.app, id);
      expect(done.statusCode).toBe(400);
      expect(done.json()).toMatchObject({
        message: 'Parts are missing',
        details: { missing: [0] },
      });

      const huge = await alice.app.inject({
        method: 'POST',
        url: '/v1/uploads',
        payload: {
          id: newId('upl'),
          filename: 'big.bin',
          mimeType: 'application/octet-stream',
          size: MAX_ATTACHMENT_BYTES + 1,
          sha256: '0'.repeat(64),
        },
      });
      expect(huge.statusCode).toBe(400);
    });

    it('limits unfinished uploads per user', async () => {
      const declare = (app: FastifyInstance, size: number) =>
        app.inject({
          method: 'POST',
          url: '/v1/uploads',
          payload: {
            id: newId('upl'),
            filename: 'f.bin',
            mimeType: 'application/octet-stream',
            size,
            sha256: '0'.repeat(64),
          },
        });
      const count = MAX_PENDING_UPLOAD_BYTES / MAX_ATTACHMENT_BYTES;
      for (let i = 0; i < count; i++) {
        expect((await declare(alice.app, MAX_ATTACHMENT_BYTES)).statusCode).toBe(200);
      }
      const over = await declare(alice.app, 1);
      expect(over.statusCode).toBe(429);
      expect(over.json()).toMatchObject({
        details: {
          reason: 'pending_upload_limit',
          limitBytes: MAX_PENDING_UPLOAD_BYTES,
          heldBytes: MAX_PENDING_UPLOAD_BYTES,
        },
      });
      // Concurrent creates cannot both slip under the limit.
      await handle.db.delete(uploadsTable);
      const racing = await Promise.all(
        Array.from({ length: count + 3 }, () => declare(alice.app, MAX_ATTACHMENT_BYTES)),
      );
      expect(racing.filter((r) => r.statusCode === 200)).toHaveLength(count);
      expect(racing.filter((r) => r.statusCode === 429)).toHaveLength(3);
      // The limit is per user: Bob (same organization) and Mallory are unaffected.
      expect((await declare(bob.app, MAX_ATTACHMENT_BYTES)).statusCode).toBe(200);
      expect((await declare(mallory.app, MAX_ATTACHMENT_BYTES)).statusCode).toBe(200);
      // Expired uploads no longer count.
      clock += UPLOAD_EXPIRY_MS;
      expect((await declare(alice.app, MAX_ATTACHMENT_BYTES)).statusCode).toBe(200);
    });

    it('counts completed uploads until a reference claims their blob', async () => {
      const count = MAX_PENDING_UPLOAD_BYTES / MAX_ATTACHMENT_BYTES;
      // Distinct 25 MB files (one byte differs), completed: create → parts → complete in a loop.
      const file = Buffer.alloc(MAX_ATTACHMENT_BYTES, 9);
      const done: CompleteUploadResponse[] = [];
      for (let i = 0; i < count; i++) {
        file[0] = i;
        done.push(await uploadBytes(alice.app, file));
      }
      const next = await createUpload(alice.app, PNG);
      expect(next.response.statusCode).toBe(429);
      expect(next.response.json()).toMatchObject({
        details: { reason: 'pending_upload_limit', heldBytes: MAX_PENDING_UPLOAD_BYTES },
      });

      // A draft save stores the reference and releases the upload's hold, in one transaction.
      const owner = {
        organizationId: alice.identity.organizationId,
        userId: alice.identity.userId,
      };
      await handle.db.transaction(async (tx) => {
        await service.requireForReference(tx, owner, [done[0]!.blobId]);
        refs.ids.add(done[0]!.blobId);
      });
      expect((await createUpload(alice.app, PNG)).response.statusCode).toBe(200);
      const held = await handle.db
        .select()
        .from(uploadsTable)
        .where(eq(uploadsTable.blobId, done[0]!.blobId));
      expect(held).toHaveLength(0);
      // The claimed blob stays: the reference holds it now.
      const result = await collectBlobs(handle.db, service, modules, {
        now: clock + HOUR,
        graceMs: 0,
      });
      expect(result).toMatchObject({ removedBlobs: 0, keptBlobs: count });
    });

    it('refuses a reference to a missing or foreign blob', async () => {
      const owner = {
        organizationId: alice.identity.organizationId,
        userId: alice.identity.userId,
      };
      const own = await uploadBytes(alice.app, PNG);
      const foreign = await uploadBytes(mallory.app, JPEG);
      const missing = newId('blb');
      const attempt = handle.db.transaction((tx) =>
        service.requireForReference(tx, owner, [own.blobId, foreign.blobId, missing]),
      );
      await expect(attempt).rejects.toMatchObject({
        code: 'not_found',
        details: { missing: [foreign.blobId, missing] },
      });
      // Nothing was released by the failed attempt.
      const [upload] = await handle.db
        .select()
        .from(uploadsTable)
        .where(eq(uploadsTable.id, own.uploadId));
      expect(upload?.state).toBe('complete');
      // Bob (same organization) may not reference Alice's blob: knowing its id is not enough,
      // and her upload hold stays hers.
      await expect(
        handle.db.transaction((tx) =>
          service.requireForReference(
            tx,
            { organizationId: bob.identity.organizationId, userId: bob.identity.userId },
            [own.blobId],
          ),
        ),
      ).rejects.toMatchObject({ code: 'not_found', details: { missing: [own.blobId] } });
      expect(
        await handle.db.select().from(uploadsTable).where(eq(uploadsTable.id, own.uploadId)),
      ).toHaveLength(1);
    });

    it('holds a late-completed upload’s blob for the grace period', async () => {
      const org = alice.identity.organizationId;
      const old = await service.put(handle.db, org, PNG);
      const { id } = await createUpload(alice.app, PNG);
      await putAllParts(alice.app, id, PNG);
      clock += UPLOAD_EXPIRY_MS - 60_000; // completed a minute before the upload would expire
      const done = await complete(alice.app, id);
      expect(done.json<CompleteUploadResponse>().blobId).toBe(old.id);
      const [upload] = await handle.db.select().from(uploadsTable).where(eq(uploadsTable.id, id));
      expect(upload?.expiresAt.getTime()).toBe(clock + BLOB_GRACE_MS);
      // Two minutes later (past the original expiry) the old, unreferenced blob is still held.
      const result = await collectBlobs(handle.db, service, modules, {
        now: clock + 120_000,
        graceMs: 0,
      });
      expect(result).toMatchObject({ expiredUploads: 0, removedBlobs: 0, keptBlobs: 1 });
    });

    it('refuses to collect without the server modules', async () => {
      await service.put(handle.db, alice.identity.organizationId, Buffer.from('safe'));
      await expect(
        collectBlobs(handle.db, service, [], { now: Date.now() + 2 * BLOB_GRACE_MS }),
      ).rejects.toThrow('needs the server modules');
      await expect(
        collectBlobs(handle.db, service, [referencesModule(refs)], {
          now: Date.now() + 2 * BLOB_GRACE_MS,
        }),
      ).rejects.toThrow('needs the server modules');
      const job = createPlatformModule({ blobs: service }).jobs![COLLECT_BLOBS_JOB]!;
      await expect(
        job.handle({
          db: handle.db,
          job: {} as never,
          signal: new AbortController().signal,
          log: { info: () => {}, warn: () => {}, error: () => {} },
          notifyChanges: () => {},
          modules: [],
          runCommand: () => Promise.reject(new Error('no command runner in this test')),
          publish: () => {},
          deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
          now: Date.now,
        }),
      ).rejects.toThrow('needs the server modules');
      expect(await handle.db.select().from(blobsTable)).toHaveLength(1);
    });

    it('counts only file removals that succeeded', async () => {
      const org = alice.identity.organizationId;
      await store.put(`blobs/${org}/aa/${'a'.repeat(64)}_${newId('blb')}`, Buffer.from('stray'));
      const failing: BlobStore = {
        put: (key, body, options) => store.put(key, body, options),
        get: (key) => store.get(key),
        head: (key) => store.head(key),
        delete: () => Promise.reject(Object.assign(new Error('busy'), { code: 'EPERM' })),
        deletePrefix: (prefix) => store.deletePrefix(prefix),
        move: (from, to) => store.move(from, to),
        list: (prefix) => store.list(prefix),
      };
      const logged: object[] = [];
      const result = await sweepBlobFiles(handle.db, new BlobService({ store: failing }), {
        now: Date.now() + 2 * BLOB_GRACE_MS,
        log: { debug: (obj) => logged.push(obj) },
      });
      expect(result.removedFiles).toBe(0);
      expect(logged).toEqual([expect.objectContaining({ code: 'EPERM' })]);
    });

    it('expires uploads after 24 hours', async () => {
      const { id } = await createUpload(alice.app, Buffer.alloc(UPLOAD_PART_BYTES + 5, 1));
      expect((await putPart(alice.app, id, 1, Buffer.alloc(5, 1))).statusCode).toBe(200);
      clock += UPLOAD_EXPIRY_MS - 1;
      expect((await putPart(alice.app, id, 0, Buffer.alloc(UPLOAD_PART_BYTES, 1))).statusCode).toBe(
        200,
      );
      clock += 1;
      expect((await putPart(alice.app, id, 0, Buffer.alloc(UPLOAD_PART_BYTES, 1))).statusCode).toBe(
        404,
      );
      expect((await complete(alice.app, id)).statusCode).toBe(404);
      const retried = await createUpload(alice.app, Buffer.alloc(UPLOAD_PART_BYTES + 5, 1), { id });
      expect(retried.response.statusCode).toBe(404);

      const result = await collectBlobs(handle.db, service, modules);
      expect(result.expiredUploads).toBe(1);
      expect(await handle.db.select().from(uploadsTable)).toHaveLength(0);
      const parts = [];
      for await (const entry of store.list('uploads')) parts.push(entry.key);
      expect(parts).toEqual([]);
    });

    it('keeps uploads to their user and blobs to their organization', async () => {
      const { id } = await createUpload(alice.app, PNG);
      for (const other of [bob, mallory]) {
        expect((await putPart(other.app, id, 0, PNG)).statusCode).toBe(404);
        expect((await complete(other.app, id)).statusCode).toBe(404);
      }
      await putAllParts(alice.app, id, PNG);
      const done = (await complete(alice.app, id)).json<CompleteUploadResponse>();
      expect((await complete(mallory.app, id)).statusCode).toBe(404);
      const stolen = await mallory.app.inject({ method: 'GET', url: `/v1/blobs/${done.blobId}` });
      expect(stolen.statusCode).toBe(404);
      expect(
        await service.find(handle.db, mallory.identity.organizationId, done.blobId),
      ).toBeNull();
      expect(
        await service.lockForReference(handle.db, mallory.identity.organizationId, [done.blobId]),
      ).toEqual(new Set());
    });

    it('answers 404 to traversal and malformed ids', async () => {
      const done = await uploadBytes(alice.app, PNG);
      for (const url of [
        '/v1/blobs/..%2F..%2Fetc%2Fpasswd',
        '/v1/blobs/../uploads',
        `/v1/blobs/${done.blobId}%00`,
        `/v1/blobs/${done.blobId.toUpperCase()}`,
        '/v1/blobs/blb_00000000000000000000000000',
        `/v1/blobs/${encodeURIComponent(`../${done.blobId}`)}`,
      ]) {
        const response = await alice.app.inject({ method: 'GET', url });
        expect(response.statusCode, url).toBe(404);
      }
      for (const id of ['..%2F..%2Fx', 'upl_..', 'UPL_00000000000000000000000000', 'x']) {
        expect((await putPart(alice.app, id, 0, PNG)).statusCode, id).toBe(404);
        expect((await complete(alice.app, id)).statusCode, id).toBe(404);
      }
      const traversalId = await alice.app.inject({
        method: 'POST',
        url: '/v1/uploads',
        payload: {
          // A traversal id (built, so the repo's import check does not read it as a path).
          id: ['..', '..', 'etc'].join('/'),
          filename: 'x',
          mimeType: 'text/plain',
          size: 1,
          sha256: '0'.repeat(64),
        },
      });
      expect(traversalId.statusCode).toBe(400);
      expect(existsSync(join(root, '..', 'etc'))).toBe(false);
    });

    it('turns a cached blob into an owned one when the same bytes are uploaded', async () => {
      const org = alice.identity.organizationId;
      const cached = await service.put(handle.db, org, PNG, {
        declaredType: 'image/png',
        as: { kind: 'cache', expiresAt: new Date(clock + HOUR) },
      });
      expect(cached).toMatchObject({ kind: 'cache', mimeType: 'image/png' });
      const uploaded = await uploadBytes(alice.app, PNG);
      expect(uploaded.blobId).toBe(cached.id);
      const [row] = await handle.db.select().from(blobsTable).where(eq(blobsTable.id, cached.id));
      expect(row).toMatchObject({ kind: 'owned', expiresAt: null, storageKey: cached.storageKey });
      // Caching the same bytes again never demotes it.
      await service.put(handle.db, org, PNG, {
        as: { kind: 'cache', expiresAt: new Date(clock + HOUR) },
      });
      const [after] = await handle.db.select().from(blobsTable).where(eq(blobsTable.id, cached.id));
      expect(after).toMatchObject({ kind: 'owned', expiresAt: null });
    });

    it('records a server-checked type without making it an inline image', async () => {
      const org = alice.identity.organizationId;
      const logo = await service.put(handle.db, org, SVG, {
        recordedType: 'image/svg+xml',
        as: { kind: 'cache', expiresAt: new Date(clock + HOUR) },
      });
      expect(logo.mimeType).toBe('image/svg+xml');
      const served = await alice.app.inject({ method: 'GET', url: `/v1/blobs/${logo.id}` });
      expect(served.headers['content-type']).toBe('application/octet-stream');
      expect(served.headers['content-disposition']).toBe('attachment');
      await expect(
        service.put(handle.db, org, HTML, { recordedType: 'image/png' }),
      ).rejects.toThrow('must match the sniffed content');
      const staging = [];
      for await (const entry of store.list('staging')) staging.push(entry.key);
      expect(staging).toEqual([]);
    });

    it('collects unreferenced blobs after the grace period only', async () => {
      const org = alice.identity.organizationId;
      const kept = await service.put(handle.db, org, Buffer.from('referenced'));
      const orphan = await service.put(handle.db, org, Buffer.from('orphan'));
      const young = await service.put(handle.db, org, Buffer.from('young'));
      const expiredCache = await service.put(handle.db, org, Buffer.from('cache'), {
        as: { kind: 'cache', expiresAt: new Date(clock + HOUR) },
      });
      const otherOrg = await service.put(
        handle.db,
        mallory.identity.organizationId,
        Buffer.from('m'),
      );
      refs.ids.add(kept.id);

      // Within the grace period nothing owned goes; the cache has not expired either.
      let result = await collectBlobs(handle.db, service, modules, { now: Date.now() + HOUR / 2 });
      expect(result.removedBlobs).toBe(0);

      await handle.db
        .update(blobsTable)
        .set({ createdAt: new Date(Date.now() + 23 * HOUR) })
        .where(eq(blobsTable.id, young.id));
      result = await collectBlobs(handle.db, service, modules, { now: Date.now() + 25 * HOUR });
      expect(result).toMatchObject({ removedBlobs: 3, keptBlobs: 1 });
      const left = (await handle.db.select().from(blobsTable)).map((row) => row.id).sort();
      expect(left).toEqual([kept.id, young.id].sort());
      for (const gone of [orphan, expiredCache, otherOrg]) {
        expect(await store.head(gone.storageKey)).toBeNull();
      }
      expect(await store.head(kept.storageKey)).not.toBeNull();
    });

    it('keeps a completed upload’s blob until the upload expires', async () => {
      const done = await uploadBytes(alice.app, PNG);
      // Even with no grace period the unexpired upload holds the blob for the draft to come.
      let result = await collectBlobs(handle.db, service, modules, {
        now: clock + HOUR,
        graceMs: 0,
      });
      expect(result).toMatchObject({ removedBlobs: 0, keptBlobs: 1 });
      // The draft saves its reference; the upload expires; the blob stays.
      refs.ids.add(done.blobId);
      result = await collectBlobs(handle.db, service, modules, {
        now: clock + UPLOAD_EXPIRY_MS,
        graceMs: 0,
      });
      expect(result).toMatchObject({ expiredUploads: 1, removedBlobs: 0 });
      // Once the draft lets go, it is collected.
      refs.ids.clear();
      result = await collectBlobs(handle.db, service, modules, {
        now: clock + UPLOAD_EXPIRY_MS,
        graceMs: 0,
      });
      expect(result.removedBlobs).toBe(1);
    });

    it('keeps a blob a draft references while collection runs (writer first)', async () => {
      const org = alice.identity.organizationId;
      const blob = await service.put(handle.db, org, Buffer.from('attached'));
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      // The draft save: share-locks the blob, then stores its reference, then commits.
      const save = handle.db.transaction(async (tx) => {
        const found = await service.lockForReference(tx, org, [blob.id]);
        locked();
        await held;
        if (found.has(blob.id)) refs.ids.add(blob.id);
        return found;
      });
      await lockTaken;
      const collecting = collectBlobs(handle.db, service, modules, { now: Date.now() + 25 * HOUR });
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      expect(await save).toEqual(new Set([blob.id]));
      const result = await collecting;
      expect(result.removedBlobs).toBe(0);
      expect(await service.find(handle.db, org, blob.id)).not.toBeNull();
      expect(await store.head(blob.storageKey)).not.toBeNull();
    });

    it('lets a draft see a blob collection removed (collector first)', async () => {
      const org = alice.identity.organizationId;
      const blob = await service.put(handle.db, org, Buffer.from('soon gone'));
      let release!: () => void;
      refs.gate = new Promise<void>((resolve) => (release = resolve));
      const before = refs.calls;
      const collecting = collectBlobs(handle.db, service, modules, { now: Date.now() + 25 * HOUR });
      // Wait until the collector holds the row lock and is asking for references.
      for (let i = 0; i < 200 && refs.calls === before; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(refs.calls).toBeGreaterThan(before);
      const save = handle.db.transaction((tx) => service.lockForReference(tx, org, [blob.id]));
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      expect((await collecting).removedBlobs).toBe(1);
      // The draft learns the blob is gone instead of referencing a deleted blob.
      expect(await save).toEqual(new Set());
    });

    it('never collects a blob mid-upload into the same bytes', async () => {
      const org = alice.identity.organizationId;
      const old = await service.put(handle.db, org, PNG);
      // The same bytes uploaded again (a re-attach) reuse the old row, and the completed
      // upload holds it, so collection right after keeps it for the draft to come.
      const again = await uploadBytes(alice.app, PNG);
      expect(again.blobId).toBe(old.id);
      const result = await collectBlobs(handle.db, service, modules, {
        now: clock + HOUR,
        graceMs: 0,
      });
      expect(result.removedBlobs).toBe(0);
    });

    it('sweeps files no row knows about once they are old', async () => {
      const org = alice.identity.organizationId;
      const blob = await service.put(handle.db, org, Buffer.from('known'));
      const strayBlob = `blobs/${org}/aa/${'a'.repeat(64)}_${newId('blb')}`;
      await store.put(strayBlob, Buffer.from('stray'));
      await store.put(`blobs/${org}/junk`, Buffer.from('junk'));
      await store.put(`uploads/${org}/${newId('upl')}/0`, Buffer.from('part'));
      const { id: pending } = await createUpload(alice.app, Buffer.alloc(UPLOAD_PART_BYTES + 1));
      await putPart(alice.app, pending, 1, Buffer.alloc(1));
      await store.put(`staging/${org}/${'f'.repeat(32)}`, Buffer.from('staged'));

      expect((await sweepBlobFiles(handle.db, service)).removedFiles).toBe(0);
      const result = await sweepBlobFiles(handle.db, service, { now: Date.now() + 25 * HOUR });
      expect(result.removedFiles).toBe(4);
      const left = [];
      for await (const entry of store.list('blobs')) left.push(entry.key);
      for await (const entry of store.list('uploads')) left.push(entry.key);
      for await (const entry of store.list('staging')) left.push(entry.key);
      const [upload] = await handle.db
        .select()
        .from(uploadsTable)
        .where(eq(uploadsTable.id, pending));
      expect(left.sort()).toEqual([blob.storageKey, `${upload!.storageKey}/1`].sort());
    });

    it('keeps blob metadata in the local-data backup and files across a rebuild', async () => {
      expect(CORE_LOCAL_ONLY_TABLES).toContain('public.blobs');
      expect(CORE_LOCAL_ONLY_TABLES).not.toContain('public.uploads');
      const done = await uploadBytes(alice.app, PNG);
      const backup = await snapshotLocalData(handle.db, localDataTables(modules));
      // A blob written after the backup: its row is lost in the rebuild, its file is not.
      const late = await service.put(handle.db, alice.identity.organizationId, Buffer.from('late'));

      const rebuilt = await createTestDatabase(driver);
      try {
        const restored = await restoreLocalBackup(rebuilt.db, backup);
        expect(restored.restored).toContainEqual({ table: 'public.blobs', rows: 1 });
        const app = await createTestApp(rebuilt, { modules, identity: alice.identity });
        try {
          const served = await app.app.inject({ method: 'GET', url: `/v1/blobs/${done.blobId}` });
          expect(served.statusCode).toBe(200);
          expect(served.rawPayload.equals(PNG)).toBe(true);
          // The late blob's file has no row any more; the sweep removes it after the grace.
          await sweepBlobFiles(rebuilt.db, service, { now: Date.now() + 25 * HOUR });
          expect(await store.head(late.storageKey)).toBeNull();
          expect(
            await store.head(
              (await service.find(rebuilt.db, alice.identity.organizationId, done.blobId))!
                .storageKey,
            ),
          ).not.toBeNull();
        } finally {
          await app.app.close();
        }
      } finally {
        await rebuilt.close();
      }
    });
  });
}
