// SPDX-License-Identifier: AGPL-3.0-only

// Exporting a user's data from one workspace into an archive, for a backup or a copy elsewhere:
// every module's `dataLifecycle.export` writes the
// user's rows as JSON-lines files in the blob store, one module at a time. After each module the
// files written, the blobs named, the mailboxes and the exclusions are recorded with the module,
// so a stopped export resumes with the next module. The manifest is set once every module is
// done; files are read part by part until the export expires.
import {
  API_VERSION,
  ARCHIVE_FORMAT_VERSION,
  ArchiveManifest,
  type ArchiveBlob,
  type ArchiveEntityFile,
  type ArchiveExclusion,
  type ArchiveLine,
  type Deployment,
  type ExportJobStatus,
} from '@cophrase/contracts';
import { blobs, dataExports, type Database, organizationScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray } from 'drizzle-orm';
import type { ExportContext } from '../lifecycle.ts';
import type { ServerModule } from '../module.ts';
import type { BlobStore } from '../modules/platform/blob-store.ts';
import { EntityFileWriter } from './archive.ts';

/** How long an export's files stay readable. */
export const EXPORT_TTL_MS = 24 * 60 * 60 * 1000;

export interface ExportProgress {
  modulesDone: string[];
  files: ArchiveEntityFile[];
  blobIds: string[];
  mailboxes: ArchiveManifest['mailboxes'];
  excluded: ArchiveExclusion[];
  /** The deployment the export was started in (for the manifest). */
  source?: { deployment: Deployment };
}

type ExportRow = typeof dataExports.$inferSelect;

export function exportPrefix(organizationId: Id<'org'>, exportId: string): string {
  return `exports/${organizationId}/${exportId}`;
}

export function exportEntityKey(organizationId: Id<'org'>, exportId: string, entity: string) {
  return `${exportPrefix(organizationId, exportId)}/entities/${entity}`;
}

export function progressOf(row: Pick<ExportRow, 'progress'>): ExportProgress {
  const raw = (row.progress ?? {}) as Partial<ExportProgress>;
  return {
    ...raw,
    modulesDone: raw.modulesDone ?? [],
    files: raw.files ?? [],
    blobIds: raw.blobIds ?? [],
    mailboxes: raw.mailboxes ?? [],
    excluded: raw.excluded ?? [],
  };
}

export function exportStatus(row: ExportRow): ExportJobStatus {
  return {
    exportId: row.id,
    state: row.state,
    manifest: row.manifest ? ArchiveManifest.parse(row.manifest) : null,
    modulesDone: progressOf(row).modulesDone,
    errorCode: row.errorCode,
    startedAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

export interface RunExportOptions {
  db: Database;
  store: BlobStore;
  modules: readonly ServerModule[];
  deployment: Deployment;
  host: string | null;
  signal: AbortSignal;
  now?: () => number;
}

/** Exports what is left of `exportId`; returns the finished row (or the row as it stands). */
export async function runExport(exportId: string, options: RunExportOptions): Promise<ExportRow> {
  const { db, store, signal } = options;
  const now = options.now ?? Date.now;
  const [row] = await db.select().from(dataExports).where(eq(dataExports.id, exportId));
  if (!row || row.state !== 'running') return row!;
  const organizationId = row.organizationId;
  const userId = row.userId;
  const progress = progressOf(row);
  for (const module of options.modules) {
    const lifecycle = module.dataLifecycle;
    if (!lifecycle?.export || progress.modulesDone.includes(module.id)) continue;
    signal.throwIfAborted();
    const known = new Set(lifecycle.entities.map((entity) => entity.entity));
    const writers = new Map<string, EntityFileWriter>();
    const blobIds = new Set<string>();
    const excluded: ArchiveExclusion[] = [];
    const mailboxes: ArchiveManifest['mailboxes'] = [];
    const ctx: ExportContext = {
      db,
      organizationId,
      userId,
      signal,
      deployment: options.deployment,
      async write(entity: string, line: ArchiveLine) {
        if (!known.has(entity)) throw new Error(`Module ${module.id} wrote unknown ${entity}`);
        let writer = writers.get(entity);
        if (!writer) {
          writer = new EntityFileWriter(store, exportEntityKey(organizationId, exportId, entity));
          writers.set(entity, writer);
        }
        // Mailboxes are listed in the manifest, so a reader can check them before any rows.
        if (entity === 'mailbox') {
          mailboxes.push({
            id: line.id as Id<'mbx'>,
            provider: String(line.data.provider),
            address: String(line.data.address),
          });
        }
        await writer.write(line);
      },
      blob(blobId) {
        blobIds.add(blobId);
        return Promise.resolve();
      },
      exclude(exclusion) {
        excluded.push({ ...exclusion, module: module.id });
      },
    };
    const files: ArchiveEntityFile[] = [];
    try {
      await lifecycle.export(ctx);
      // In the module's declared order, which is its import order.
      for (const { entity, version } of lifecycle.entities) {
        const writer = writers.get(entity);
        if (!writer) continue;
        const written = await writer.close();
        files.push({
          entity,
          module: module.id,
          version,
          path: `entities/${entity}.jsonl`,
          count: written.count,
          sha256: written.sha256,
          size: written.size,
        });
      }
    } catch (error) {
      for (const writer of writers.values()) writer.abort(error);
      throw error;
    }
    progress.modulesDone.push(module.id);
    progress.files.push(...files);
    progress.blobIds.push(...[...blobIds].filter((id) => !progress.blobIds.includes(id)));
    progress.mailboxes.push(...mailboxes);
    progress.excluded.push(...excluded);
    await db
      .update(dataExports)
      .set({ progress, updatedAt: new Date(now()) })
      .where(
        organizationScope(ctx).where(
          dataExports,
          and(eq(dataExports.id, exportId), eq(dataExports.state, 'running')),
        ),
      );
  }
  const blobRows =
    progress.blobIds.length === 0
      ? []
      : await db
          .select()
          .from(blobs)
          .where(
            organizationScope(organizationId).where(
              blobs,
              inArray(blobs.id, progress.blobIds as Id<'blb'>[]),
            ),
          );
  const archiveBlobs: ArchiveBlob[] = blobRows
    .map((blob) => ({
      id: blob.id,
      sha256: blob.sha256,
      size: blob.size,
      contentType: blob.mimeType,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const manifest: ArchiveManifest = ArchiveManifest.parse({
    formatVersion: ARCHIVE_FORMAT_VERSION,
    createdAt: new Date(now()).toISOString(),
    source: { deployment: options.deployment, apiVersion: API_VERSION, host: options.host },
    userId,
    organizationId,
    entities: progress.files,
    blobs: archiveBlobs,
    mailboxes: progress.mailboxes,
    excluded: progress.excluded,
  });
  const [done] = await db
    .update(dataExports)
    .set({ state: 'done', manifest, finishedAt: new Date(now()), updatedAt: new Date(now()) })
    .where(and(eq(dataExports.id, exportId), eq(dataExports.state, 'running')))
    .returning();
  return done ?? row;
}
