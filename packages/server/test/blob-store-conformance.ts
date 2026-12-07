// SPDX-License-Identifier: AGPL-3.0-only

// The blob store contract (src/modules/platform/blob-store.ts) as one suite every implementation
// runs: the filesystem store, the S3-compatible store against a MinIO container, and (opt-in) a
// live bucket. Every key the suite writes is under the prefix the target gives it, which it
// removes afterwards.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readAll, type BlobStore } from '../src/modules/platform/blob-store.ts';

export interface ConformanceTarget {
  store: BlobStore;
  /** A fresh key prefix (segments of `[a-z0-9_]`) the suite owns. */
  prefix: string;
  /** Multipart uploads in flight under the prefix (S3 stores), to check failed puts leave none. */
  pendingUploads?: () => Promise<number>;
  cleanup: () => Promise<void>;
}

export interface ConformanceOptions {
  /** A body larger than this goes as a multipart upload (S3 stores); the suite writes past it. */
  partSize: number;
  /** Objects written for the paging cases; more than one list page. */
  manyObjects: number;
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function* chunked(data: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  for (let offset = 0; offset < data.byteLength; offset += size) {
    // As a network source would, hand over each chunk on a later turn.
    await Promise.resolve();
    yield data.subarray(offset, Math.min(offset + size, data.byteLength));
  }
}

async function keysUnder(store: BlobStore, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for await (const entry of store.list(prefix)) keys.push(entry.key);
  return keys.sort();
}

export function blobStoreConformance(
  name: string,
  enabled: boolean,
  create: () => Promise<ConformanceTarget>,
  options: ConformanceOptions,
): void {
  describe.skipIf(!enabled)(`blob store conformance: ${name}`, () => {
    let target: ConformanceTarget;
    let store: BlobStore;
    let n = 0;
    /** A fresh key under the suite's prefix. */
    const key = (...rest: string[]) => [target.prefix, `c${String((n += 1))}`, ...rest].join('/');

    beforeAll(async () => {
      target = await create();
      store = target.store;
    });
    afterAll(async () => {
      await target?.cleanup();
    });

    it('writes bytes and reads them back with size, hash and time', async () => {
      const k = key('a');
      const data = randomBytes(1000);
      const before = Date.now();
      expect(await store.put(k, data)).toEqual({ size: 1000, sha256: sha256(data) });
      expect((await readAll((await store.get(k))!)).equals(data)).toBe(true);
      const head = await store.head(k);
      expect(head?.size).toBe(1000);
      // Store clocks may differ from ours a little.
      expect(Math.abs(head!.modifiedAt.getTime() - before)).toBeLessThan(5 * 60_000);
    });

    it('writes streamed and empty bodies', async () => {
      const data = randomBytes(300_000);
      const k = key('streamed');
      expect(await store.put(k, chunked(data, 7_000))).toEqual({
        size: data.byteLength,
        sha256: sha256(data),
      });
      expect((await readAll((await store.get(k))!)).equals(data)).toBe(true);
      const empty = key('empty');
      expect(await store.put(empty, chunked(new Uint8Array(0), 1))).toEqual({
        size: 0,
        sha256: sha256(new Uint8Array(0)),
      });
      expect(await store.head(empty)).toMatchObject({ size: 0 });
      expect((await readAll((await store.get(empty))!)).byteLength).toBe(0);
    });

    it('writes a body larger than one part, streamed, with or without a size hint', async () => {
      const data = randomBytes(options.partSize * 2 + 12_345);
      const k = key('large');
      expect(await store.put(k, chunked(data, 1024 * 1024))).toEqual({
        size: data.byteLength,
        sha256: sha256(data),
      });
      const read = await readAll((await store.get(k))!);
      expect(read.byteLength).toBe(data.byteLength);
      expect(sha256(read)).toBe(sha256(data));
      const hinted = key('hinted');
      await store.put(hinted, data, { size: data.byteLength });
      expect((await store.head(hinted))?.size).toBe(data.byteLength);
    });

    it('replaces an object whole', async () => {
      const k = key('x');
      await store.put(k, Buffer.from('first version'));
      await store.put(k, Buffer.from('second'));
      expect((await readAll((await store.get(k))!)).toString()).toBe('second');
      expect((await store.head(k))?.size).toBe(6);
    });

    it('answers a missing object with null and deletes it without an error', async () => {
      const k = key('missing');
      expect(await store.get(k)).toBeNull();
      expect(await store.head(k)).toBeNull();
      await store.delete(k);
      await store.deletePrefix(key('nothing_here'));
    });

    it('leaves nothing behind when the body fails mid-write', async () => {
      const failing = async function* (size: number): AsyncIterable<Uint8Array> {
        yield randomBytes(size);
        await Promise.resolve();
        throw new Error('source failed');
      };
      const small = key('failed_small');
      await expect(store.put(small, failing(1000))).rejects.toThrow('source failed');
      expect(await store.head(small)).toBeNull();
      const large = key('failed_large');
      await expect(store.put(large, failing(options.partSize + 1000))).rejects.toThrow(
        'source failed',
      );
      expect(await store.head(large)).toBeNull();
      // An earlier version stays when its replacement fails.
      const kept = key('kept');
      await store.put(kept, Buffer.from('kept'));
      await expect(store.put(kept, failing(10))).rejects.toThrow('source failed');
      expect((await readAll((await store.get(kept))!)).toString()).toBe('kept');
      if (target.pendingUploads) expect(await target.pendingUploads()).toBe(0);
    });

    it('moves an object, replacing the target, and refuses a missing source', async () => {
      const from = key('from');
      const to = key('to');
      await store.put(to, Buffer.from('old'));
      await store.put(from, Buffer.from('moved bytes'));
      await store.move(from, to);
      expect(await store.head(from)).toBeNull();
      expect((await readAll((await store.get(to))!)).toString()).toBe('moved bytes');
      await expect(store.move(key('absent'), key('elsewhere'))).rejects.toThrow();
    });

    it('lists and deletes under a prefix and never a sibling sharing its start', async () => {
      const base = key('tree');
      const inside = [`${base}/a/one`, `${base}/a/two`, `${base}/b`];
      const sibling = `${base}x/a`;
      for (const k of [...inside, sibling]) await store.put(k, Buffer.from(k));
      expect(await keysUnder(store, base)).toEqual([...inside].sort());
      const listed = [];
      for await (const entry of store.list(`${base}/a`)) listed.push(entry);
      expect(listed.map((entry) => entry.key).sort()).toEqual([`${base}/a/one`, `${base}/a/two`]);
      expect(listed[0]!.size).toBe(listed[0]!.key.length);
      expect(listed[0]!.modifiedAt).toBeInstanceOf(Date);
      await store.deletePrefix(`${base}/a`);
      expect(await keysUnder(store, base)).toEqual([`${base}/b`]);
      await store.deletePrefix(base);
      expect(await keysUnder(store, base)).toEqual([]);
      expect(await store.head(sibling)).not.toBeNull();
    });

    it('lists and deletes more objects than one page', async () => {
      const base = key('many');
      const keys = Array.from({ length: options.manyObjects }, (_, i) => `${base}/k${String(i)}`);
      const queue = [...keys];
      await Promise.all(
        Array.from({ length: 16 }, async () => {
          for (let next = queue.pop(); next; next = queue.pop()) {
            await store.put(next, Buffer.from('x'));
          }
        }),
      );
      expect(await keysUnder(store, base)).toEqual([...keys].sort());
      await store.deletePrefix(base);
      expect(await keysUnder(store, base)).toEqual([]);
    });

    it('validates keys on every call', async () => {
      for (const bad of ['../x', 'a//b', 'A/b', 'a/b/', '/a', 'a/.tmp', 'a\\b']) {
        await expect(store.put(bad, Buffer.from('x'))).rejects.toThrow('Invalid blob store key');
        await expect(store.get(bad)).rejects.toThrow('Invalid blob store key');
        await expect(store.head(bad)).rejects.toThrow('Invalid blob store key');
        await expect(store.delete(bad)).rejects.toThrow('Invalid blob store key');
        await expect(store.deletePrefix(bad)).rejects.toThrow('Invalid blob store key');
        await expect(store.move(bad, key('ok'))).rejects.toThrow('Invalid blob store key');
        await expect(store.move(key('ok'), bad)).rejects.toThrow('Invalid blob store key');
        await expect(keysUnder(store, bad)).rejects.toThrow('Invalid blob store key');
      }
    });

    it('handles concurrent writes of different keys', async () => {
      const writes = Array.from({ length: 12 }, (_, i) => ({
        k: key(`c${String(i)}`),
        data: randomBytes(10_000 + i),
      }));
      await Promise.all(writes.map(({ k, data }) => store.put(k, data)));
      for (const { k, data } of writes) {
        expect(sha256(await readAll((await store.get(k))!))).toBe(sha256(data));
      }
    });
  });
}
