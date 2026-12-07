// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { captureHeaders, parseHeaderBlock } from './adapter.ts';

describe('header capture', () => {
  it('parses a raw header block in order, unfolding continuation lines', () => {
    const raw =
      'Authentication-Results: mx.google.com;\r\n\tdkim=pass header.d=a.example\r\n' +
      'DKIM-Signature: v=1; d=a.example;\r\n h=from:list-unsubscribe\r\n' +
      'From: A <a@a.example>\r\n' +
      'Authentication-Results: lower.example; dkim=fail\r\n' +
      'List-Unsubscribe: <https://a.example/u>\r\n\r\nbody: not a header\r\n';
    const headers = parseHeaderBlock(raw);
    expect(headers.map((h) => h.name)).toEqual([
      'Authentication-Results',
      'DKIM-Signature',
      'From',
      'Authentication-Results',
      'List-Unsubscribe',
    ]);
    expect(headers[0]!.value).toBe('mx.google.com; dkim=pass header.d=a.example');
    expect(captureHeaders(headers).map((h) => h.name)).toEqual([
      'Authentication-Results',
      'DKIM-Signature',
      'Authentication-Results',
      'List-Unsubscribe',
    ]);
  });
});
