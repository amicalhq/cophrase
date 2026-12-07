// SPDX-License-Identifier: AGPL-3.0-only

// Chunked uploads and the owned-blob route. Plain request/response routes, so they work over HTTP and the desktop
// MessagePort channel alike (the read-only `cophrase://` scheme serves only `GET /v1/blobs/:id`):
//
//   POST /v1/uploads                 {id, filename, mimeType, size, sha256} → {id, partSize, parts, expiresAt}
//   PUT  /v1/uploads/:id/parts/:n    raw bytes (application/octet-stream), n from 0 → {part}
//   POST /v1/uploads/:id/complete    checks size and sha256, sniffs → {blobId, size, mimeType, inlineImage}
//   GET  /v1/blobs/:id               the organization's blob (images inline, other files download-only)
//
// Uploads belong to the user who created them (every lookup is by organization and user).
// Uploads expire after UPLOAD_EXPIRY_MS. A completed upload keeps its blob from collection until
// it expires (at least BLOB_GRACE_MS after completing), which covers the time between completing
// and saving the draft that references the blob. Every unexpired upload row of a user, pending
// or complete, counts against MAX_PENDING_UPLOAD_BYTES; the transaction that stores a reference
// deletes the completed row (`BlobService.requireForReference`), so the limit covers only bytes
// nothing references yet.
import {
  CreateUploadRequest,
  MAX_PENDING_UPLOAD_BYTES,
  UPLOAD_EXPIRY_MS,
  UPLOAD_PART_BYTES,
  type CompleteUploadResponse,
  type CreateUploadResponse,
} from '@cophrase/contracts';
import {
  uploads,
  type Executor,
  organizationScope,
  idInUse,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, gt, sql } from 'drizzle-orm';
import { ServerError, badRequestFromZod } from '../../errors.ts';
import type { ModuleApi, RequestContext } from '../../module.ts';
import { BLOB_GRACE_MS } from './blob-collection.ts';
import { assertBlobKey } from './blob-store.ts';
import { BlobTooLargeError, type BlobRecord, type BlobService, type StagedBlob } from './blobs.ts';
import { isInlineImageType } from './sniff.ts';

type UploadRecord = typeof uploads.$inferSelect;

const UPLOAD_ID = /^upl_[0-9a-z]{26}$/;
const PART_NUMBER = /^(0|[1-9][0-9]{0,3})$/;

export function uploadStorageKey(organizationId: Id<'org'>, uploadId: Id<'upl'>): string {
  const key = `uploads/${organizationId}/${uploadId}`;
  assertBlobKey(key);
  return key;
}

function partKey(upload: UploadRecord, part: number): string {
  const key = `${upload.storageKey}/${part}`;
  assertBlobKey(key);
  return key;
}

export function partCount(size: number, partSize: number): number {
  return Math.ceil(size / partSize);
}

function expectedPartLength(upload: UploadRecord, part: number): number {
  const count = partCount(upload.size, upload.partSize);
  return part < count - 1 ? upload.partSize : upload.size - (count - 1) * upload.partSize;
}

function uploadId(value: unknown): Id<'upl'> {
  if (typeof value !== 'string' || !UPLOAD_ID.test(value)) {
    throw new ServerError('not_found', 'Upload not found');
  }
  return value as Id<'upl'>;
}

function createResponse(upload: UploadRecord): CreateUploadResponse {
  return {
    id: upload.id,
    partSize: upload.partSize,
    parts: partCount(upload.size, upload.partSize),
    expiresAt: upload.expiresAt.toISOString(),
  };
}

function completeResponse(blob: BlobRecord): CompleteUploadResponse {
  return {
    blobId: blob.id,
    size: blob.size,
    mimeType: blob.mimeType,
    inlineImage: isInlineImageType(blob.mimeType),
  };
}

