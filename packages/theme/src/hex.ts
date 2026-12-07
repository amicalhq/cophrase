// SPDX-License-Identifier: AGPL-3.0-only

import { parseOklch } from './contrast.ts';

const byte = (c: number) =>
  Math.round(c * 255)
    .toString(16)
    .padStart(2, '0');

/**
 * An opaque `oklch()` theme color as `#rrggbb`, for places that take only sRGB hex: native
 * window backgrounds and the `theme-color` meta tag. Alpha is ignored.
 */
export function oklchToHex(color: string): string {
  const [r, g, b] = parseOklch(color);
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}
