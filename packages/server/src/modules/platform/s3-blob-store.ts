// SPDX-License-Identifier: AGPL-3.0-only

// The blob store on an S3-compatible bucket: AWS S3, Cloudflare R2, MinIO and
// Google Cloud Storage's XML API with HMAC keys. Same interface and key rules as the filesystem
// store (blob-store.ts); objects are named by their key, so the bucket is the store.
//
// - put: a single PutObject, or a multipart upload for bodies over one part (lib-storage's
//   `Upload`, which aborts the upload when it fails). S3 writes are atomic and durable.
// - get streams the object; head, delete and list map to HeadObject, DeleteObject and
//   ListObjectsV2. A missing object is null (get, head) or no error (delete): GCS answers a
//   missing object's DELETE with 404 where S3 answers 204.
// - move is a server-side CopyObject then DeleteObject.
// - deletePrefix lists the prefix and deletes in batches of up to 1000 (DeleteObjects), or one
//   object at a time where the store has no multi-object delete (GCS's XML API; a store
//   answering DeleteObjects with 501 switches over too).
// - sweepTemporary aborts multipart uploads left by a crash.
//
// Checksums: the SDK's default CRC32 checksum headers (and aws-chunked uploads) are only sent
// where an operation requires them, since GCS and older S3-compatible stores refuse them.
//
// The SDK loads on first use, so a build that never selects this store doesn't load it.
import type * as S3 from '@aws-sdk/client-s3';
import type { Upload } from '@aws-sdk/lib-storage';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  assertBlobKey,
  isBlobKey,
  type BlobBody,
  type BlobPutOptions,
  type BlobStore,
  type BlobStoreEntry,
  type BlobStoreObject,
} from './blob-store.ts';

export interface S3BlobStoreOptions {
  bucket: string;
  region: string;
  /** Unset for AWS's own endpoint. */
  endpoint?: string;
  /** `<endpoint>/<bucket>/<key>` instead of `<bucket>.<endpoint>/<key>`. */
  forcePathStyle?: boolean;
  credentials: { accessKeyId: string; secretAccessKey: string };
  /** Smallest part of a multipart upload. Default 8 MiB (S3's minimum is 5 MiB). */
  partSize?: number;
  /** Parts uploaded at once. Default 2. */
  queueSize?: number;
  /** DeleteObjects for `deletePrefix`. Default: on, except on GCS's endpoint. */
  batchDelete?: boolean;
  /** Concurrent single deletes when batches are off. Default 8. */
  deleteConcurrency?: number;
  /** Keys per list page (`MaxKeys`). Default: the store's (1000). */
  listPageSize?: number;
}

/** GCS's XML API has no multi-object delete. */
export function isGcsEndpoint(endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  try {
    const host = new URL(endpoint).hostname;
    return host === 'storage.googleapis.com' || host.endsWith('.storage.googleapis.com');
  } catch {
    return false;
  }
}

const DEFAULT_PART_SIZE = 8 * 1024 * 1024;
/** S3 allows 10,000 parts; leave room. */
const MAX_PARTS = 9000;

interface Sdk {
  s3: typeof S3;
  client: S3.S3Client;
  Upload: typeof Upload;
}

function statusOf(error: unknown): number | undefined {
  return (error as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;
}

function isNotFound(error: unknown): boolean {
  const name = (error as { name?: string } | undefined)?.name;
  return statusOf(error) === 404 || name === 'NoSuchKey' || name === 'NotFound';
}

function isNotImplemented(error: unknown): boolean {
  const name = (error as { name?: string } | undefined)?.name;
  return statusOf(error) === 501 || name === 'NotImplemented';
}

/** A missing source for `move`, shaped like the filesystem store's error. */
function missingObject(key: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`Blob store object not found: ${key}`);
  error.code = 'ENOENT';
  return error;
}

export class S3BlobStore implements BlobStore {
  readonly bucket: string;
  readonly #options: S3BlobStoreOptions;
  #sdk: Promise<Sdk> | undefined;
  #batchDelete: boolean;

