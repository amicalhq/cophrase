// SPDX-License-Identifier: AGPL-3.0-only

// Shared helpers for contact photos (Gmail and Graph adapters): the image check every photo
// passes before it leaves an adapter, and the opaque cursors `listContactPhotos` hands out.
import { ProviderError, type ContactPhotoBytes } from './adapter.ts';

/** Largest photo an adapter returns; bigger ones are refused (null), never truncated. */
export const MAX_PHOTO_BYTES = 256 * 1024;
/** The edge length, in pixels, adapters ask providers for (Google `=s96`, Graph `96x96`). */
export const PHOTO_SIZE_PX = 96;

export type PhotoMimeType = ContactPhotoBytes['mimeType'];

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean =>
  bytes.length >= at + signature.length && signature.every((byte, i) => bytes[at + i] === byte);

const ascii = (bytes: Uint8Array, at: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + length));

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** PNG with an `acTL` chunk before the image data is an animated PNG. */
function pngIsStatic(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at);
    const type = ascii(bytes, at + 4, 4);
    if (type === 'acTL') return false;
    if (type === 'IDAT' || type === 'IEND') return true;
    at += 12 + length;
  }
  return false;
}

/** Walks a GIF's blocks: more than one frame, or a looping extension, is an animation. */
function gifIsStatic(bytes: Uint8Array): boolean {
  if (bytes.length < 13) return false;
  let at = 13;
  const flags = bytes[10]!;
  if (flags & 0x80) at += 3 * 2 ** ((flags & 0x07) + 1);
  const skipSubBlocks = (): boolean => {
    while (at < bytes.length) {
      const size = bytes[at]!;
      at += 1;
      if (size === 0) return true;
      at += size;
    }
    return false;
  };
  let frames = 0;
  while (at < bytes.length) {
    const block = bytes[at]!;
    if (block === 0x3b) return frames === 1;
    if (block === 0x21) {
      const label = bytes[at + 1];
      if (label === 0xff && at + 14 <= bytes.length) {
        const app = ascii(bytes, at + 3, 11);
        if (app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0') return false;
      }
      at += 2;
      if (!skipSubBlocks()) return false;
      continue;
    }
    if (block === 0x2c) {
      frames += 1;
      if (frames > 1) return false;
      if (at + 10 > bytes.length) return false;
      const local = bytes[at + 9]!;
      at += 10;
      if (local & 0x80) at += 3 * 2 ** ((local & 0x07) + 1);
      at += 1; // LZW minimum code size
      if (!skipSubBlocks()) return false;
      continue;
    }
    return false;
  }
  // No trailer: a truncated file is refused.
  return false;
}

/** WebP: an extended header (`VP8X`) with the animation flag, or an `ANIM` chunk, animates. */
function webpIsStatic(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  while (at + 8 <= bytes.length) {
    const type = ascii(bytes, at, 4);
    const length = view.getUint32(at + 4, true);
    if (type === 'VP8X') return at + 8 < bytes.length && (bytes[at + 8]! & 0x02) === 0;
    if (type === 'ANIM' || type === 'ANMF') return false;
    if (type === 'VP8 ' || type === 'VP8L') return true;
    at += 8 + length + (length % 2);
  }
  return false;
}

/**
 * The image type `bytes` sniff as: PNG, JPEG, GIF or WebP, static only (animated PNG, GIF and
 * WebP are refused). Null for anything else, whatever the provider's Content-Type said.
 */
export function sniffPhoto(bytes: Uint8Array): PhotoMimeType | null {
  if (startsWith(bytes, PNG)) return pngIsStatic(bytes) ? 'image/png' : null;
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) {
    return gifIsStatic(bytes) ? 'image/gif' : null;
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return webpIsStatic(bytes) ? 'image/webp' : null;
  }
  return null;
}

/**
 * Reads a photo response body, stopping past `max` bytes (a declared or actual size over it is
 * refused without reading the rest), and checks what it sniffs as. Null when refused.
 */
export async function readPhoto(
  response: Response,
  max = MAX_PHOTO_BYTES,
): Promise<ContactPhotoBytes | null> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (response.body) {
    const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  const mimeType = sniffPhoto(bytes);
  return mimeType ? { mimeType, bytes } : null;
}

/** Encodes cursor state opaquely (base64url JSON); callers store it as a string. */
export function encodeCursor(state: unknown): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
}

/**
 * Decodes a cursor from `encodeCursor`. One that does not decode or fails `valid` (from another
 * adapter or in another format) throws `cursor_expired`, so the caller lists again in full.
 */
export function decodeCursor<T>(cursor: string, valid: (value: unknown) => value is T): T {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ProviderError('cursor_expired', 'Contact photo cursor is not readable');
  }
  if (!valid(value)) throw new ProviderError('cursor_expired', 'Contact photo cursor is unknown');
  return value;
}

/** Lowercased, trimmed, de-duplicated addresses (values without an `@` dropped). */
export function photoAddresses(values: ReadonlyArray<string | null | undefined>): string[] {
  const out = new Set<string>();
  for (const value of values) {
    const address = value?.trim().toLowerCase();
    if (address && address.includes('@') && !/\s/.test(address)) out.add(address);
  }
  return [...out];
}
