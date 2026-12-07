// SPDX-License-Identifier: AGPL-3.0-only

import { hexToOklch } from '@cophrase/theme';
import { describe, expect, it } from 'vitest';
import { displayColor, normalizeColorInput } from './theme-pickers.tsx';

describe('displayColor', () => {
  it('shows an opaque sRGB color as uppercase hex', () => {
    const value = hexToOklch('#5b5bd6')!;
    expect(displayColor(value)).toBe('#5B5BD6');
  });

  it('keeps oklch for a color with alpha or outside sRGB', () => {
    expect(displayColor('oklch(0.5 0.1 200 / 0.5)')).toBe('oklch(0.5 0.1 200 / 0.5)');
    expect(displayColor('oklch(0.6 0.4 150)')).toBe('oklch(0.6 0.4 150)');
  });

  it('leaves unreadable text alone', () => {
    expect(displayColor('nope')).toBe('nope');
  });

  it('still accepts typed hex and oklch', () => {
    expect(normalizeColorInput('#5B5BD6')).toBe(hexToOklch('#5b5bd6'));
    expect(normalizeColorInput('oklch(0.55   0.2 30)')).toBe('oklch(0.55 0.2 30)');
  });
});
