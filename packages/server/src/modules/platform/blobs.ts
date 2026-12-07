// SPDX-License-Identifier: AGPL-3.0-only

// Owned blobs: bytes the server holds
// until no longer needed (uploads, forwarded originals, signature and template images) and
// short-lived caches (avatars). One `blobs` row per organization and sha256; the bytes live in
// the blob store under a key built from the organization, the hash and the row id.
//
// Writing is two steps, so no transaction is held while bytes stream in:
//   1. `stage` streams the bytes to a staging key, hashing and sniffing as they pass.
//   2. `commit` (inside the caller's transaction) inserts or reuses the row and moves the
//      staged file into place. Store the reference (a draft attachment, a signature image) in
//      that same transaction: blob collection can then never see the blob unreferenced.
// To reference an existing blob (an upload's), call `requireForReference` in the transaction
// that stores the reference: it share-locks the blob (collection skips locked rows and a writer
// after collection's lock finds the blob gone), throws `not_found` for missing ids and releases
// the user's completed upload rows of it.
import {
  blobs,
  uploads,
  type BlobKind,
  type Executor,
  organizationScope,
  type ScopeOrganizationId,
  trustedScope,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq, inArray, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { ServerError } from '../../errors.ts';
import { sliceStream } from '../../blob-response.ts';
import type { BlobResult } from '../../module.ts';
import { assertBlobKey, type BlobBody, type BlobStore } from './blob-store.ts';
import { SNIFF_BYTES, isInlineImageType, recordedMimeType, sniffImage } from './sniff.ts';

export type BlobRecord = typeof blobs.$inferSelect;

export interface StagedBlob {
  /** Staging key in the blob store; consumed by `commit`, removed by `discard`. */
  readonly key: string;
  readonly organizationId: Id<'org'>;
  readonly sha256: string;
  readonly size: number;
  /** The recorded type: the sniffed image type, else the declared type (`recordedMimeType`). */
  readonly mimeType: string;
  /** PNG, JPEG, GIF or WebP by content. */
  readonly inlineImage: boolean;
}

export interface StageOptions {
  /** The type the client or provider declared; used when the bytes do not sniff as an image. */
  declaredType?: string;
  /** Refuse (BlobTooLargeError) once more bytes than this arrive. */
  maxBytes?: number;
  /** The size the bytes are expected to have (a hint for the store's `put`). */
  expectedSize?: number;
  /**
   * Record this type instead of the sniffed or declared one. Only for content the server
   * fetched and checked itself (an avatar validated as SVG); never for user uploads. It does
   * not make the blob an inline image: `GET /v1/blobs/:id` still serves it as a download.
   */
  recordedType?: string;
}

export type CommitKind = { kind: 'owned' } | { kind: 'cache'; expiresAt: Date };

export interface CommitOptions {
  createdBy?: Id<'usr'> | null;
  /** Default owned. A cache blob becomes owned when the same bytes are committed as owned. */
  as?: CommitKind;
}

export class BlobTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Blob is larger than ${maxBytes} bytes`);
    this.maxBytes = maxBytes;
    this.name = 'BlobTooLargeError';
  }
}

/** Store key of a blob's bytes: per organization, sharded by hash, unique per row. */
export function blobStorageKey(organizationId: Id<'org'>, sha256: string, blobId: Id<'blb'>) {
  const key = `blobs/${organizationId}/${sha256.slice(0, 2)}/${sha256}_${blobId}`;
  assertBlobKey(key);
  return key;
}

/** Prefix of an organization's blob files. */
export function organizationBlobPrefix(organizationId: Id<'org'>): string {
  return `blobs/${organizationId}`;
}

const BLOB_ID = /^blb_[0-9a-z]{26}$/;

export function isBlobId(value: unknown): value is Id<'blb'> {
  return typeof value === 'string' && BLOB_ID.test(value);
}

/** Response headers' CSP for every served blob: nothing in it may run or load. */
export const SERVED_BLOB_CSP = "default-src 'none'; sandbox";

export interface BlobServiceOptions {
  store: BlobStore;
  /** Clock (ms). Default `Date.now`. */
  now?: () => number;
}

export class BlobService {
  readonly store: BlobStore;
  readonly now: () => number;
  #referenceReaders:
    | ((
        db: Executor,
        owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
        blobIds: readonly Id<'blb'>[],
      ) => Promise<ReadonlySet<Id<'blb'>>>)
    | undefined;

  constructor(options: BlobServiceOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  /** Streams `body` to a staging key, hashing and sniffing it. No database access. */
  async stage(
    organizationId: Id<'org'>,
    body: BlobBody,
    options: StageOptions = {},
  ): Promise<StagedBlob> {
    const key = `staging/${organizationId}/${randomBytes(16).toString('hex')}`;
    assertBlobKey(key);
    const head = new Uint8Array(SNIFF_BYTES);
    let headLength = 0;
    let size = 0;
    const max = options.maxBytes;
    async function* observed(): AsyncIterable<Uint8Array> {
      const chunks = body instanceof Uint8Array ? [body] : body;
      for await (const chunk of chunks) {
        size += chunk.byteLength;
        if (max !== undefined && size > max) throw new BlobTooLargeError(max);
        if (headLength < SNIFF_BYTES) {
          const take = chunk.subarray(0, SNIFF_BYTES - headLength);
          head.set(take, headLength);
          headLength += take.byteLength;
        }
        yield chunk;
      }
    }
    let written: { size: number; sha256: string };
    try {
      written = await this.store.put(
        key,
        observed(),
        body instanceof Uint8Array
          ? { size: body.byteLength }
          : options.expectedSize !== undefined
            ? { size: options.expectedSize }
            : {},
      );
    } catch (error) {
      await this.store.delete(key).catch(() => {});
      throw error;
    }
    const sniffed = sniffImage(head.subarray(0, headLength));
    const recorded = options.recordedType;
    if (recorded !== undefined && isInlineImageType(recorded) && recorded !== sniffed) {
      await this.store.delete(key).catch(() => {});
      throw new Error('A recorded inline image type must match the sniffed content');
    }
    return {
      key,
      organizationId,
      sha256: written.sha256,
      size: written.size,
      mimeType:
        options.recordedType ??
        recordedMimeType(sniffed, options.declaredType ?? 'application/octet-stream'),
      inlineImage: sniffed !== null,
    };
  }

  /** Removes a staged blob that will not be committed. */
  async discard(staged: StagedBlob): Promise<void> {
    await this.store.delete(staged.key);
  }

  /**
   * Inserts the blob's row (or reuses the organization's row for the same bytes) and moves
   * the staged bytes into place. Run inside the transaction that stores the reference. A
   * reused cache blob committed as owned becomes owned (no expiry). The returned row is
   * locked until the transaction ends.
   *
   * `mime_type` is set only when the row is inserted: the sniffed image type, else the type
   * declared by the first writer of these bytes. A reused row keeps its type, whatever a later
   * writer declared (identical bytes sniff identically, so only non-image types can differ).
   *
   * The move into place (a rename on a filesystem, a server-side copy on S3) runs while the
   * row lock is held, so on S3 it should stay well within the database's lock timeouts
   * (25 MB per blob).
   */
  async commit(tx: Executor, staged: StagedBlob, options: CommitOptions = {}): Promise<BlobRecord> {
    const as = options.as ?? { kind: 'owned' };
    const id = newId('blb');
    const storageKey = blobStorageKey(staged.organizationId, staged.sha256, id);
    const kind: BlobKind = as.kind;
    const [row] = await tx
      .insert(blobs)
      .values(
        organizationScope(trustedScope(staged.organizationId)).values({
          id,
          sha256: staged.sha256,
          size: staged.size,
          mimeType: staged.mimeType,
          kind,
          storageKey,
          createdBy: options.createdBy ?? null,
          expiresAt: as.kind === 'cache' ? as.expiresAt : null,
        }),
      )
      .onConflictDoUpdate({
        target: [blobs.organizationId, blobs.sha256],
        set: {
          kind: sql`case when ${blobs.kind} = 'owned' or excluded.kind = 'owned' then 'owned' else 'cache' end`,
          expiresAt: sql`case when ${blobs.kind} = 'owned' or excluded.kind = 'owned' then null else greatest(${blobs.expiresAt}, excluded.expires_at) end`,
        },
      })
      .returning();
    if (!row) throw new Error('Blob insert returned no row');
    if (row.id === id) {
      await this.store.move(staged.key, storageKey);
    } else if (await this.store.head(row.storageKey)) {
      await this.store.delete(staged.key);
    } else {
      // The row survived without its file (restored from a backup taken before the file was
      // written, or the file was lost): the staged bytes are the same, so put them back.
      await this.store.move(staged.key, row.storageKey);
    }
    return row;
  }

  /** `stage` then `commit` in a transaction of its own. Prefer committing with the reference. */
  async put(
    db: Executor,
    organizationId: ScopeOrganizationId,
    body: BlobBody,
    options: StageOptions & CommitOptions = {},
  ): Promise<BlobRecord> {
    const staged = await this.stage(organizationId, body, options);
    try {
      return await db.transaction((tx) => this.commit(tx, staged, options));
    } catch (error) {
      await this.discard(staged).catch(() => {});
      throw error;
    }
  }

  /** The organization's blob row, or null. */
  async find(
    db: Executor,
    organizationId: ScopeOrganizationId,
    blobId: string,
  ): Promise<BlobRecord | null> {
    if (!isBlobId(blobId)) return null;
    const [row] = await db
      .select()
      .from(blobs)
      .where(organizationScope(organizationId).where(blobs, eq(blobs.id, blobId)));
    return row ?? null;
  }

  /** The organization's blob row with its bytes, or null when either is missing. */
  async open(
    db: Executor,
    organizationId: ScopeOrganizationId,
    blobId: string,
  ): Promise<{ blob: BlobRecord; body: Readable } | null> {
    const blob = await this.find(db, organizationId, blobId);
    if (!blob) return null;
    const body = await this.store.get(blob.storageKey);
    return body ? { blob, body } : null;
  }

  /**
   * Of `blobIds`, the organization's blobs that exist, share-locked until the transaction ends.
   * Call in the transaction that stores references to them: blob collection then either waits
   * and sees the reference, or has already removed the blob and the id is missing here.
   */
  async lockForReference(
    tx: Executor,
    organizationId: Id<'org'>,
    blobIds: readonly Id<'blb'>[],
  ): Promise<Set<Id<'blb'>>> {
    const ids = [...new Set(blobIds)].filter(isBlobId);
    if (ids.length === 0) return new Set();
    const rows = await tx
      .select({ id: blobs.id })
      .from(blobs)
      .where(organizationScope(trustedScope(organizationId)).where(blobs, inArray(blobs.id, ids)))
      .for('share');
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Answers which blobs a caller may read through module rows (the modules' `blobReadable`,
   * bound by the platform module at startup).
   */
  useReferenceReaders(
    readers: (
      db: Executor,
      owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
      blobIds: readonly Id<'blb'>[],
    ) => Promise<ReadonlySet<Id<'blb'>>>,
  ): void {
    this.#referenceReaders = readers;
  }

  /**
   * Of `blobIds`, the blobs of the caller's workspace the caller may read: a cached copy of
   * fetched content, an owned blob they uploaded, or one their own rows already reference (a
   * module's `blobReadable`: their drafts, signatures, templates). The one rule for serving a
   * blob (`GET /v1/blobs/:id`) and for referencing one (`requireReadable`).
   */
  async readable(
    db: Executor,
    owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    blobIds: readonly string[],
  ): Promise<Set<Id<'blb'>>> {
    const ids = [...new Set(blobIds)].filter(isBlobId);
    if (ids.length === 0) return new Set();
    const rows = await db
      .select({ id: blobs.id, kind: blobs.kind, createdBy: blobs.createdBy })
      .from(blobs)
      .where(organizationScope(owner.organizationId).where(blobs, inArray(blobs.id, ids)));
    const out = new Set<Id<'blb'>>();
    let others: Id<'blb'>[] = [];
    for (const row of rows) {
      if (row.kind !== 'owned' || row.createdBy === owner.userId) out.add(row.id);
      else others.push(row.id);
    }
    // Identical bytes are one blob per workspace: whoever uploaded them too holds it through
    // their completed upload (until a reference of theirs takes the upload's place).
    if (others.length > 0) {
      const uploaded = await db
        .select({ blobId: uploads.blobId })
        .from(uploads)
        .where(
          organizationScope(owner.organizationId).where(
            uploads,
            eq(uploads.userId, owner.userId),
            eq(uploads.state, 'complete'),
            inArray(uploads.blobId, others),
          ),
        );
      for (const { blobId } of uploaded) if (blobId) out.add(blobId);
      others = others.filter((id) => !out.has(id));
    }
    if (others.length > 0 && this.#referenceReaders) {
      for (const id of await this.#referenceReaders(db, owner, others)) out.add(id);
    }
    return out;
  }

  /**
   * Throws `not_found` (`details.missing`, as for an unknown id) unless the caller may read
   * every blob (`readable`). Knowing another member's blob id never lets someone reference it, so a
   * reference can't become a way to read it.
   */
  async requireReadable(
    db: Executor,
    owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    blobIds: readonly Id<'blb'>[],
  ): Promise<void> {
    const wanted = [...new Set(blobIds)];
    if (wanted.length === 0) return;
    const readable = await this.readable(db, owner, wanted);
    const missing = wanted.filter((id) => !readable.has(id));
    if (missing.length > 0) {
      throw new ServerError('not_found', 'Attachment not found', { missing: missing.slice(0, 50) });
    }
  }

  /**
   * What every writer of a blob reference (a draft attachment, a signature or template image)
   * calls in the transaction that stores it: share-locks the blobs (`lockForReference`), throws
   * `not_found` (`details.missing`) unless all exist in the organization and the caller may
   * read them (`requireReadable`), and deletes the
   * user's completed uploads of them, so they stop counting against the user's upload limit
   * (the stored reference now keeps the blob). `draft_attachments.blob_id` has no foreign key;
   * this is the guard.
   */
  async requireForReference(
    tx: Executor,
    owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    blobIds: readonly Id<'blb'>[],
  ): Promise<void> {
    const wanted = [...new Set(blobIds)];
    if (wanted.length === 0) return;
    const found = await this.lockForReference(tx, owner.organizationId, wanted);
    const missing = wanted.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new ServerError('not_found', 'Attachment not found', { missing: missing.slice(0, 50) });
    }
    await this.requireReadable(tx, owner, wanted);
    await tx
      .delete(uploads)
      .where(
        organizationScope(owner.organizationId).where(
          uploads,
          eq(uploads.userId, owner.userId),
          eq(uploads.state, 'complete'),
          inArray(uploads.blobId, wanted),
        ),
      );
  }

  /**
   * A served blob: PNG, JPEG, GIF and WebP inline with their type; everything else as an
   * `application/octet-stream` download. Always `nosniff` (added by the blob route) and a CSP
   * that lets nothing run.
   */
  /**
   * A blob as a blob route serves it. Without `body` the bytes are opened only when sent, and
   * only the range asked for (`BlobStore.getRange`, else read from the start and sliced).
   */
  served(blob: BlobRecord, body: Readable | null, filename?: string | null): BlobResult {
    const image = isInlineImageType(blob.mimeType);
    const store = this.store;
    return {
      contentType: image ? blob.mimeType : 'application/octet-stream',
      ...(body ? { body } : {}),
      openRange: async (start, end) => {
        if (store.getRange) return store.getRange(blob.storageKey, start, end);
        const whole = await store.get(blob.storageKey);
        return whole ? sliceStream(whole, start, end) : null;
      },
      length: blob.size,
      etag: `"${blob.sha256}"`,
      cacheControl: 'private, max-age=31536000, immutable',
      contentSecurityPolicy: SERVED_BLOB_CSP,
      disposition: { type: image ? 'inline' : 'attachment', filename: filename ?? null },
    };
  }
}

export function createBlobService(options: BlobServiceOptions): BlobService {
  return new BlobService(options);
}
