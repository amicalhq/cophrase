// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { splitTrayItems } from './tray.tsx';

const items = (n: number, active = -1) =>
  Array.from({ length: n }, (_, i) => ({ id: `d${i}`, active: i === active }));
const ids = (list: { id: string }[]) => list.map((item) => item.id);

describe('splitTrayItems', () => {
  it('shows everything that fits', () => {
    expect(ids(splitTrayItems(items(3), 3).shown)).toEqual(['d0', 'd1', 'd2']);
  });

  it('leaves room for "+N", folds the oldest and keeps the order', () => {
    const { shown, hidden } = splitTrayItems(items(5), 3);
    expect(ids(shown)).toEqual(['d3', 'd4']);
    expect(ids(hidden)).toEqual(['d0', 'd1', 'd2']);
  });

  it('always shows the active item', () => {
    const { shown, hidden } = splitTrayItems(items(5, 0), 3);
    expect(ids(shown)).toEqual(['d0', 'd4']);
    expect(ids(hidden)).toEqual(['d1', 'd2', 'd3']);
  });

  it('puts everything behind "+N" when only it fits', () => {
    const { shown, hidden } = splitTrayItems(items(2, 1), 1);
    expect(shown).toEqual([]);
    expect(ids(hidden)).toEqual(['d0', 'd1']);
  });
});
