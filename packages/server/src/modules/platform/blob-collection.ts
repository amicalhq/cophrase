// SPDX-License-Identifier: AGPL-3.0-only

// Blob collection:
//
// - Expired uploads (24 h) lose their row and their parts.
// - Owned blobs older than the grace period (24 h) and expired cache blobs are removed when
//   nothing references them: every module's `blobReferences` answer (mail: drafts in any state,
//   signatures, templates), plus `uploads.blob_id` of completed uploads until they expire.
//   Candidates are row-locked (`FOR UPDATE SKIP LOCKED`) before references are read, in one
//   transaction with the delete. A blob a writer holds locked to reference it
//   (`BlobService.lockForReference`, `BlobService.commit`) is skipped this run and its
//   reference is seen on the next; a writer that comes after the lock waits and then finds the
//   blob gone. Files are removed after the rows commit; a new row for the same bytes gets a new
//   storage key, so a late file removal never hits it.
// - A daily sweep removes files no row knows about once they are older than the grace period:
//   leftovers of interrupted writes, parts of uploads that are gone, and blob files whose row
//   was rolled back or not restored after a database rebuild.
import { blobs, uploads, type Database, organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, asc, eq, gt, inArray, lte, or } from 'drizzle-orm';
import type { JobDefinition, JobLogger } from '../../jobs.ts';
import { referencedBlobs, type ServerModule } from '../../module.ts';
import type { BlobService } from './blobs.ts';

export const COLLECT_BLOBS_JOB = 'platform.collect_blobs';
export const SWEEP_BLOB_FILES_JOB = 'platform.sweep_blob_files';
/** Unreferenced owned blobs and unknown files are kept at least this long. */
export const BLOB_GRACE_MS = 24 * 3_600_000;

const BATCH = 200;

export interface CollectOptions {
  /** Default `blobs.now()`. */
  now?: number;
  graceMs?: number;
  batchSize?: number;
  signal?: AbortSignal;
  /** Failed file removals are logged here (the sweep retries them). */
  log?: Pick<JobLogger, 'debug'>;
}

export interface CollectResult {
  expiredUploads: number;
  removedBlobs: number;
  keptBlobs: number;
}

/** A file that could not be removed now (e.g. EPERM on Windows while it is being read). */
function logRemovalFailure(options: CollectOptions, key: string, error: unknown): void {
  options.log?.debug?.(
    { key, code: (error as NodeJS.ErrnoException | undefined)?.code },
    'blob file removal failed',
  );
}

/**
 * The module list blob collection asks for references. An empty or partial list (a runner
 * started without the server's modules) would see no references and remove every old blob,
 * so collection refuses unless the platform module (which schedules it) is in the list.
 */
function assertModules(modules: readonly ServerModule[]): void {
  if (!modules.some((module) => module.id === 'platform')) {
    throw new Error('Blob collection needs the server modules (none or a partial list given)');
  }
}

/** Deletes expired uploads (pending or complete) and their parts. */
export async function expireUploads(
  db: Database,
  service: BlobService,
  options: CollectOptions = {},
): Promise<number> {
  const now = new Date(options.now ?? service.now());
  const batch = options.batchSize ?? BATCH;
  let removed = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const expired = await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: uploads.id, storageKey: uploads.storageKey })
        .from(uploads)
        .where(lte(uploads.expiresAt, now))
        .orderBy(asc(uploads.id))
        .limit(batch)
        .for('update', { skipLocked: true });
      if (rows.length > 0) {
        await tx.delete(uploads).where(
          inArray(
            uploads.id,
            rows.map((row) => row.id),
          ),
        );
      }
      return rows;
    });
    for (const row of expired) {
      await service.store
        .deletePrefix(row.storageKey)
        .catch((error: unknown) => logRemovalFailure(options, row.storageKey, error));
    }
    removed += expired.length;
    if (expired.length < batch) return removed;
  }
}

/** Removes collectable blobs nothing references. See the file comment for the rules. */
export async function collectBlobs(
  db: Database,
  service: BlobService,
  modules: readonly ServerModule[],
  options: CollectOptions = {},
): Promise<CollectResult> {
  assertModules(modules);
  const nowMs = options.now ?? service.now();
  const now = new Date(nowMs);
  const cutoff = new Date(nowMs - (options.graceMs ?? BLOB_GRACE_MS));
  const batch = options.batchSize ?? BATCH;
  const expiredUploads = await expireUploads(db, service, { ...options, now: nowMs });
  const collectable = or(
    and(eq(blobs.kind, 'owned'), lte(blobs.createdAt, cutoff)),
    and(eq(blobs.kind, 'cache'), lte(blobs.expiresAt, now)),
  );
  const organizations = await db
    .selectDistinct({ organizationId: blobs.organizationId })
    .from(blobs)
    .where(collectable);
  let removedBlobs = 0;
  let keptBlobs = 0;
  for (const { organizationId } of organizations) {
    let cursor: Id<'blb'> | undefined;
    for (;;) {
      options.signal?.throwIfAborted();
      const pass = await db.transaction(async (tx) => {
        const candidates = await tx
          .select({ id: blobs.id, storageKey: blobs.storageKey })
          .from(blobs)
          .where(
            organizationScope(organizationId).where(
              blobs,
              collectable,
              cursor ? gt(blobs.id, cursor) : undefined,
            ),
          )
          .orderBy(asc(blobs.id))
          .limit(batch)
          .for('update', { skipLocked: true });
        if (candidates.length === 0) return { removed: [], count: 0, last: undefined };
        const ids = candidates.map((row) => row.id);
        const referenced = await referencedBlobs(modules, tx, organizationId, ids);
        const held = await tx
          .select({ blobId: uploads.blobId })
          .from(uploads)
          .where(
            organizationScope(organizationId).where(
              uploads,
              eq(uploads.state, 'complete'),
              inArray(uploads.blobId, ids),
              gt(uploads.expiresAt, now),
            ),
          );
        for (const row of held) if (row.blobId) referenced.add(row.blobId);
        const removed = candidates.filter((row) => !referenced.has(row.id));
        if (removed.length > 0) {
          await tx.delete(blobs).where(
            organizationScope(organizationId).where(
              blobs,
              inArray(
                blobs.id,
                removed.map((row) => row.id),
              ),
            ),
          );
        }
        return { removed, count: candidates.length, last: ids.at(-1) };
      });
      // A file that cannot be removed now is left to the sweep (its row is gone).
      for (const row of pass.removed) {
        await service.store
          .delete(row.storageKey)
          .catch((error: unknown) => logRemovalFailure(options, row.storageKey, error));
      }
      removedBlobs += pass.removed.length;
      keptBlobs += pass.count - pass.removed.length;
      if (pass.count < batch || !pass.last) break;
      cursor = pass.last;
    }
  }
  return { expiredUploads, removedBlobs, keptBlobs };
}

