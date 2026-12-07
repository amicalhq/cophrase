// SPDX-License-Identifier: AGPL-3.0-only

// The blob store: where owned blob bytes and upload parts live.
// One interface over keys; the filesystem implementation serves the desktop app and simple
// self-hosting, and an S3-compatible one can implement the same calls (PutObject, GetObject,
// HeadObject, DeleteObject, CopyObject + DeleteObject, ListObjectsV2).
//
// Keys are built by the server from ids and hashes only, never from user input, and every
// call validates them: lowercase segments of `[a-z0-9_]` separated by `/`. No dots, so no
// `..`; no leading slash, empty segment or backslash.
import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';

export interface BlobStoreObject {
  size: number;
  modifiedAt: Date;
}

export interface BlobStoreEntry extends BlobStoreObject {
  key: string;
}

export type BlobBody = Uint8Array | AsyncIterable<Uint8Array>;

export interface BlobPutOptions {
  size?: number;
  contentType?: string;
  cacheControl?: string;
}

export interface BlobStore {
  /**
   * Writes an object atomically and durably: readers see the previous object (or none) or the
   * whole new one, never a partial write, and a written object survives a crash. Replaces an
   * existing object. Resolves with its size and sha256. `size`, when known, is a hint (an S3
   * implementation picks a single PUT or a multipart upload by it); the bytes still decide.
   * `contentType` and `cacheControl` are stored as object metadata where the store has it (S3:
   * for a bucket served straight to browsers, as public avatar images are); the filesystem
   * store ignores them.
   */
  put(
    key: string,
    body: BlobBody,
    options?: BlobPutOptions,
  ): Promise<{ size: number; sha256: string }>;
  /** The object's bytes as a stream, or null when it does not exist. */
  get(key: string): Promise<Readable | null>;
  /**
   * Bytes `start` to `end` (inclusive) of the object, read from `start` without what precedes
   * it, or null when it does not exist. Optional: callers without it read from the start.
   */
  getRange?(key: string, start: number, end: number): Promise<Readable | null>;
  head(key: string): Promise<BlobStoreObject | null>;
  /** Removes an object; no error when it does not exist. */
  delete(key: string): Promise<void>;
  /**
   * Removes every object under `prefix`. Implementations append `/` to the prefix: `a/b`
   * removes `a/b/...`, never `a/bc` (on S3, a listing of `a/b/` and batched deletes).
   */
  deletePrefix(prefix: string): Promise<void>;
  /**
   * Moves an object, replacing `to`; durable like `put`. Throws when `from` does not exist.
   * On S3 a server-side copy then a delete. `BlobService.commit` calls it while holding the
   * blob row's lock, so it must not take long (blobs are at most 25 MB).
   */
  move(from: string, to: string): Promise<void>;
  /**
   * Objects under `prefix`, in no particular order. Implementations append `/` to the prefix
   * as for `deletePrefix`.
   */
  list(prefix: string): AsyncIterable<BlobStoreEntry>;
  /**
   * Removes temporary data of interrupted writes older than `olderThan` (a crash mid-`put`).
   * Optional: stores whose writes are atomic on their own have none.
   */
  sweepTemporary?(olderThan: Date): Promise<number>;
}

const SEGMENT = /^[a-z0-9_]{1,128}$/;
const MAX_KEY_LENGTH = 512;

export class InvalidBlobKeyError extends Error {
  constructor() {
    super('Invalid blob store key');
    this.name = 'InvalidBlobKeyError';
  }
}

/** Throws unless `key` is a well-formed store key. */
export function assertBlobKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new InvalidBlobKeyError();
  }
  for (const segment of key.split('/')) {
    if (!SEGMENT.test(segment)) throw new InvalidBlobKeyError();
  }
}

export function isBlobKey(key: string): boolean {
  try {
    assertBlobKey(key);
    return true;
  } catch {
    return false;
  }
}

async function* chunksOf(body: BlobBody): AsyncIterable<Uint8Array> {
  if (body instanceof Uint8Array) {
    yield body;
    return;
  }
  yield* body;
}

/** Directory holding interrupted writes; its name is never a valid key segment. */
const TEMP_DIR = '.tmp';

export interface FilesystemBlobStoreOptions {
  /** Absolute root directory. Created on first write. */
  root: string;
}

/**
 * Blob store on the local filesystem: each key is a file under `root` (segments become
 * directories). Writes go to a temporary file, are flushed to disk and renamed into place.
 * Refuses a root inside a Postgres (PGlite) data directory, so a database rebuild, which
 * moves the data directory aside, never takes blob files with it.
 */
export class FilesystemBlobStore implements BlobStore {
  readonly root: string;

  constructor(options: FilesystemBlobStoreOptions) {
    if (!isAbsolute(options.root)) throw new Error('The blob store root must be an absolute path');
    this.root = resolve(options.root);
    assertOutsideDatabaseDirectory(this.root);
  }

