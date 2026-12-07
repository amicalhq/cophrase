// SPDX-License-Identifier: AGPL-3.0-only

// A minimal PNG encoder for the example blob route: an identicon (8x8 mirrored cells, 64x64
// pixels, RGB) derived from the SHA-256 of an id, so every id has a stable small image.
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** Encodes 8-bit RGB pixels (`width * height * 3` bytes) as a PNG. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  if (rgb.length !== width * height * 3) throw new RangeError('Pixel buffer size mismatch');
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // color type: truecolor
  header[10] = 0; // compression
  header[11] = 0; // filter
  header[12] = 0; // no interlace
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type: none
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const IDENTICON_SIZE = 64;
const CELLS = 8;

export function identiconPng(seed: string): Buffer {
  const hash = createHash('sha256').update(seed).digest();
  const foreground = [hash[0]! & 0x7f, hash[1]! & 0x7f, hash[2]! & 0x7f].map((v) => v + 48);
  const background = [244, 244, 245];
  const cell = IDENTICON_SIZE / CELLS;
  const pixels = new Uint8Array(IDENTICON_SIZE * IDENTICON_SIZE * 3);
  for (let row = 0; row < CELLS; row += 1) {
    for (let col = 0; col < CELLS / 2; col += 1) {
      const bit = row * (CELLS / 2) + col;
      const on = ((hash[3 + (bit >> 3)]! >> (bit & 7)) & 1) === 1;
      const color = on ? foreground : background;
      for (const c of [col, CELLS - 1 - col]) {
        for (let y = row * cell; y < (row + 1) * cell; y += 1) {
          for (let x = c * cell; x < (c + 1) * cell; x += 1) {
            pixels.set(color, (y * IDENTICON_SIZE + x) * 3);
          }
        }
      }
    }
  }
  return encodePng(IDENTICON_SIZE, IDENTICON_SIZE, pixels);
}
