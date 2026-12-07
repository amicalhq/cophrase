// SPDX-License-Identifier: AGPL-3.0-only

// A data archive's entity files: written to the blob store as JSON lines with their count, size
// and digest, read back line by line, and checked by `requirePerson` for who may handle them.
import type { ArchiveLine } from '@cophrase/contracts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EntityFileWriter,
  InvalidArchiveError,
  byteRange,
  measure,
  readLines,
  requirePerson,
} from '../src/archive/index.ts';
import { FilesystemBlobStore } from '../src/modules/platform/blob-store.ts';

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

const replay = (chunks: readonly Uint8Array[]): AsyncIterable<Uint8Array> => Readable.from(chunks);

const bytesOf = (text: string) => replay([Buffer.from(text, 'utf8')]);

describe('archive files', () => {
  let root: string;
  let store: FilesystemBlobStore;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cophrase-archive-'));
    store = new FilesystemBlobStore({ root });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('writes lines whose count, size and digest match the stored bytes', async () => {
    const lines: ArchiveLine[] = Array.from({ length: 500 }, (_, index) => ({
      id: `lbl_${index}`,
      data: { name: `Label ${index}`, note: 'é'.repeat(200) },
    }));
    const writer = new EntityFileWriter(store, 'exports/test/entities/label');
    for (const line of lines) await writer.write(line);
    const written = await writer.close();
    expect(written.count).toBe(500);

    const stored = await store.get('exports/test/entities/label');
    expect(stored).not.toBeNull();
    const chunks = await collect(stored! as AsyncIterable<Uint8Array>);
    expect(await measure(replay(chunks))).toEqual(written);

    const read = await collect(readLines('entities/label.jsonl', replay(chunks), 498));
    expect(read).toEqual(lines.slice(498));
  });

  it('reads any byte range of a stream', async () => {
    const parts = await collect(byteRange(bytesOf('0123456789'), 3, 7));
    expect(Buffer.concat(parts).toString()).toBe('3456');
  });

  it('refuses a line that is not an archive line', async () => {
    await expect(
      collect(readLines('entities/label.jsonl', bytesOf('{"id":"x","data":{}}\n{"nope":1}\n'))),
    ).rejects.toBeInstanceOf(InvalidArchiveError);
  });

  it('lets only a signed-in person handle an archive', () => {
    expect(() => requirePerson({ authMethod: 'token' })).toThrow(/signed-in person/);
    for (const authMethod of ['local', 'session', 'bearer'] as const) {
      expect(() => requirePerson({ authMethod })).not.toThrow();
    }
  });
});