  #path(key: string): string {
    assertBlobKey(key);
    const path = join(this.root, ...key.split('/'));
    // Defence in depth: the key grammar already rules out leaving the root.
    if (!path.startsWith(this.root + sep)) throw new InvalidBlobKeyError();
    return path;
  }

  /**
   * Renames `source` to `target` and makes the rename durable: fsyncs the target directory
   * and, for directories `mkdir` just created, each parent up to the first existing one.
   * Without it a crash can lose a rename whose blob row Postgres already committed. Windows
   * cannot open directories for fsync; NTFS journals renames itself.
   */
  async #renameDurably(source: string, target: string): Promise<void> {
    const dir = dirname(target);
    const created = await mkdir(dir, { recursive: true });
    await rename(source, target);
    if (process.platform === 'win32') return;
    const stop = created ? dirname(created) : dir;
    for (let current = dir; ; current = dirname(current)) {
      await syncDirectory(current);
      if (current === stop || dirname(current) === current) break;
    }
  }

  /** The size hint and metadata are not needed on a filesystem. */
  async put(
    key: string,
    body: BlobBody,
    _options?: BlobPutOptions,
  ): Promise<{ size: number; sha256: string }> {
    const target = this.#path(key);
    const tempDir = join(this.root, TEMP_DIR);
    await mkdir(tempDir, { recursive: true });
    const temp = join(tempDir, `${randomBytes(16).toString('hex')}`);
    const hash = createHash('sha256');
    let size = 0;
    const handle = await open(temp, 'wx', 0o600);
    try {
      try {
        for await (const chunk of chunksOf(body)) {
          hash.update(chunk);
          size += chunk.byteLength;
          let offset = 0;
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await handle.write(chunk, offset);
            offset += bytesWritten;
          }
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.#renameDurably(temp, target);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    return { size, sha256: hash.digest('hex') };
  }

  get(key: string): Promise<Readable | null> {
    return this.#read(key);
  }

  getRange(key: string, start: number, end: number): Promise<Readable | null> {
    return this.#read(key, { start, end });
  }

  async #read(key: string, range?: { start: number; end: number }): Promise<Readable | null> {
    const path = this.#path(key);
    try {
      // O_NOFOLLOW: never read through a symbolic link planted at the key's path.
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        return null;
      }
      return createReadStream('', { fd: handle, autoClose: true, ...range });
    } catch (error) {
      // ELOOP: O_NOFOLLOW met a symbolic link at the key's path; treat it as absent.
      if (isMissing(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') return null;
      throw error;
    }
  }

  async head(key: string): Promise<BlobStoreObject | null> {
    try {
      const info = await lstat(this.#path(key));
      return info.isFile() ? { size: info.size, modifiedAt: info.mtime } : null;
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.#path(key));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.#path(prefix), { recursive: true, force: true });
  }

  async move(from: string, to: string): Promise<void> {
    const source = this.#path(from);
    const target = this.#path(to);
    await this.#renameDurably(source, target);
  }

  async *list(prefix: string): AsyncIterable<BlobStoreEntry> {
    const start = this.#path(prefix);
    const stack: Array<{ path: string; key: string }> = [{ path: start, key: prefix }];
    while (stack.length > 0) {
      const { path, key } = stack.pop()!;
      let names: string[];
      try {
        names = await readdir(path);
      } catch (error) {
        if (isMissing(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
        throw error;
      }
      for (const name of names) {
        if (!SEGMENT.test(name)) continue;
        const childPath = join(path, name);
        const childKey = `${key}/${name}`;
        const info = await lstat(childPath).catch(() => undefined);
        // Symbolic links are neither followed nor listed.
        if (!info || info.isSymbolicLink()) continue;
        if (info.isDirectory()) stack.push({ path: childPath, key: childKey });
        else if (info.isFile()) yield { key: childKey, size: info.size, modifiedAt: info.mtime };
      }
    }
  }

  async sweepTemporary(olderThan: Date): Promise<number> {
    const tempDir = join(this.root, TEMP_DIR);
    let names: string[];
    try {
      names = await readdir(tempDir);
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    let removed = 0;
    for (const name of names) {
      const path = join(tempDir, name);
      const info = await lstat(path).catch(() => undefined);
      if (!info || info.mtime >= olderThan) continue;
      await rm(path, { force: true, recursive: true });
      removed += 1;
    }
    return removed;
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT';
}

/** Throws when `root` is, or is inside, a directory holding a Postgres data directory. */
function assertOutsideDatabaseDirectory(root: string): void {
  const { root: fsRoot } = parse(root);
  let dir = root;
  for (;;) {
    if (existsSync(join(dir, 'PG_VERSION'))) {
      throw new Error('The blob store root must be outside the database data directory');
    }
    if (dir === fsRoot) return;
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

/** Reads a stream fully (tests and small blobs). */
export async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/** A stream of `bytes`, for callers that want a `Readable`. */
export function streamOf(bytes: Uint8Array): Readable {
  return Readable.from([bytes]);
}
