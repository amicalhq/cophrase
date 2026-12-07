// SPDX-License-Identifier: AGPL-3.0-only

// Image checks for public avatars. Nothing is decoded or re-encoded: the bytes are sniffed (PNG,
// JPEG, GIF, WebP), their header dimensions read, and animation detected from the container
// (APNG's `acTL`, a GIF with more than one frame, WebP's animation flag or frames). Website
// icons in ICO files contribute only their embedded PNG entries, sliced out unchanged.

export type RasterType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export const PUBLIC_IMAGE_LIMITS = {
  maxBytes: 256 * 1024,
  /** Header dimensions, both sides (the byte cap is what bounds an image). */
  minSide: 32,
  maxSide: 1024,
  /** Website icons must be at least this big (smaller ones look poor in a list row). */
  minIconSide: 48,
} as const;

/** The raster type the bytes start with, or null. */
export function sniffRaster(bytes: Uint8Array): RasterType | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)
    return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38)
    return 'image/gif';
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'image/webp';
  return null;
}

export interface RasterInfo {
  type: RasterType;
  width: number;
  height: number;
  animated: boolean;
}

function ascii(b: Uint8Array, at: number, length: number): string {
  let s = '';
  for (let i = at; i < at + length && i < b.length; i++) s += String.fromCharCode(b[i]!);
  return s;
}

function u16be(b: Uint8Array, at: number): number {
  return (b[at]! << 8) | b[at + 1]!;
}
function u16le(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8);
}
function u24le(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16);
}
function u32be(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
}
function u32le(b: Uint8Array, at: number): number {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16)) + ((b[at + 3]! << 24) >>> 0);
}

function png(b: Uint8Array): RasterInfo | null {
  // Signature, then IHDR first.
  if (b.length < 33 || ascii(b, 12, 4) !== 'IHDR') return null;
  const width = u32be(b, 16);
  const height = u32be(b, 20);
  let animated = false;
  // Chunks up to the first IDAT: an `acTL` there makes it an APNG.
  for (let at = 8; at + 8 <= b.length;) {
    const length = u32be(b, at);
    const type = ascii(b, at + 4, 4);
    if (type === 'acTL') animated = true;
    if (type === 'IDAT' || type === 'IEND') break;
    at += 12 + length;
  }
  return { type: 'image/png', width, height, animated };
}

function jpeg(b: Uint8Array): RasterInfo | null {
  for (let at = 2; at + 4 <= b.length;) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // Markers without a length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = u16be(b, at + 2);
    // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 9 > b.length) return null;
      return {
        type: 'image/jpeg',
        height: u16be(b, at + 5),
        width: u16be(b, at + 7),
        animated: false,
      };
    }
    at += 2 + length;
  }
  return null;
}

/** Skips GIF data sub-blocks starting at `at`; returns the offset after the terminator. */
function skipSubBlocks(b: Uint8Array, at: number): number {
  while (at < b.length) {
    const size = b[at]!;
    at += 1;
    if (size === 0) return at;
    at += size;
  }
  return -1;
}

function gif(b: Uint8Array): RasterInfo | null {
  if (b.length < 13) return null;
  const width = u16le(b, 6);
  const height = u16le(b, 8);
  const flags = b[10]!;
  let at = 13 + (flags & 0x80 ? 3 * (1 << ((flags & 0x07) + 1)) : 0);
  let frames = 0;
  while (at > 0 && at < b.length) {
    const block = b[at]!;
    if (block === 0x3b) break;
    if (block === 0x21) {
      at = skipSubBlocks(b, at + 2);
    } else if (block === 0x2c) {
      frames += 1;
      if (frames > 1) break;
      if (at + 10 > b.length) return null;
      const local = b[at + 9]!;
      at += 10 + (local & 0x80 ? 3 * (1 << ((local & 0x07) + 1)) : 0);
      // LZW minimum code size, then the image data.
      at = skipSubBlocks(b, at + 1);
    } else {
      return null;
    }
  }
  if (frames === 0) return null;
  return { type: 'image/gif', width, height, animated: frames > 1 };
}

