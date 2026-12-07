// SPDX-License-Identifier: AGPL-3.0-only

// Gravatar, by the SHA-256 of the trimmed, lowercased address: 128 px, `d=404` so a missing
// avatar is a 404 instead of a generated picture, rated G. The response must pass the raster
// checks (image.ts). Through the SSRF-safe fetcher (../fetch.ts).
import { createHash } from 'node:crypto';
import type { AvatarFetcher } from '../fetch.ts';
import type { AvatarSourceOutcome } from '../source.ts';
import { checkRaster, PUBLIC_IMAGE_LIMITS } from './image.ts';

/** Gravatar size requested, in pixels. */
export const GRAVATAR_SIZE = 128;

/** The `gravatar:` key's hash of an address. */
export function gravatarHash(email: string): string {
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
}

export function gravatarUrlForHash(hash: string): string {
  return `https://gravatar.com/avatar/${hash}?s=${GRAVATAR_SIZE}&d=404&r=g`;
}

export function gravatarUrl(email: string): string {
  return gravatarUrlForHash(gravatarHash(email));
}

export async function fetchGravatarByHash(
  fetcher: AvatarFetcher,
  hash: string,
): Promise<AvatarSourceOutcome> {
  if (!/^[0-9a-f]{64}$/.test(hash)) return { kind: 'none' };
  const r = await fetcher(gravatarUrlForHash(hash), {
    maxBytes: PUBLIC_IMAGE_LIMITS.maxBytes,
    accept: 'image/png,image/jpeg,image/gif,image/webp',
  });
  // An oversized body is a picture we would never show: nothing to show, not a failure.
  if (!r.ok) return r.code === 'too_large' ? { kind: 'none' } : { kind: 'error', code: r.code };
  if (r.status === 404) return { kind: 'none' };
  if (r.status !== 200) return { kind: 'error', code: `http_${r.status}` };
  // Animated, too small or too big: the same picture comes back next time.
  const checked = checkRaster(r.body);
  if (!checked.ok) return { kind: 'none' };
  return { kind: 'image', image: { mimeType: checked.info.type, bytes: r.body } };
}

export function fetchGravatar(fetcher: AvatarFetcher, email: string): Promise<AvatarSourceOutcome> {
  return fetchGravatarByHash(fetcher, gravatarHash(email));
}
