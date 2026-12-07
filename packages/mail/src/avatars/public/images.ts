// SPDX-License-Identifier: AGPL-3.0-only

// The public avatar image store: image bytes outside any workspace, content-addressed by their
// sha256, so a new logo is a new object and nothing is ever overwritten or purged. Objects are
// never deleted while a `public_avatars` row may still name them (storage is cheap enough not to
// trim them at all).
//
// - Default: a server-wide prefix (`public_avatars/`) of the server's own blob store (filesystem
//   or S3-compatible), outside the per-workspace prefixes, which blob collection and workspace
//   deletion never list.
// - A separate S3-compatible bucket served straight to browsers (a CDN-fronted bucket on its
//   own domain): objects at the bucket root, `<sha256>`, written with their image type and an
//   immutable cache header.
import { readAll, type BlobStore } from '@cophrase/server';
import { createHash } from 'node:crypto';

export const PUBLIC_AVATAR_PREFIX = 'public_avatars';
/** Images never change under a name: a year, immutable. */
export const PUBLIC_IMAGE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const SHA256 = /^[0-9a-f]{64}$/;

/** The `Content-Type` an image is stored and served with: SVG always says it is UTF-8. */
export function servedType(mimeType: string): string {
  return mimeType === 'image/svg+xml' ? 'image/svg+xml; charset=utf-8' : mimeType;
}

export interface PublicAvatarImageStore {
  /** Writes `bytes` under their sha256 unless already there; returns the sha256. */
  put(bytes: Uint8Array, mimeType: string): Promise<string>;
  get(sha256: string): Promise<Uint8Array | null>;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Images in `store` under `prefix` (`''`: the bucket root, for a bucket of its own; default
 * `public_avatars`).
 */
export function blobStoreImages(
  store: BlobStore,
  options: { prefix?: string } = {},
): PublicAvatarImageStore {
  const prefix = options.prefix ?? PUBLIC_AVATAR_PREFIX;
  const keyOf = (sha256: string) => (prefix ? `${prefix}/${sha256}` : sha256);
  return {
    async put(bytes, mimeType) {
      const sha256 = sha256Hex(bytes);
      const key = keyOf(sha256);
      if (await store.head(key)) return sha256;
      await store.put(key, bytes, {
        size: bytes.byteLength,
        contentType: servedType(mimeType),
        cacheControl: PUBLIC_IMAGE_CACHE_CONTROL,
      });
      return sha256;
    },
    async get(sha256) {
      if (!SHA256.test(sha256)) return null;
      const stream = await store.get(keyOf(sha256));
      if (!stream) return null;
      const bytes = new Uint8Array(await readAll(stream));
      // Content-addressed: bytes that don't hash to their name are not served.
      return sha256Hex(bytes) === sha256 ? bytes : null;
    },
  };
}
