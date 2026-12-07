// SPDX-License-Identifier: AGPL-3.0-only

// Archive files: JSON lines per entity, written to and read from
// the blob store as streams. A writer counts, sizes and hashes each file as it goes, so the
// manifest's digests match the bytes; a reader checks them while it parses, so a damaged or
// truncated file fails before its rows are trusted.
import { ARCHIVE_PART_BYTES, ArchiveLine } from '@cophrase/contracts';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { BlobStore } from '../modules/platform/blob-store.ts';

/** Bytes buffered before a chunk goes to the store. */
const CHUNK_BYTES = 64 * 1024;

/** An archive file that failed its checks (`invalid_archive`). */
export class InvalidArchiveError extends Error {
  readonly path: string;
  constructor(path: string, why: string) {
    super(`Archive file ${path}: ${why}`);
    this.name = 'InvalidArchiveError';
    this.path = path;
  }
}

/** A single-consumer async queue with backpressure: `push` waits while the store is behind. */
class ChunkQueue implements AsyncIterable<Uint8Array> {
  #chunks: Uint8Array[] = [];
  #ended = false;
  #failed: Error | null = null;
  #wake: (() => void) | null = null;
  #drained: (() => void) | null = null;

  async push(chunk: Uint8Array): Promise<void> {
    if (this.#failed) throw this.#failed;
    this.#chunks.push(chunk);
    this.#wake?.();
    if (this.#chunks.length > 4) {
      await new Promise<void>((resolve) => {
        this.#drained = resolve;
      });
    }
  }

  end(): void {
    this.#ended = true;
    this.#wake?.();
  }

  fail(error: unknown): void {
    this.#failed = error instanceof Error ? error : new Error(String(error));
    this.#drained?.();
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    for (;;) {
      if (this.#failed) throw this.#failed;
      const chunk = this.#chunks.shift();
      if (chunk) {
        if (this.#chunks.length <= 1) {
          this.#drained?.();
          this.#drained = null;
        }
        yield chunk;
        continue;
      }
      if (this.#ended) return;
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = null;
    }
  }
}

export interface WrittenFile {
  count: number;
  size: number;
  sha256: string;
}

/** One JSON-lines file streamed into the blob store at `key`. */
export class EntityFileWriter {
  readonly key: string;
  #queue = new ChunkQueue();
  #hash = createHash('sha256');
  #pending: string[] = [];
  #pendingBytes = 0;
  #count = 0;
  #size = 0;
  #put: Promise<unknown>;

  constructor(store: BlobStore, key: string) {
    this.key = key;
    this.#put = store.put(key, this.#queue).catch((error: unknown) => {
      this.#queue.fail(error);
      throw error;
    });
    // Surfaced by `close`; keep an unobserved rejection from crashing the process meanwhile.
    this.#put.catch(() => {});
  }

  async write(line: ArchiveLine): Promise<void> {
    const text = `${JSON.stringify(line)}\n`;
    this.#pending.push(text);
    this.#pendingBytes += text.length;
    this.#count += 1;
    if (this.#pendingBytes >= CHUNK_BYTES) await this.#flush();
  }

  async #flush(): Promise<void> {
    if (this.#pending.length === 0) return;
    const bytes = Buffer.from(this.#pending.join(''), 'utf8');
    this.#pending = [];
    this.#pendingBytes = 0;
    this.#hash.update(bytes);
    this.#size += bytes.byteLength;
    await this.#queue.push(bytes);
  }

  async close(): Promise<WrittenFile> {
    await this.#flush();
    this.#queue.end();
    await this.#put;
    return { count: this.#count, size: this.#size, sha256: this.#hash.digest('hex') };
  }

  /** Stops writing; the store discards the partial object. */
  abort(error: unknown): void {
    this.#queue.fail(error);
    this.#queue.end();
  }
}

/** Parts in a file of `size` bytes. */
export function archivePartCount(size: number): number {
  return Math.ceil(size / ARCHIVE_PART_BYTES);
}

/** Bytes `[start, end)` of a stream, as a stream of chunks. */
export async function* byteRange(
  source: AsyncIterable<Uint8Array>,
  start: number,
  end: number,
): AsyncIterable<Uint8Array> {
  let offset = 0;
  for await (const raw of source) {
    const chunk = raw instanceof Uint8Array ? raw : Buffer.from(raw);
    const chunkEnd = offset + chunk.byteLength;
    if (chunkEnd > start && offset < end) {
      yield chunk.subarray(Math.max(0, start - offset), Math.min(chunk.byteLength, end - offset));
    }
    offset = chunkEnd;
    if (offset >= end) break;
  }
}

/** The parts of a received file, in order, as one stream. */
export async function* concatParts(
  store: BlobStore,
  prefix: string,
  parts: number,
): AsyncIterable<Uint8Array> {
  for (let n = 0; n < parts; n += 1) {
    const stream: Readable | null = await store.get(`${prefix}/${n}`);
    if (!stream) throw new InvalidArchiveError(prefix, `part ${n} is missing`);
    for await (const chunk of stream) yield chunk as Uint8Array;
  }
}

/** Hashes, sizes and counts the lines of a stream. */
export async function measure(source: AsyncIterable<Uint8Array>): Promise<WrittenFile> {
  const hash = createHash('sha256');
  let size = 0;
  let count = 0;
  for await (const chunk of source) {
    hash.update(chunk);
    size += chunk.byteLength;
    for (const byte of chunk) if (byte === 0x0a) count += 1;
  }
  return { count, size, sha256: hash.digest('hex') };
}

/** The longest line an archive may hold, in bytes. */
export const MAX_ARCHIVE_LINE_BYTES = 1024 * 1024;

/**
 * The lines of a JSON-lines stream, each checked against `ArchiveLine`, skipping the first
 * `skip`. Lines are split on bytes, so a long line costs its length once, and a line over
 * `MAX_ARCHIVE_LINE_BYTES` fails the file.
 */
export async function* readLines(
  path: string,
  source: AsyncIterable<Uint8Array>,
  skip = 0,
): AsyncIterable<ArchiveLine> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let index = 0;
  const parse = (bytes: Uint8Array): ArchiveLine | null => {
    index += 1;
    if (index <= skip) return null;
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw new InvalidArchiveError(path, `line ${index} is not UTF-8`);
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new InvalidArchiveError(path, `line ${index} is not JSON`);
    }
    const parsed = ArchiveLine.safeParse(value);
    if (!parsed.success) throw new InvalidArchiveError(path, `line ${index} has the wrong shape`);
    return parsed.data;
  };
  const tooLong = () => new InvalidArchiveError(path, `line ${index + 1} is too long`);
  for await (const chunk of source) {
    let start = 0;
    for (let at = chunk.indexOf(0x0a); at >= 0; at = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, at);
      if (pendingBytes + piece.byteLength > MAX_ARCHIVE_LINE_BYTES) throw tooLong();
      const bytes = pending.length === 0 ? piece : Buffer.concat([...pending, piece]);
      pending = [];
      pendingBytes = 0;
      start = at + 1;
      const line = parse(bytes);
      if (line) yield line;
    }
    if (start < chunk.byteLength) {
      const piece = chunk.subarray(start);
      pendingBytes += piece.byteLength;
      if (pendingBytes > MAX_ARCHIVE_LINE_BYTES) throw tooLong();
      // A copy: the source may reuse its buffer for the next chunk.
      pending.push(Uint8Array.from(piece));
    }
  }
  if (pendingBytes > 0) throw new InvalidArchiveError(path, 'the last line is incomplete');
}