export interface SweepResult {
  removedFiles: number;
}

const BLOB_FILE_KEY = /^blobs\/(org_[0-9a-z]{26})\/[0-9a-f]{2}\/[0-9a-f]{64}_blb_[0-9a-z]{26}$/;
const UPLOAD_PART_KEY = /^uploads\/org_[0-9a-z]{26}\/(upl_[0-9a-z]{26})(\/.*)?$/;

/** Removes store files no row knows about, older than the grace period. */
export async function sweepBlobFiles(
  db: Database,
  service: BlobService,
  options: CollectOptions = {},
): Promise<SweepResult> {
  const store = service.store;
  const nowMs = options.now ?? service.now();
  const cutoff = new Date(nowMs - (options.graceMs ?? BLOB_GRACE_MS));
  const batch = options.batchSize ?? BATCH;
  let removedFiles = (await store.sweepTemporary?.(cutoff)) ?? 0;

  // Only successful removals count; a failure (EPERM on Windows while the file is being read)
  // is logged and retried by the next sweep.
  const remove = async (key: string) => {
    try {
      await store.delete(key);
      removedFiles += 1;
    } catch (error) {
      logRemovalFailure(options, key, error);
    }
  };

  // Staging files are committed or discarded within one request.
  for await (const entry of store.list('staging')) {
    options.signal?.throwIfAborted();
    if (entry.modifiedAt < cutoff) await remove(entry.key);
  }

  // Parts are kept only for pending uploads.
  let parts: Array<{ key: string; uploadId: Id<'upl'> | null }> = [];
  const flushParts = async () => {
    const ids = [...new Set(parts.flatMap((part) => (part.uploadId ? [part.uploadId] : [])))];
    const pending = new Set<string>();
    if (ids.length > 0) {
      const rows = await db
        .select({ id: uploads.id })
        .from(uploads)
        .where(and(inArray(uploads.id, ids), eq(uploads.state, 'pending')));
      for (const row of rows) pending.add(row.id);
    }
    for (const part of parts) {
      if (!part.uploadId || !pending.has(part.uploadId)) await remove(part.key);
    }
    parts = [];
  };
  for await (const entry of store.list('uploads')) {
    options.signal?.throwIfAborted();
    if (entry.modifiedAt >= cutoff) continue;
    const match = UPLOAD_PART_KEY.exec(entry.key);
    parts.push({ key: entry.key, uploadId: match ? (match[1] as Id<'upl'>) : null });
    if (parts.length >= batch) await flushParts();
  }
  await flushParts();

  // Blob files are kept only while their row exists.
  let files: string[] = [];
  const flushFiles = async () => {
    const wellFormed = files.filter((key) => BLOB_FILE_KEY.test(key));
    const known = new Set<string>();
    if (wellFormed.length > 0) {
      const rows = await db
        .select({ storageKey: blobs.storageKey })
        .from(blobs)
        .where(inArray(blobs.storageKey, wellFormed));
      for (const row of rows) known.add(row.storageKey);
    }
    for (const key of files) if (!known.has(key)) await remove(key);
    files = [];
  };
  for await (const entry of store.list('blobs')) {
    options.signal?.throwIfAborted();
    if (entry.modifiedAt >= cutoff) continue;
    files.push(entry.key);
    if (files.length >= batch) await flushFiles();
  }
  await flushFiles();
  return { removedFiles };
}

export function collectBlobsJob(service: BlobService): JobDefinition {
  return {
    schedule: { everyMs: 3_600_000 },
    async handle(ctx) {
      const result = await collectBlobs(ctx.db, service, ctx.modules, {
        signal: ctx.signal,
        log: ctx.log,
      });
      if (result.removedBlobs > 0 || result.expiredUploads > 0) {
        ctx.log.info({ ...result }, 'blob collection');
      }
    },
  };
}

export function sweepBlobFilesJob(service: BlobService): JobDefinition {
  return {
    schedule: { everyMs: 24 * 3_600_000 },
    async handle(ctx) {
      const result = await sweepBlobFiles(ctx.db, service, { signal: ctx.signal, log: ctx.log });
      if (result.removedFiles > 0) ctx.log.info({ ...result }, 'blob file sweep');
    },
  };
}
