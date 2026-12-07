// SPDX-License-Identifier: AGPL-3.0-only

// Small image files for contact photo tests (fakes, conformance): valid by their signatures and
// block structure, not meant to decode into pictures.
import { MAX_PHOTO_BYTES } from './photos.ts';

/** What a fake serves as a contact photo. */
export type TestPhotoKind =
  'png' | 'jpeg' | 'gif' | 'webp' | 'animated_gif' | 'animated_png' | 'oversize' | 'not_image';

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  new DataView(out.buffer).setUint32(0, data.length);
  out.set(Buffer.from(type, 'latin1'), 4);
  out.set(data, 8);
  return out; // CRC left zero: sniffing does not check it
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(idatBytes: number, animated = false, seed = 0): Uint8Array {
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, 96);
  new DataView(ihdr.buffer).setUint32(4, 96);
  const idat = new Uint8Array(idatBytes).fill(seed & 0xff);
  return concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    ...(animated ? [pngChunk('acTL', new Uint8Array(8))] : []),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array()),
  ]);
}

function gif(frames: number): Uint8Array {
  const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00];
  // Screen 1x1 with a global table of 2 colors (black, white), then the frames and the trailer.
  const screen = [1, 0, 1, 0, 0x80, 0, 0];
  const colors = [0, 0, 0, 255, 255, 255];
  const images = Array.from({ length: frames }, () => frame).flat();
  return Uint8Array.from([
    ...Buffer.from('GIF89a', 'latin1'),
    ...screen,
    ...colors,
    ...images,
    0x3b,
  ]);
}

function webp(): Uint8Array {
  const payload = new Uint8Array(10);
  const chunk = concat([Buffer.from('VP8 ', 'latin1'), Uint8Array.from([10, 0, 0, 0]), payload]);
  const size = 4 + chunk.length;
  return concat([
    Buffer.from('RIFF', 'latin1'),
    Uint8Array.from([size & 0xff, (size >> 8) & 0xff, 0, 0]),
    Buffer.from('WEBP', 'latin1'),
    chunk,
  ]);
}

/**
 * Bytes of a test photo. `seed` varies the content (a changed photo has different bytes).
 * `oversize` is a PNG just over the 256 KB photo limit.
 */
export function testPhoto(kind: TestPhotoKind, seed = 0): Uint8Array {
  switch (kind) {
    case 'png':
      return png(64, false, seed);
    case 'jpeg':
      return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, seed & 0xff, 0xff, 0xd9]);
    case 'gif':
      return gif(1);
    case 'webp':
      return webp();
    case 'animated_gif':
      return gif(2);
    case 'animated_png':
      return png(64, true, seed);
    case 'oversize':
      return png(MAX_PHOTO_BYTES, false, seed);
    case 'not_image':
      return new Uint8Array(Buffer.from('<html>not a picture</html>', 'utf8'));
  }
}
