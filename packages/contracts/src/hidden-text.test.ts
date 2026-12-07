// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { hasHiddenText, replaceHiddenText } from './ai.ts';

describe('hasHiddenText', () => {
  it.each([
    ['variation selector supplement', 'a\u{E0100}b'],
    ['variation selector 2', 'a︁b'],
    ['hangul filler', 'aㅤb'],
    ['halfwidth hangul filler', 'aﾠb'],
    ['hangul choseong filler', 'aᅟb'],
    ['braille blank', 'a⠀b'],
    ['lone emoji presentation selector', 'a️b'],
    ['zero width space', 'a​b'],
    ['tag character', 'a\u{E0041}b'],
  ])('refuses %s', (_, text) => {
    expect(hasHiddenText(text)).toBe(true);
  });

  it.each([
    ['plain text', 'Weekly digest'],
    ['emoji with presentation selector', 'Heart ❤️'],
    ['simple emoji', 'Party \u{1F389}'],
    ['CJK', '会议准备'],
    ['Arabic', 'ملخص'],
    ['Devanagari', 'सारांश'],
  ])('accepts %s', (_, text) => {
    expect(hasHiddenText(text)).toBe(false);
  });

  it('keeps newline and tab when whitespace is allowed', () => {
    expect(hasHiddenText('a\nb\tc', true)).toBe(false);
    expect(hasHiddenText('a\nb', false)).toBe(true);
  });

  it('replaces hidden characters', () => {
    expect(replaceHiddenText('aㅤb​c', '?')).toBe('a?b?c');
  });
});
