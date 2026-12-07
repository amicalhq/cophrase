// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { oklchToHex } from './hex.ts';

describe('oklchToHex', () => {
  it('converts white, black and a gray', () => {
    expect(oklchToHex('oklch(1 0 0)')).toBe('#ffffff');
    expect(oklchToHex('oklch(0 0 0)')).toBe('#000000');
    expect(oklchToHex('oklch(0.5 0 0)')).toBe('#636363');
  });

  it('ignores alpha and rejects other formats', () => {
    expect(oklchToHex('oklch(1 0 0 / 0.5)')).toBe('#ffffff');
    expect(() => oklchToHex('#fff')).toThrow(/oklch/);
  });
});
