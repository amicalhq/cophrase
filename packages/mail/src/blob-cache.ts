// SPDX-License-Identifier: AGPL-3.0-only

// Content-addressed cache for attachments and inline images, keyed by sha256. On the filesystem: files under `<dir>/<aa>/<hash>`, a size cap, least recently
// used files evicted first. In the server's blob store (`StoreBlobCache`, for a store shared by
// several processes): objects under `<prefix>/<aa>/<hash>`, a soft size cap (oldest written
// evicted first, through list and delete), and the bucket's own expiry rule on `cache/`. The
// provider stays the source of truth; a miss refetches.
import { readAll, sliceStream, type BlobStore } from '@cophrase/server';
import { createHash, randomBytes } from 'node:crypto';
import { open, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { join } from 'node:path';

/** A cached blob found without reading it: its size, and its bytes opened from any offset. */
export interface BlobCacheEntry {
  size: number;
  /** Bytes `start` to `end` (inclusive), or null when the entry went in the meantime. */
  open(start: number, end: number): Promise<Readable | null>;
}

export interface BlobCache {
  get(key: string): Promise<Buffer | null>;
  /** The entry without its bytes, or null; optional (callers then `get` the whole blob). */
  entry?(key: string): Promise<BlobCacheEntry | null>;
  /** Stores `data` and returns its key (sha256 hex). */
  put(data: Uint8Array): Promise<string>;
  delete(key: string): Promise<void>;
}

const KEY = /^[0-9a-f]{64}$/;

export interface FilesystemBlobCacheOptions {
  dir: string;
  /** Size cap in bytes. Default 1 GiB. */
  maxBytes?: number;
}

export class FilesystemBlobCache implements BlobCache {
  private readonly dir: string;
  private readonly maxBytes: number;
  /** key → size, in least-recently-used-first order. */
  private index: Map<string, number> | undefined;
  private loading: Promise<Map<string, number>> | undefined;
  private total = 0;

  constructor(options: FilesystemBlobCacheOptions) {
    this.dir = options.dir;
    this.maxBytes = options.maxBytes ?? 1024 ** 3;
  }

  private path(key: string): string {
    return join(this.dir, key.slice(0, 2), key);
  }

  /** Builds the index once from the files on disk, oldest modification first. */
  private async load(): Promise<Map<string, number>> {
    if (this.index) return this.index;
    this.loading ??= (async () => {
      const found: { key: string; size: number; mtime: number }[] = [];
      await mkdir(this.dir, { recursive: true });
      for (const shard of await readdir(this.dir)) {
        if (!/^[0-9a-f]{2}$/.test(shard)) continue;
        for (const name of await readdir(join(this.dir, shard))) {
          if (!KEY.test(name)) continue;
          const info = await stat(join(this.dir, shard, name)).catch(() => undefined);
          if (info?.isFile()) found.push({ key: name, size: info.size, mtime: info.mtimeMs });
        }
      }
      found.sort((a, b) => a.mtime - b.mtime);
      const index = new Map(found.map((entry) => [entry.key, entry.size]));
      this.total = found.reduce((sum, entry) => sum + entry.size, 0);
      this.index = index;
      return index;
    })();
    return this.loading;
  }

  async get(key: string): Promise<Buffer | null> {
    if (!KEY.test(key)) return null;
    const index = await this.load();
    const size = index.get(key);
    if (size === undefined) return null;
    try {
      const data = await readFile(this.path(key));
      index.delete(key);
      index.set(key, size);
      return data;
    } catch {
      index.delete(key);
      this.total -= size;
      return null;
    }
  }

  async entry(key: string): Promise<BlobCacheEntry | null> {
    if (!KEY.test(key)) return null;
    const index = await this.load();
    const size = index.get(key);
    if (size === undefined) return null;
    index.delete(key);
    index.set(key, size);
    return {
      size,
      open: async (start, end) => {
        try {
          const handle = await open(this.path(key), 'r');
          return handle.createReadStream({ start, end, autoClose: true });
        } catch {
          // Gone from disk: forget it, so the next lookup misses instead of failing again.
          if (index.get(key) === size) {
            index.delete(key);
            this.total -= size;
          }
          return null;
        }
      },
    };
  }

  /** Puts in progress by key, so concurrent puts of one blob write and count it once. */
  private readonly writing = new Map<string, Promise<void>>();

  async put(data: Uint8Array): Promise<string> {
    const key = createHash('sha256').update(data).digest('hex');
    // Larger than the whole cache: keep the key (callers record it), skip the write.
    if (data.byteLength > this.maxBytes) return key;
    const index = await this.load();
    const inFlight = this.writing.get(key);
    if (inFlight) {
      await inFlight;
      return key;
    }
    if (index.has(key)) {
      const size = index.get(key)!;
      index.delete(key);
      index.set(key, size);
      return key;
    }
    const write = (async () => {
      const target = this.path(key);
      await mkdir(join(this.dir, key.slice(0, 2)), { recursive: true });
      const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(temporary, data);
      await rename(temporary, target);
      index.set(key, data.byteLength);
      this.total += data.byteLength;
      await this.evict(key);
    })();
    this.writing.set(key, write);
    try {
      await write;
    } finally {
      this.writing.delete(key);
    }
    return key;
  }

  async delete(key: string): Promise<void> {
    if (!KEY.test(key)) return;
    const index = await this.load();
    const size = index.get(key);
    if (size !== undefined) {
      index.delete(key);
      this.total -= size;
    }
    await rm(this.path(key), { force: true });
  }

  /** Bytes currently cached (for tests and diagnostics). */
  async size(): Promise<number> {
    await this.load();
    return this.total;
  }

  private async evict(keep: string): Promise<void> {
    const index = this.index!;
    for (const [key, size] of index) {
      if (this.total <= this.maxBytes) break;
      if (key === keep) continue;
      index.delete(key);
      this.total -= size;
      await rm(this.path(key), { force: true });
    }
  }
}

export interface StoreBlobCacheOptions {
  store: BlobStore;
  /** Key prefix in the store (segments of `[a-z0-9_]`), e.g. `cache/attachments`. */
  prefix: string;
  /** Soft size cap in bytes. Default 1 GiB, as the filesystem cache. */
  maxBytes?: number;
  /** Eviction brings the cache down to this share of the cap, so it runs in batches. Default 0.9. */
  lowWater?: number;
  /** The byte count is taken from a fresh listing when older than this. Default 15 minutes. */
  recountMs?: number;
  /** A failed eviction pass or delete (the cache stays usable; the next pass retries). */
  onError?: (error: unknown) => void;
  now?: () => number;
}

/**
 * The cache in the server's blob store, for servers whose processes share it (an S3-compatible
 * bucket). A soft cap: each process counts its own writes on top of the last listing of the
 * prefix (taken again every `recountMs`, so other processes' writes are counted too); once over
 * `maxBytes` a background pass lists the prefix and deletes the oldest written objects until it
 * is under `lowWater` of the cap. Reads don't refresh an object's age (a store can't do that
 * cheaply), so eviction is oldest-written first. The bucket's expiry rule on `cache/` bounds it
 * further.
 */
export class StoreBlobCache implements BlobCache {
  private readonly store: BlobStore;
  private readonly prefix: string;
  private readonly maxBytes: number;
  private readonly lowWater: number;
  private readonly recountMs: number;
  private readonly onError: (error: unknown) => void;
  private readonly now: () => number;
  /** Bytes under the prefix as last listed plus this process's writes since; unknown at first. */
  private total: number | undefined;
  private countedAt = 0;
  private pass: Promise<void> | undefined;

  constructor(options: StoreBlobCacheOptions) {
    this.store = options.store;
    this.prefix = options.prefix;
    this.maxBytes = options.maxBytes ?? 1024 ** 3;
    this.lowWater = options.lowWater ?? 0.9;
    this.recountMs = options.recountMs ?? 15 * 60_000;
    this.onError = options.onError ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  private storeKey(key: string): string {
    return `${this.prefix}/${key.slice(0, 2)}/${key}`;
  }

  async get(key: string): Promise<Buffer | null> {
    if (!KEY.test(key)) return null;
    const stream = await this.store.get(this.storeKey(key));
    return stream ? readAll(stream) : null;
  }

  async entry(key: string): Promise<BlobCacheEntry | null> {
    if (!KEY.test(key)) return null;
    const storeKey = this.storeKey(key);
    const head = await this.store.head(storeKey);
    if (!head) return null;
    const store = this.store;
    return {
      size: head.size,
      open: async (start, end) => {
        if (store.getRange) return store.getRange(storeKey, start, end);
        const whole = await store.get(storeKey);
        return whole ? sliceStream(whole, start, end) : null;
      },
    };
  }

  async put(data: Uint8Array): Promise<string> {
    const key = createHash('sha256').update(data).digest('hex');
    // Larger than the whole cache: keep the key (callers record it), skip the write.
    if (data.byteLength > this.maxBytes) return key;
    // Content-addressed: an object already there holds these bytes.
    if (!(await this.store.head(this.storeKey(key)))) {
      await this.store.put(this.storeKey(key), data, { size: data.byteLength });
      if (this.total !== undefined) this.total += data.byteLength;
      this.maybeEvict();
    }
    return key;
  }

  async delete(key: string): Promise<void> {
    if (!KEY.test(key)) return;
    await this.store.delete(this.storeKey(key));
  }

  /** Resolves once a running eviction pass has finished (tests and shutdown). */
  async idle(): Promise<void> {
    await this.pass;
  }

  /** Starts a pass when the count is unknown, stale or over the cap; one at a time. */
  private maybeEvict(): void {
    if (this.pass) return;
    const stale = this.total === undefined || this.now() - this.countedAt > this.recountMs;
    if (!stale && this.total! <= this.maxBytes) return;
    this.pass = this.evict()
      .catch((error: unknown) => this.onError(error))
      .finally(() => (this.pass = undefined));
  }

  /** Lists the prefix, then deletes the oldest written objects until under the low-water mark. */
  private async evict(): Promise<void> {
    const entries: { key: string; size: number; at: number }[] = [];
    let total = 0;
    for await (const entry of this.store.list(this.prefix)) {
      entries.push({ key: entry.key, size: entry.size, at: entry.modifiedAt.getTime() });
      total += entry.size;
    }
    this.countedAt = this.now();
    if (total > this.maxBytes) {
      const target = this.maxBytes * this.lowWater;
      entries.sort((a, b) => a.at - b.at);
      const victims: { key: string; size: number }[] = [];
      for (const entry of entries) {
        if (total <= target) break;
        victims.push(entry);
        total -= entry.size;
      }
      // A few deletes at once; a failed one is counted back and retried by a later pass.
      for (let i = 0; i < victims.length; i += 8) {
        await Promise.all(
          victims.slice(i, i + 8).map(async (victim) => {
            try {
              await this.store.delete(victim.key);
            } catch (error) {
              total += victim.size;
              this.onError(error);
            }
          }),
        );
      }
    }
    this.total = total;
  }
}
