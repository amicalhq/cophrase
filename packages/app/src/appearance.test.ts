// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { toSettingDensity, toThemeDensity } from './appearance.tsx';

describe('appearance density mapping', () => {
  it('stores the theme density names as they are', () => {
    for (const d of ['compact', 'default'] as const) {
      expect(toThemeDensity(d)).toBe(d);
      expect(toSettingDensity(d)).toBe(d);
    }
  });
});