function webp(b: Uint8Array): RasterInfo | null {
  let width = 0;
  let height = 0;
  let animated = false;
  let sized = false;
  for (let at = 12; at + 8 <= b.length;) {
    const type = ascii(b, at, 4);
    const size = u32le(b, at + 4);
    const data = at + 8;
    if (type === 'VP8X' && data + 10 <= b.length) {
      if (b[data]! & 0x02) animated = true;
      width = u24le(b, data + 4) + 1;
      height = u24le(b, data + 7) + 1;
      sized = true;
    } else if (type === 'ANIM' || type === 'ANMF') {
      animated = true;
    } else if (type === 'VP8 ' && !sized && data + 10 <= b.length) {
      // Frame tag (3 bytes), start code 9d 01 2a, then 14-bit width and height.
      if (b[data + 3] !== 0x9d || b[data + 4] !== 0x01 || b[data + 5] !== 0x2a) return null;
      width = u16le(b, data + 6) & 0x3fff;
      height = u16le(b, data + 8) & 0x3fff;
      sized = true;
    } else if (type === 'VP8L' && !sized && data + 5 <= b.length) {
      if (b[data] !== 0x2f) return null;
      const bits = u32le(b, data + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      sized = true;
    }
    at = data + size + (size & 1);
  }
  return sized ? { type: 'image/webp', width, height, animated } : null;
}

/** Type, header dimensions and animation of a raster, or null when it doesn't parse. */
export function rasterInfo(bytes: Uint8Array): RasterInfo | null {
  switch (sniffRaster(bytes)) {
    case 'image/png':
      return png(bytes);
    case 'image/jpeg':
      return jpeg(bytes);
    case 'image/gif':
      return gif(bytes);
    case 'image/webp':
      return webp(bytes);
    default:
      return null;
  }
}

export type ImageRefusal = 'not_image' | 'too_large' | 'animated' | 'too_small' | 'too_big';

/**
 * Whether bytes may be a public avatar: a static PNG, JPEG, GIF or WebP of at most 256 KB whose
 * header dimensions are between `minSide` (default 32) and 1024 px.
 */
export function checkRaster(
  bytes: Uint8Array,
  options: { minSide?: number } = {},
): { ok: true; info: RasterInfo } | { ok: false; reason: ImageRefusal } {
  if (bytes.byteLength > PUBLIC_IMAGE_LIMITS.maxBytes) return { ok: false, reason: 'too_large' };
  const info = rasterInfo(bytes);
  if (!info) return { ok: false, reason: 'not_image' };
  if (info.animated) return { ok: false, reason: 'animated' };
  const min = options.minSide ?? PUBLIC_IMAGE_LIMITS.minSide;
  if (info.width < min || info.height < min) return { ok: false, reason: 'too_small' };
  if (info.width > PUBLIC_IMAGE_LIMITS.maxSide || info.height > PUBLIC_IMAGE_LIMITS.maxSide)
    return { ok: false, reason: 'too_big' };
  return { ok: true, info };
}

/** True when bytes start like an ICO file (reserved 0, type 1). */
export function isIco(bytes: Uint8Array): boolean {
  return bytes.length >= 6 && u16le(bytes, 0) === 0 && u16le(bytes, 2) === 1;
}

/**
 * The PNG entries of an ICO file, largest first, sliced out unchanged (BMP entries are skipped:
 * they would need re-encoding). Entries outside the file are ignored.
 */
export function icoPngEntries(bytes: Uint8Array): Uint8Array[] {
  if (!isIco(bytes)) return [];
  const count = u16le(bytes, 4);
  const entries: { size: number; data: Uint8Array }[] = [];
  for (let i = 0; i < count && i < 64; i++) {
    const at = 6 + i * 16;
    if (at + 16 > bytes.length) break;
    const length = u32le(bytes, at + 8);
    const offset = u32le(bytes, at + 12);
    if (length < 8 || offset + length > bytes.length) continue;
    const data = bytes.subarray(offset, offset + length);
    if (sniffRaster(data) !== 'image/png') continue;
    const info = png(data);
    if (!info) continue;
    entries.push({ size: Math.min(info.width, info.height), data: data.slice() });
  }
  return entries.sort((a, b) => b.size - a.size).map((entry) => entry.data);
}
