// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { decodeCursor, decodeUidSet, encodeCursor, encodeUidSet } from './cursor.ts';
import {
  decodeSnippet,
  exactBase64Size,
  parseHeaderFields,
  searchableMessageId,
} from './message.ts';

describe('exact base64 attachment sizes', () => {
  /** A part as an encoder writes it: base64 wrapped at `width` with `eol`, final break or not. */
  function encoded(size: number, width: number, eol: string, finalBreak: boolean): Buffer {
    const base64 = Buffer.alloc(size, 7).toString('base64');
    const lines = base64.match(new RegExp(`.{1,${width}}`, 'g')) ?? [];
    return Buffer.from(lines.join(eol) + (finalBreak ? eol : ''), 'latin1');
  }

  it('recovers the decoded size from the encoded size, first and last bytes', () => {
    for (const size of [1, 2, 3, 57, 58, 10_000, 10_001, 10_002, 65_536])
      for (const [width, eol, finalBreak] of [
        [76, '\r\n', true],
        [76, '\r\n', false],
        [64, '\r\n', true],
        [76, '\n', true],
        [1_000_000, '\r\n', false],
      ] as const) {
        const part = encoded(size, width, eol, finalBreak);
        expect(
          exactBase64Size(part.length, part.subarray(0, 1024), part.subarray(-8)),
          `${size} at ${width}`,
        ).toBe(size);
      }
  });

  it('gives no size when the head is too short to show the line length', () => {
    // Lines of 200 characters, a 160-byte head: not unwrapped base64, so no guess.
    const part = encoded(10_000, 200, '\r\n', true);
    expect(exactBase64Size(part.length, part.subarray(0, 160), part.subarray(-8))).toBeNull();
    expect(exactBase64Size(part.length, part.subarray(0, 1024), part.subarray(-8))).toBe(10_000);
  });
});
import { toSearchObject } from './search.ts';

describe('UID sets and cursors', () => {
  it('round-trips compressed UID sets', () => {
    expect(encodeUidSet([5, 1, 2, 3, 9, 10, 3])).toBe('1:3,5,9:10');
    expect(decodeUidSet('1:3,5,9:10')).toEqual([1, 2, 3, 5, 9, 10]);
    expect(encodeUidSet([])).toBe('');
    expect(() => decodeUidSet('1:*')).toThrow();
  });

  it('refuses UID sets that are out of range or too large to expand', () => {
    expect(() => decodeUidSet('1:4294967295')).toThrow();
    expect(() => decodeUidSet('5:9', 8)).toThrow();
    expect(() => decodeUidSet('0:3')).toThrow();
    const huge = Buffer.from(JSON.stringify({ u: '1:4000000000' })).toString('base64url');
    expect(decodeCursor(`9:4000000001:0:${huge}`)).toBeNull();
    const beyond = Buffer.from(JSON.stringify({ u: '1:20' })).toString('base64url');
    expect(decodeCursor(`9:12:0:${beyond}`)).toBeNull();
  });

  it('encodes the plain form and the fallback extension', () => {
    expect(encodeCursor({ uidValidity: '9', uidNext: 12, modseq: '0' })).toBe('9:12:0');
    const full = {
      uidValidity: '9',
      uidNext: 12,
      modseq: '0',
      uids: [1, 2, 7],
      unseen: [7],
      flagged: [],
    };
    expect(decodeCursor(encodeCursor(full))).toEqual(full);
    expect(decodeCursor('9:12')).toEqual({ uidValidity: '9', uidNext: 12, modseq: '0' });
    expect(decodeCursor('garbage')).toBeNull();
    expect(decodeCursor('9:12:0:%%%')).toBeNull();
  });
});

describe('message helpers', () => {
  it('parses folded threading headers', () => {
    const raw = Buffer.from(
      'Message-ID: <a@x>\r\nReferences: <r1@x>\r\n <r2@x>\r\nIn-Reply-To: <r2@x>\r\n\r\n',
    );
    expect(parseHeaderFields(raw)).toEqual({
      messageId: '<a@x>',
      inReplyTo: '<r2@x>',
      references: ['<r1@x>', '<r2@x>'],
    });
    expect(parseHeaderFields(Buffer.from('Message-ID: bare@x\r\n')).messageId).toBe('<bare@x>');
  });

  it('maps provider IDs back to searchable Message-IDs', () => {
    expect(searchableMessageId('<a@x>')).toBe('<a@x>');
    expect(searchableMessageId('<a@x>#0123abcd')).toBe('<a@x>');
    expect(searchableMessageId(`sha256:${'0'.repeat(64)}`)).toBeNull();
  });

  it('decodes truncated base64 and quoted-printable snippets', () => {
    const b64 = Buffer.from(
      Buffer.from('Grüße aus Berlin, wie geht es?').toString('base64').slice(0, 21),
    );
    expect(
      decodeSnippet(b64, { part: '1', encoding: 'base64', charset: 'utf-8', html: false }),
    ).toBe('Grüße aus Ber');
    const qp = Buffer.from('Caf=C3=A9 au lait=\r\n and more =C3');
    expect(
      decodeSnippet(qp, { part: '1', encoding: 'quoted-printable', charset: 'utf-8', html: false }),
    ).toBe('Café au lait and more');
    const html = Buffer.from('<style>p{}</style><p>Hello&nbsp;<b>world</b> &amp; co</p>');
    expect(decodeSnippet(html, { part: '1', encoding: '7bit', charset: 'utf-8', html: true })).toBe(
      'Hello world & co',
    );
    const references = Buffer.from('<p>a&#x110000;b&#xD800;c&#99999999;d&#x1F600;e&#65;&#x26;</p>');
    expect(
      decodeSnippet(references, { part: '1', encoding: '7bit', charset: 'utf-8', html: true }),
    ).toBe('a\ufffdb\ufffdc\ufffdd\u{1F600}eA&');
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    expect(
      decodeSnippet(latin, { part: '1', encoding: '8bit', charset: 'iso-8859-1', html: false }),
    ).toBe('café');
  });
});

describe('search terms', () => {
  it('maps operators and ANDs repeated keys through nesting', () => {
    expect(toSearchObject('')).toEqual({ all: true });
    expect(toSearchObject('from:alice is:unread')).toEqual({
      from: 'alice',
      or: [{ seen: false }],
    });
    expect(toSearchObject('budget "q3 plan" -subject:draft after:2026-01-02')).toEqual({
      text: 'budget',
      or: [
        {
          text: 'q3 plan',
          or: [{ not: { subject: 'draft' }, or: [{ since: new Date(Date.UTC(2026, 0, 2)) }] }],
        },
      ],
    });
    expect(toSearchObject('label:work')).toEqual({ text: 'label:work' });
  });
});
