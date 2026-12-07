// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FilesystemBlobStore } from '@cophrase/server';
import { FilesystemBlobCache, StoreBlobCache } from '../src/blob-cache.ts';
import { BodyCache } from '../src/body-cache.ts';

describe('filesystem blob cache', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cophrase-mail-blob-cache-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('stores content-addressed blobs and evicts the least recently used past the cap', async () => {
    const cache = new FilesystemBlobCache({ dir, maxBytes: 25 });
    const a = await cache.put(new TextEncoder().encode('aaaaaaaaaa'));
    const b = await cache.put(new TextEncoder().encode('bbbbbbbbbb'));
    expect(await cache.put(new TextEncoder().encode('aaaaaaaaaa'))).toBe(a);
    expect((await cache.get(a))?.toString()).toBe('aaaaaaaaaa'); // a is now most recent
    const c = await cache.put(new TextEncoder().encode('cccccccccc'));
    expect(await cache.get(b)).toBeNull();
    expect((await cache.get(a))?.toString()).toBe('aaaaaaaaaa');
    expect((await cache.get(c))?.toString()).toBe('cccccccccc');
    expect(await cache.size()).toBe(20);
    expect(await cache.get('not-a-hash')).toBeNull();

    // A new instance rebuilds its index from disk.
    const reopened = new FilesystemBlobCache({ dir, maxBytes: 25 });
    expect((await reopened.get(c))?.toString()).toBe('cccccccccc');
    await reopened.delete(c);
    expect(await reopened.get(c)).toBeNull();
  });

  it('skips blobs larger than the cap and counts concurrent puts once', async () => {
    const own = await mkdtemp(join(tmpdir(), 'cophrase-mail-blob-cache-'));
    try {
      const cache = new FilesystemBlobCache({ dir: own, maxBytes: 100 });
      const big = await cache.put(new Uint8Array(101));
      expect(big).toMatch(/^[0-9a-f]{64}$/);
      expect(await cache.get(big)).toBeNull();
      const data = new TextEncoder().encode('same-bytes');
      const keys = await Promise.all([cache.put(data), cache.put(data), cache.put(data)]);
      expect(new Set(keys).size).toBe(1);
      expect(await cache.size()).toBe(data.byteLength);
    } finally {
      await rm(own, { recursive: true, force: true });
    }
  });
});

describe('sanitized body cache', () => {
  it('evicts by entry count and keeps recently used entries', () => {
    const cache = new BodyCache({ maxEntries: 2 });
    const body = (html: string) => ({ html, text: null, remoteImages: 0, policyVersion: 1 });
    cache.set('a', body('a'));
    cache.set('b', body('b'));
    cache.get('a');
    cache.set('c', body('c'));
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')?.html).toBe('a');
    expect(cache.size).toBe(2);
    expect(BodyCache.key('msg', 'h', 2, 'block')).not.toBe(BodyCache.key('msg', 'h', 2, 'allow'));
  });
});

describe('blob cache in the server blob store', () => {
  it('stores content-addressed blobs under its prefix, once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cophrase-mail-store-cache-'));
    try {
      const store = new FilesystemBlobStore({ root });
      const cache = new StoreBlobCache({ store, prefix: 'cache/attachments' });
      const bytes = new TextEncoder().encode('attachment bytes');
      const key = await cache.put(bytes);
      expect(key).toMatch(/^[0-9a-f]{64}$/);
      const stored = `cache/attachments/${key.slice(0, 2)}/${key}`;
      const first = (await store.head(stored))!.modifiedAt;
      expect(await cache.put(bytes)).toBe(key);
      expect((await store.head(stored))!.modifiedAt).toEqual(first);
      expect((await cache.get(key))?.toString()).toBe('attachment bytes');
      expect(await cache.get('not-a-hash')).toBeNull();
      await cache.delete('not-a-hash');
      await cache.delete(key);
      expect(await cache.get(key)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('blob cache in the server blob store: soft cap', () => {
  it('evicts the oldest written objects in a batch once over the cap', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cophrase-mail-store-cache-'));
    try {
      const store = new FilesystemBlobStore({ root });
      const errors: unknown[] = [];
      const cache = new StoreBlobCache({
        store,
        prefix: 'cache/attachments',
        maxBytes: 100,
        lowWater: 0.5,
        onError: (error) => errors.push(error),
      });
      const keys: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        keys.push(await cache.put(new TextEncoder().encode(`${String(i)}`.repeat(30))));
        await cache.idle();
        // Distinct write times, oldest first.
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // 120 bytes > 100: down to at most 50, oldest first.
      const left = [];
      for (const key of keys) left.push((await cache.get(key)) !== null);
      expect(left).toEqual([false, false, false, true]);
      // Larger than the whole cache: not written, key still returned.
      const big = await cache.put(new Uint8Array(101));
      expect(big).toMatch(/^[0-9a-f]{64}$/);
      expect(await cache.get(big)).toBeNull();
      expect(errors).toEqual([]);

      // Another process's writes are counted at the next listing.
      const other = new StoreBlobCache({ store, prefix: 'cache/attachments', maxBytes: 100 });
      await other.put(new TextEncoder().encode('x'.repeat(60)));
      await other.idle();
      const mine = new StoreBlobCache({ store, prefix: 'cache/attachments', maxBytes: 100 });
      await mine.put(new TextEncoder().encode('y'.repeat(60)));
      await mine.idle();
      let bytes = 0;
      for await (const entry of store.list('cache/attachments')) bytes += entry.size;
      expect(bytes).toBeLessThanOrEqual(100);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