  constructor(options: S3BlobStoreOptions) {
    if (!options.bucket) throw new Error('The S3 blob store needs a bucket');
    this.bucket = options.bucket;
    this.#options = options;
    this.#batchDelete = options.batchDelete ?? !isGcsEndpoint(options.endpoint);
  }

  #load(): Promise<Sdk> {
    this.#sdk ??= (async () => {
      const [s3, storage] = await Promise.all([
        import('@aws-sdk/client-s3'),
        import('@aws-sdk/lib-storage'),
      ]);
      const client = new s3.S3Client({
        region: this.#options.region,
        ...(this.#options.endpoint ? { endpoint: this.#options.endpoint } : {}),
        forcePathStyle: this.#options.forcePathStyle ?? false,
        credentials: this.#options.credentials,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        maxAttempts: 3,
      });
      return { s3, client, Upload: storage.Upload };
    })();
    // A failed load (it can't, short of a broken install) is retried by the next call.
    this.#sdk.catch(() => (this.#sdk = undefined));
    return this.#sdk;
  }

  /** Lists `prefix/`, page by page (keys outside the store's grammar are skipped). */
  async *#pages(prefix: string): AsyncIterable<BlobStoreEntry[]> {
    assertBlobKey(prefix);
    const { s3, client } = await this.#load();
    let token: string | undefined;
    do {
      const page = await client.send(
        new s3.ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: `${prefix}/`,
          ...(this.#options.listPageSize ? { MaxKeys: this.#options.listPageSize } : {}),
          ...(token ? { ContinuationToken: token } : {}),
        }),
      );
      const entries: BlobStoreEntry[] = [];
      for (const item of page.Contents ?? []) {
        if (!item.Key || !isBlobKey(item.Key)) continue;
        entries.push({
          key: item.Key,
          size: item.Size ?? 0,
          modifiedAt: item.LastModified ?? new Date(0),
        });
      }
      yield entries;
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async put(
    key: string,
    body: BlobBody,
    options?: BlobPutOptions,
  ): Promise<{ size: number; sha256: string }> {
    assertBlobKey(key);
    const { client, Upload } = await this.#load();
    const hash = createHash('sha256');
    let size = 0;
    let source: Uint8Array | Readable;
    if (body instanceof Uint8Array) {
      hash.update(body);
      size = body.byteLength;
      source = body;
    } else {
      const counted = async function* (): AsyncIterable<Buffer> {
        for await (const chunk of body) {
          hash.update(chunk);
          size += chunk.byteLength;
          yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        }
      };
      source = Readable.from(counted());
    }
    const partSize = Math.max(
      this.#options.partSize ?? DEFAULT_PART_SIZE,
      Math.ceil((options?.size ?? 0) / MAX_PARTS),
    );
    // One PutObject when the body fits in a part, else a multipart upload (aborted on failure).
    const upload = new Upload({
      client,
      params: {
        Bucket: this.bucket,
        Key: key,
        Body: source,
        ContentType: options?.contentType ?? 'application/octet-stream',
        ...(options?.cacheControl ? { CacheControl: options.cacheControl } : {}),
      },
      partSize,
      queueSize: this.#options.queueSize ?? 2,
      leavePartsOnError: false,
    });
    await upload.done();
    return { size, sha256: hash.digest('hex') };
  }

  get(key: string): Promise<Readable | null> {
    return this.#read(key);
  }

  getRange(key: string, start: number, end: number): Promise<Readable | null> {
    return this.#read(key, `bytes=${start}-${end}`);
  }

  async #read(key: string, range?: string): Promise<Readable | null> {
    assertBlobKey(key);
    const { s3, client } = await this.#load();
    try {
      const result = await client.send(
        new s3.GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(range ? { Range: range } : {}),
        }),
      );
      const body = result.Body;
      if (!body) return Readable.from([]);
      // Node's SDK answers with an IncomingMessage (a Readable).
      return body instanceof Readable ? body : Readable.from(body as AsyncIterable<Uint8Array>);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async head(key: string): Promise<BlobStoreObject | null> {
    assertBlobKey(key);
    const { s3, client } = await this.#load();
    try {
      const result = await client.send(new s3.HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: result.ContentLength ?? 0, modifiedAt: result.LastModified ?? new Date(0) };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    assertBlobKey(key);
    const { s3, client } = await this.#load();
    try {
      await client.send(new s3.DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async move(from: string, to: string): Promise<void> {
    assertBlobKey(from);
    assertBlobKey(to);
    const { s3, client } = await this.#load();
    try {
      // Keys are `[a-z0-9_/]` only, so the copy source needs no escaping.
      await client.send(
        new s3.CopyObjectCommand({
          Bucket: this.bucket,
          Key: to,
          CopySource: `${this.bucket}/${from}`,
          MetadataDirective: 'COPY',
        }),
      );
    } catch (error) {
      if (isNotFound(error)) throw missingObject(from);
      throw error;
    }
    await this.delete(from);
  }

  async deletePrefix(prefix: string): Promise<void> {
    assertBlobKey(prefix);
    const { s3, client } = await this.#load();
    // Each page is deleted before the next is listed; the continuation token is a position in
    // key order, so deleting behind it skips nothing.
    for await (const page of this.#pages(prefix)) {
      if (page.length === 0) continue;
      if (this.#batchDelete) {
        try {
          const result = await client.send(
            new s3.DeleteObjectsCommand({
              Bucket: this.bucket,
              Delete: { Objects: page.map((entry) => ({ Key: entry.key })), Quiet: true },
            }),
          );
          const failed = (result.Errors ?? []).filter((item) => item.Code !== 'NoSuchKey');
          if (failed.length > 0) {
            throw new Error(
              `Blob store refused to delete ${String(failed.length)} object(s): ${failed[0]!.Code ?? 'unknown'}`,
            );
          }
          continue;
        } catch (error) {
          if (!isNotImplemented(error)) throw error;
          this.#batchDelete = false;
        }
      }
      await this.#deleteEach(page.map((entry) => entry.key));
    }
  }

  async #deleteEach(keys: string[]): Promise<void> {
    const concurrency = this.#options.deleteConcurrency ?? 8;
    let next = 0;
    const worker = async () => {
      while (next < keys.length) {
        const key = keys[next]!;
        next += 1;
        await this.delete(key);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, worker));
  }

  async *list(prefix: string): AsyncIterable<BlobStoreEntry> {
    for await (const page of this.#pages(prefix)) yield* page;
  }

  /** Aborts multipart uploads begun before `olderThan` (a crash mid-`put`). */
  async sweepTemporary(olderThan: Date): Promise<number> {
    const { s3, client } = await this.#load();
    let removed = 0;
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    for (;;) {
      const page = await client.send(
        new s3.ListMultipartUploadsCommand({
          Bucket: this.bucket,
          ...(keyMarker ? { KeyMarker: keyMarker } : {}),
          ...(uploadIdMarker ? { UploadIdMarker: uploadIdMarker } : {}),
        }),
      );
      for (const upload of page.Uploads ?? []) {
        if (!upload.Key || !upload.UploadId || !isBlobKey(upload.Key)) continue;
        if (!upload.Initiated || upload.Initiated >= olderThan) continue;
        try {
          await client.send(
            new s3.AbortMultipartUploadCommand({
              Bucket: this.bucket,
              Key: upload.Key,
              UploadId: upload.UploadId,
            }),
          );
          removed += 1;
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      }
      if (!page.IsTruncated) return removed;
      keyMarker = page.NextKeyMarker;
      uploadIdMarker = page.NextUploadIdMarker;
      if (!keyMarker && !uploadIdMarker) return removed;
    }
  }

  /** Releases the client's connections. */
  async close(): Promise<void> {
    const sdk = this.#sdk;
    this.#sdk = undefined;
    if (sdk) (await sdk.catch(() => undefined))?.client.destroy();
  }
}
