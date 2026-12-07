// SPDX-License-Identifier: AGPL-3.0-only

import { contrastRatio, defaultTheme, THEME_MODES } from '@cophrase/theme';
import { describe, expect, it } from 'vitest';
import { MAILBOX_COLORS } from './mail-misc.tsx';

/** `#rrggbb` as an equivalent `oklch()` string, so the theme's contrast helper applies. */
function hexToOklch(hex: string): string {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [1, 3, 5].map((i) => lin(Number.parseInt(hex.slice(i, i + 2), 16))) as [
    number,
    number,
    number,
  ];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  const H = ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
  return `oklch(${L.toFixed(5)} ${C.toFixed(5)} ${H.toFixed(3)})`;
}

describe('mailbox colors', () => {
  it('converts hex faithfully', () => {
    expect(contrastRatio(hexToOklch('#000000'), hexToOklch('#ffffff'))).toBeCloseTo(21, 0);
  });

  for (const mode of THEME_MODES) {
    const c = defaultTheme.colors[mode];
    for (const { value, name } of MAILBOX_COLORS) {
      it(`${mode}: ${name} dot has 3:1 against the app and sidebar surfaces`, () => {
        expect(contrastRatio(hexToOklch(value), c.surfaceApp)).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(hexToOklch(value), c.surfaceSidebar)).toBeGreaterThanOrEqual(3);
        expect(
          contrastRatio(hexToOklch(value), c.surfaceSidebar, c.surfaceSelected),
        ).toBeGreaterThanOrEqual(3);
      });
    }
  }
});
