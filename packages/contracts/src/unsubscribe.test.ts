// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { UnsubscribeResult } from './mail.ts';

describe('unsubscribe URL contracts', () => {
  it('accepts an https URL whose host matches', () => {
    const ok = {
      method: 'browser',
      url: 'https://news.example.com/u?id=1',
      host: 'news.example.com',
    };
    expect(UnsubscribeResult.safeParse(ok).success).toBe(true);
  });

  it.each([
    ['http', { url: 'http://news.example.com/u', host: 'news.example.com' }],
    ['javascript', { url: 'javascript:alert(1)', host: 'x' }],
    ['ip literal', { url: 'https://127.0.0.1/u', host: '127.0.0.1' }],
    ['host mismatch', { url: 'https://evil.example/u', host: 'news.example.com' }],
  ])('rejects %s', (_name, v) => {
    expect(UnsubscribeResult.safeParse({ method: 'browser', ...v }).success).toBe(false);
  });
});
