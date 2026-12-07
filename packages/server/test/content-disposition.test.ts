// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { contentDisposition } from '../src/server.ts';

describe('contentDisposition', () => {
  it('sends an ASCII fallback and the UTF-8 name', () => {
    expect(contentDisposition({ type: 'attachment', filename: 'Résumé 2026.pdf' })).toBe(
      `attachment; filename="R_sum_ 2026.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%202026.pdf`,
    );
  });

  it('strips header-splitting and path characters', () => {
    const value = contentDisposition({
      type: 'attachment',
      filename: '..\\a"b/c\r\nX-Evil: 1.txt',
    });
    expect(value).not.toMatch(/[\r\n]/);
    expect(value).toContain('filename="..abcX-Evil: 1.txt"');
  });

  it('falls back to the bare type without a usable name', () => {
    expect(contentDisposition({ type: 'inline', filename: '\u0000"' })).toBe('inline');
    expect(contentDisposition({ type: 'attachment' })).toBe('attachment');
  });
});

describe('contentDisposition hostile names', () => {
  it('does not throw on a lone surrogate or split a pair when truncating', () => {
    expect(() =>
      contentDisposition({ type: 'attachment', filename: 'a\uD800b.pdf' }),
    ).not.toThrow();
    const long = contentDisposition({ type: 'attachment', filename: 'x'.repeat(254) + '😀😀' });
    expect(long).toContain(`${'x'.repeat(254)}%F0%9F%98%80`);
    expect(long).not.toContain('%EF%BF%BD');
  });

  it('strips bidi overrides and C1 controls', () => {
    const value = contentDisposition({ type: 'attachment', filename: 'invoice‮fdp.exe\u0085' });
    expect(value).toBe(`attachment; filename="invoicefdp.exe"; filename*=UTF-8''invoicefdp.exe`);
  });
});
