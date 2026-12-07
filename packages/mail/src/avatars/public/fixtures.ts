// SPDX-License-Identifier: AGPL-3.0-only

// Image headers for tests: just enough of each container for the checks in image.ts (they read
// headers and chunk structure, never pixels, so the payloads are zeros and CRCs are not set).

function chunk(type: string, data: Uint8Array = new Uint8Array(0)): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  return out;
}

export function pngBytes(width: number, height: number, options: { animated?: boolean } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(options.animated ? [chunk('acTL', new Uint8Array(8))] : []),
    chunk('IDAT', new Uint8Array(16)),
    chunk('IEND'),
  ]);
}

export function jpegBytes(width: number, height: number) {
  const app0 = Buffer.from([
    0xff,
    0xe0,
    0x00,
    0x10,
    ...Buffer.from('JFIF\0'),
    1,
    1,
    0,
    0,
    1,
    0,
    1,
    0,
    0,
  ]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

export function gifBytes(width: number, height: number, frames = 1) {
  const header = Buffer.alloc(13);
  header.write('GIF89a', 0, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  const frame = () => {
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(width, 5);
    descriptor.writeUInt16LE(height, 7);
    // LZW minimum code size, one 2-byte sub-block, terminator.
    return Buffer.concat([descriptor, Buffer.from([2, 2, 0, 0, 0])]);
  };
  const control = Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);
  const parts: Buffer[] = [header];
  for (let i = 0; i < frames; i++) parts.push(control, frame());
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function webpChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, 'ascii');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

export function webpBytes(width: number, height: number, options: { animated?: boolean } = {}) {
  if (options.animated) {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x02;
    vp8x.writeUIntLE(width - 1, 4, 3);
    vp8x.writeUIntLE(height - 1, 7, 3);
    return riff([
      webpChunk('VP8X', vp8x),
      webpChunk('ANIM', Buffer.alloc(6)),
      webpChunk('ANMF', Buffer.alloc(16)),
    ]);
  }
  const vp8l = Buffer.alloc(5);
  vp8l[0] = 0x2f;
  vp8l.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 1);
  return riff([webpChunk('VP8L', Buffer.concat([vp8l, Buffer.alloc(8)]))]);
}

/** An ICO file holding `entries` (PNG bytes or anything else, e.g. a BMP stand-in). */
export function icoBytes(entries: Buffer[]) {
  const head = Buffer.alloc(6 + 16 * entries.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach((entry, i) => {
    const at = 6 + i * 16;
    head.writeUInt32LE(entry.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += entry.length;
  });
  return Buffer.concat([head, ...entries]);
}
