// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { historyKey, nextReach } from './window-history.ts';

const key = (
  k: string,
  mods: Partial<Record<'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey', boolean>> = {},
) => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe('historyKey', () => {
  it('reads ⌘[ and ⌘] on macOS', () => {
    expect(historyKey(key('[', { metaKey: true }), true)).toBe(-1);
    expect(historyKey(key(']', { metaKey: true }), true)).toBe(1);
    expect(historyKey(key('[', { ctrlKey: true }), true)).toBe(0);
    expect(historyKey(key('ArrowLeft', { altKey: true }), true)).toBe(0);
  });

  it('reads Alt+Left and Alt+Right elsewhere', () => {
    expect(historyKey(key('ArrowLeft', { altKey: true }), false)).toBe(-1);
    expect(historyKey(key('ArrowRight', { altKey: true }), false)).toBe(1);
    expect(historyKey(key('ArrowLeft', { altKey: true, shiftKey: true }), false)).toBe(0);
    expect(historyKey(key('[', { metaKey: true }), false)).toBe(0);
  });
});

describe('nextReach', () => {
  it('keeps the pages ahead after going back, and drops them on a new page', () => {
    let reach = { index: 0, top: 0 };
    reach = nextReach(reach, 'PUSH', 1);
    reach = nextReach(reach, 'PUSH', 2);
    reach = nextReach(reach, 'BACK', 1);
    expect(reach).toEqual({ index: 1, top: 2 });
    reach = nextReach(reach, 'REPLACE', 1);
    expect(reach).toEqual({ index: 1, top: 2 });
    reach = nextReach(reach, 'PUSH', 2);
    expect(reach).toEqual({ index: 2, top: 2 });
  });
});