/** The per-user lock that serializes a user's upload creation (the pending-bytes check). */
async function lockUser(tx: Executor, ctx: RequestContext): Promise<void> {
  const key = `cophrase.uploads:${ctx.organizationId}:${ctx.userId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/**
 * Bytes the user's unexpired uploads hold, pending or complete: a completed upload's blob is
 * kept unreferenced until the upload expires or a reference claims it, so it still counts.
 */
export async function heldUploadBytes(
  db: Executor,
  organizationId: ScopeOrganizationId,
  userId: Id<'usr'>,
  now: Date,
): Promise<number> {
  const [row] = await db
    .select({ held: sql<string>`coalesce(sum(${uploads.size}), 0)` })
    .from(uploads)
    .where(
      organizationScope(organizationId).where(
        uploads,
        eq(uploads.userId, userId),
        gt(uploads.expiresAt, now),
      ),
    );
  return Number(row?.held ?? 0);
}

async function findUpload(
  db: Executor,
  ctx: RequestContext,
  id: Id<'upl'>,
): Promise<UploadRecord | undefined> {
  const [row] = await db
    .select()
    .from(uploads)
    .where(
      organizationScope(ctx.organizationId).where(
        uploads,
        eq(uploads.id, id),
        eq(uploads.userId, ctx.userId),
      ),
    );
  return row;
}

export interface UploadHandlers {
  create: (ctx: RequestContext, body: unknown) => Promise<CreateUploadResponse>;
  putPart: (
    ctx: RequestContext,
    id: unknown,
    part: unknown,
    body: unknown,
  ) => Promise<{ part: number }>;
  complete: (ctx: RequestContext, id: unknown) => Promise<CompleteUploadResponse>;
}

export function uploadHandlers(db: Executor, blobs: BlobService): UploadHandlers {
  const store = blobs.store;

  async function create(ctx: RequestContext, body: unknown): Promise<CreateUploadResponse> {
    const parsed = CreateUploadRequest.safeParse(body);
    if (!parsed.success) throw badRequestFromZod(parsed.error, 'Invalid upload');
    const request = parsed.data;
    const now = new Date(blobs.now());
    return db.transaction(async (tx) => {
      await lockUser(tx, ctx);
      // A retried create finds its row; an id is unique across workspaces, so one taken
      // elsewhere is refused the same way as a different upload here.
      const [existing] = await tx
        .select()
        .from(uploads)
        .where(organizationScope(ctx).where(uploads, eq(uploads.id, request.id)));
      if (!existing && (await idInUse(tx, uploads, request.id))) {
        throw new ServerError('conflict', 'Upload id already used');
      }
      if (existing) {
        const same =
          existing.organizationId === ctx.organizationId &&
          existing.userId === ctx.userId &&
          existing.filename === request.filename &&
          existing.mimeType === request.mimeType &&
          existing.size === request.size &&
          existing.sha256 === request.sha256;
        if (!same) throw new ServerError('conflict', 'Upload id already used');
        if (existing.expiresAt <= now) throw new ServerError('not_found', 'Upload expired');
        return createResponse(existing);
      }
      const held = await heldUploadBytes(tx, ctx.organizationId, ctx.userId, now);
      if (held + request.size > MAX_PENDING_UPLOAD_BYTES) {
        throw new ServerError('rate_limited', 'Too many unfinished uploads', {
          reason: 'pending_upload_limit',
          limitBytes: MAX_PENDING_UPLOAD_BYTES,
          heldBytes: held,
        });
      }
      const [row] = await tx
        .insert(uploads)
        .values(
          organizationScope(ctx.organizationId).values({
            id: request.id,
            userId: ctx.userId,
            filename: request.filename,
            mimeType: request.mimeType,
            size: request.size,
            sha256: request.sha256,
            partSize: UPLOAD_PART_BYTES,
            storageKey: uploadStorageKey(ctx.organizationId, request.id),
            expiresAt: new Date(now.getTime() + UPLOAD_EXPIRY_MS),
            createdAt: now,
            updatedAt: now,
          }),
        )
        .returning();
      return createResponse(row!);
    });
  }

  async function putPart(
    ctx: RequestContext,
    rawId: unknown,
    rawPart: unknown,
    body: unknown,
  ): Promise<{ part: number }> {
    const id = uploadId(rawId);
    if (typeof rawPart !== 'string' || !PART_NUMBER.test(rawPart)) {
      throw new ServerError('bad_request', 'Invalid part number');
    }
    const part = Number(rawPart);
    const now = new Date(blobs.now());
    const upload = await findUpload(db, ctx, id);
    if (!upload || upload.state !== 'pending' || upload.expiresAt <= now) {
      throw new ServerError('not_found', 'Upload not found');
    }
    if (part >= partCount(upload.size, upload.partSize)) {
      throw new ServerError('bad_request', 'No such part', { part });
    }
    const expected = expectedPartLength(upload, part);
    if (!(body instanceof Uint8Array) || body.byteLength !== expected) {
      throw new ServerError('bad_request', 'Part has the wrong size', {
        part,
        expectedBytes: expected,
      });
    }
    const key = partKey(upload, part);
    await store.put(key, body, { size: body.byteLength });
    const [updated] = await db
      .update(uploads)
      .set({
        receivedParts: sql`(select array_agg(distinct p order by p) from unnest(array_append(${uploads.receivedParts}, ${part}::integer)) as p)`,
        updatedAt: now,
      })
      .where(
        organizationScope(ctx.organizationId).where(
          uploads,
          eq(uploads.id, id),
          eq(uploads.userId, ctx.userId),
          eq(uploads.state, 'pending'),
          gt(uploads.expiresAt, now),
        ),
      )
      .returning({ id: uploads.id });
    if (!updated) {
      // Completed or expired meanwhile: the part is not needed.
      await store.delete(key).catch(() => {});
      throw new ServerError('not_found', 'Upload not found');
    }
    return { part };
  }

  async function existingResult(ctx: RequestContext, upload: UploadRecord) {
    const blob = upload.blobId ? await blobs.find(db, ctx.organizationId, upload.blobId) : null;
    if (!blob) throw new ServerError('not_found', 'Upload not found');
    return completeResponse(blob);
  }

  async function complete(ctx: RequestContext, rawId: unknown): Promise<CompleteUploadResponse> {
    const id = uploadId(rawId);
    const now = new Date(blobs.now());
    const upload = await findUpload(db, ctx, id);
    if (!upload || upload.expiresAt <= now) throw new ServerError('not_found', 'Upload not found');
    if (upload.state === 'complete') return existingResult(ctx, upload);

    const count = partCount(upload.size, upload.partSize);
    const received = new Set(upload.receivedParts);
    const missing = Array.from({ length: count }, (_, i) => i).filter((i) => !received.has(i));
    if (missing.length > 0) {
      throw new ServerError('bad_request', 'Parts are missing', { missing: missing.slice(0, 50) });
    }

    async function* parts(): AsyncIterable<Uint8Array> {
      for (let i = 0; i < count; i += 1) {
        const stream = await store.get(partKey(upload!, i));
        if (!stream) throw new ServerError('bad_request', 'Parts are missing', { missing: [i] });
        for await (const chunk of stream) yield chunk as Uint8Array;
      }
    }

    let staged: StagedBlob;
    try {
      staged = await blobs.stage(ctx.organizationId, parts(), {
        declaredType: upload.mimeType,
        maxBytes: upload.size,
        expectedSize: upload.size,
      });
    } catch (error) {
      if (error instanceof BlobTooLargeError) {
        throw new ServerError('bad_request', 'Size does not match');
      }
      throw error;
    }
    if (staged.size !== upload.size || staged.sha256 !== upload.sha256) {
      await blobs.discard(staged).catch(() => {});
      throw new ServerError(
        'bad_request',
        staged.size !== upload.size ? 'Size does not match' : 'sha256 does not match',
      );
    }

    let blob: BlobRecord | null;
    try {
      blob = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select()
          .from(uploads)
          .where(
            organizationScope(ctx.organizationId).where(
              uploads,
              eq(uploads.id, id),
              eq(uploads.userId, ctx.userId),
            ),
          )
          .for('update');
        if (!locked || locked.expiresAt <= now) {
          throw new ServerError('not_found', 'Upload not found');
        }
        // A concurrent complete won: answer with its blob.
        if (locked.state === 'complete') return null;
        const committed = await blobs.commit(tx, staged, { createdBy: ctx.userId });
        // The completed upload holds the blob for at least the grace period from now, so a
        // reused (old) blob row completed late is not collected before its draft is saved.
        const holdUntil = new Date(
          Math.max(locked.expiresAt.getTime(), now.getTime() + BLOB_GRACE_MS),
        );
        await tx
          .update(uploads)
          .set({ state: 'complete', blobId: committed.id, expiresAt: holdUntil, updatedAt: now })
          .where(organizationScope(ctx).where(uploads, eq(uploads.id, id)));
        return committed;
      });
    } catch (error) {
      await blobs.discard(staged).catch(() => {});
      throw error;
    }
    if (!blob) {
      await blobs.discard(staged).catch(() => {});
      const current = await findUpload(db, ctx, id);
      if (!current) throw new ServerError('not_found', 'Upload not found');
      return existingResult(ctx, current);
    }
    // The parts are no longer needed; the expiry pass removes them if this fails.
    await store.deletePrefix(upload.storageKey).catch(() => {});
    return completeResponse(blob);
  }

  return { create, putPart, complete };
}

export function registerUploadRoutes(api: ModuleApi, blobs: BlobService): void {
  const { fastify, db } = api;
  // The modules' rows that let a caller read a blob (`ServerModule.blobReadable`).
  blobs.useReferenceReaders(async (executor, owner, blobIds) => {
    const readable = new Set<Id<'blb'>>();
    for (const module of api.modules) {
      if (!module.blobReadable) continue;
      for (const id of await module.blobReadable(executor, owner, blobIds)) readable.add(id);
    }
    return readable;
  });
  const handlers = uploadHandlers(db, blobs);

  // Raw part bytes; only these routes (this module's encapsulated instance) accept them.
  fastify.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: UPLOAD_PART_BYTES },
    (_request, body, done) => done(null, body),
  );

  fastify.post(
    '/v1/uploads',
    { config: { apiScope: 'compose', summary: 'Start an upload (an attachment)' } },
    async (request) => handlers.create(api.context(request), request.body),
  );

  fastify.put<{ Params: { id: string; n: string } }>(
    '/v1/uploads/:id/parts/:n',
    { config: { apiScope: 'compose', summary: 'Upload one part' }, bodyLimit: UPLOAD_PART_BYTES },
    async (request) =>
      handlers.putPart(api.context(request), request.params.id, request.params.n, request.body),
  );

  fastify.post<{ Params: { id: string } }>(
    '/v1/uploads/:id/complete',
    { config: { apiScope: 'compose', summary: 'Finish an upload' } },
    async (request) => handlers.complete(api.context(request), request.params.id),
  );

  api.blob('/v1/blobs/:id', async (ctx, request) => {
    const { id } = request.params as { id: string };
    const { filename } = request.query as { filename?: unknown };
    // An owned blob (an upload) is read only by its uploader, or by someone whose rows reference
    // it (a module answers): being in the workspace is not enough. Anyone else gets the same
    // answer as for no blob. Cached copies of fetched content stay readable in their workspace.
    if (!(await blobs.readable(db, ctx, [id])).has(id as Id<'blb'>)) return null;
    // The bytes are opened when sent, and only the range asked for (none for HEAD).
    const blob = await blobs.find(db, ctx.organizationId, id);
    if (!blob) return null;
    const name = typeof filename === 'string' && filename.length <= 255 ? filename : null;
    return blobs.served(blob, null, name);
  });
}
