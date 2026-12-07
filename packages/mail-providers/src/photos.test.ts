// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { testPhoto } from './photo-fixtures.ts';
import { MAX_PHOTO_BYTES, decodeCursor, encodeCursor, readPhoto, sniffPhoto } from './photos.ts';

function animatedWebp(): Uint8Array {
  // A `VP8X` chunk of 10 bytes whose flags byte has the animation bit set.
  const flags = [0x02, ...new Array<number>(9).fill(0)];
  const vp8x = [...Buffer.from('VP8X', 'latin1'), 10, 0, 0, 0, ...flags];
  const size = [4 + vp8x.length, 0, 0, 0];
  return Uint8Array.from([
    ...Buffer.from('RIFF', 'latin1'),
    ...size,
    ...Buffer.from('WEBP', 'latin1'),
    ...vp8x,
  ]);
}

describe('contact photo checks', () => {
  it('sniffs static images by their bytes', () => {
    expect(sniffPhoto(testPhoto('png'))).toBe('image/png');
    expect(sniffPhoto(testPhoto('jpeg'))).toBe('image/jpeg');
    expect(sniffPhoto(testPhoto('gif'))).toBe('image/gif');
    expect(sniffPhoto(testPhoto('webp'))).toBe('image/webp');
  });

  it('refuses animations, truncated files and anything else', () => {
    expect(sniffPhoto(testPhoto('animated_gif'))).toBeNull();
    expect(sniffPhoto(testPhoto('animated_png'))).toBeNull();
    expect(sniffPhoto(animatedWebp())).toBeNull();
    expect(sniffPhoto(testPhoto('gif').subarray(0, 20))).toBeNull();
    expect(sniffPhoto(testPhoto('not_image'))).toBeNull();
    expect(sniffPhoto(new Uint8Array())).toBeNull();
  });

  it('refuses a body over the limit, declared or not', async () => {
    const big = testPhoto('oversize');
    expect(big.byteLength).toBeGreaterThan(MAX_PHOTO_BYTES);
    expect(await readPhoto(new Response(big.slice().buffer))).toBeNull();
    const undeclared = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(big);
          controller.close();
        },
      }),
    );
    expect(await readPhoto(undeclared)).toBeNull();
    expect((await readPhoto(new Response(testPhoto('png').slice().buffer)))?.mimeType).toBe(
      'image/png',
    );
  });

  it('round-trips cursors and refuses foreign ones as expired', () => {
    const valid = (v: unknown): v is { v: 1 } => (v as { v?: unknown })?.v === 1;
    expect(decodeCursor(encodeCursor({ v: 1 }), valid)).toEqual({ v: 1 });
    expect(() => decodeCursor(encodeCursor({ v: 2 }), valid)).toThrow(
      expect.objectContaining({ code: 'cursor_expired' }),
    );
    expect(() => decodeCursor('%%%', valid)).toThrow(
      expect.objectContaining({ code: 'cursor_expired' }),
    );
  });
});
