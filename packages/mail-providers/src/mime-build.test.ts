// SPDX-License-Identifier: AGPL-3.0-only

import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { parseHeaderBlock, SendRefusedError, type OutgoingAttachment } from './adapter.ts';
import {
  HeaderValidationError,
  MAX_ICAL_EVENT_LENGTH,
  MAX_RECIPIENTS,
  buildMime,
  buildOutgoingMessage,
  collect,
  createMessageId,
  envelopeOf,
  isPlainAddress,
  rawForms,
  validateHeaders,
  validateOutgoing,
  type MimeParts,
} from './mime-build.ts';
import { parseMime } from './mime.ts';

function attachment(
  content: string | Uint8Array,
  extra: Partial<OutgoingAttachment> = {},
): OutgoingAttachment {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return {
    filename: 'notes.txt',
    mimeType: 'text/plain',
    size: bytes.byteLength,
    inline: false,
    contentId: null,
    open: () => Readable.from([bytes]),
    ...extra,
  };
}

function parts(extra: Partial<MimeParts> = {}): MimeParts {
  return {
    rfcMessageId: '<0192d3f0-aaaa-7bbb-8ccc-123456789abc@cophrase.test>',
    from: { name: 'Test User', email: 'user@cophrase.test' },
    replyTo: [],
    to: [{ name: 'Bob', email: 'bob@example.test' }],
    cc: [],
    bcc: [],
    subject: 'Hello',
    html: '<p>Hello <b>there</b></p>',
    text: 'Hello there',
    inReplyTo: null,
    references: [],
    attachments: [],
    date: new Date(Date.UTC(2026, 10, 4, 12, 0, 0)),
    ...extra,
  };
}

async function build(message: MimeParts, keepBcc: boolean): Promise<string> {
  return (await collect(buildMime(message, { keepBcc }))).toString('latin1');
}

function header(raw: string, name: string): string | undefined {
  return parseHeaderBlock(raw).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
}

/** Unicode line and paragraph separators, built so no raw separator sits in this source. */
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

const INJECTIONS = [
  'Hello\r\nBcc: attacker@evil.test',
  'Hello\nBcc: attacker@evil.test',
  'Hello\rBcc: attacker@evil.test',
  `Hello${LS}Bcc: attacker@evil.test`,
  `Hello${PS}Bcc: attacker@evil.test`,
  'Hello\u0000there',
  'Hello\u001bthere',
  'Hello\u007fthere',
];

describe('header validation', () => {
  it('refuses CR, LF and control characters in the subject, naming only the field', () => {
    for (const subject of INJECTIONS) {
      let error: unknown;
      try {
        validateHeaders(parts({ subject }));
      } catch (caught) {
        error = caught;
      }
      expect(error, JSON.stringify(subject)).toBeInstanceOf(HeaderValidationError);
      expect((error as HeaderValidationError).field).toBe('subject');
      expect((error as Error).message).not.toContain('attacker');
    }
  });

  it('refuses injection through display names, Message-IDs, references and parts', () => {
    const cases: Array<[Partial<MimeParts>, string]> = [
      [{ from: { name: 'Me\r\nBcc: x@evil.test', email: 'user@cophrase.test' } }, 'from.name'],
      [{ to: [{ name: 'Bob\nX-Evil: 1', email: 'bob@example.test' }] }, 'to[0].name'],
      [{ cc: [{ name: `Carol${LS}X-Evil: 1`, email: 'carol@example.test' }] }, 'cc[0].name'],
      [{ replyTo: [{ email: 'a@b.test\r\nBcc: x@evil.test' }] }, 'replyTo[0]'],
      [{ rfcMessageId: '<a@b>\r\nBcc: x@evil.test' }, 'messageId'],
      [{ rfcMessageId: 'no-brackets@example.test' }, 'messageId'],
      [{ rfcMessageId: '<a"b@example.test>' }, 'messageId'],
      [{ rfcMessageId: '<abc@[192.0.2.1]>' }, 'messageId'],
      [{ rfcMessageId: '<ü@example.test>' }, 'messageId'],
      [{ inReplyTo: '<ü@example.test>' }, 'inReplyTo'],
      [{ subject: `x ${'a'.repeat(901)}` }, 'subject'],
      [{ to: [{ name: 'b'.repeat(901), email: 'bob@example.test' }] }, 'to[0].name'],
      [{ inReplyTo: '<a@b> <c@d>' }, 'inReplyTo'],
      [{ references: ['<ok@example.test>', '<bad\n@example.test>'] }, 'references[1]'],
      [
        { attachments: [attachment('x', { filename: 'a\r\nContent-Type: text/html' })] },
        'attachments[0].filename',
      ],
      [{ attachments: [attachment('x', { filename: 'tab\there' })] }, 'attachments[0].filename'],
      [
        { attachments: [attachment('x', { mimeType: 'text/plain\r\nX: 1' })] },
        'attachments[0].mimeType',
      ],
      [
        { attachments: [attachment('x', { inline: true, contentId: 'a b@c' })] },
        'attachments[0].contentId',
      ],
      [
        { attachments: [attachment('x', { inline: true, contentId: null })] },
        'attachments[0].contentId',
      ],
    ];
    for (const [extra, field] of cases) {
      expect(() => validateHeaders(parts(extra)), field).toThrow(
        expect.objectContaining({ field }) as Error,
      );
    }
  });

  it('accepts one plain addr-spec per address and refuses anything else as invalid_recipient', () => {
    for (const ok of [
      'bob@example.test',
      "o'brien+tag@sub.example.org",
      'user@xn--bcher-kva.example',
      'user@bücher.example',
    ]) {
      expect(isPlainAddress(ok), ok).toBe(true);
    }
    for (const bad of [
      'bob',
      '@example.test',
      'bob@',
      'bob@example',
      'Bob <bob@example.test>',
      'a@example.test, b@example.test',
      'a@example.test;b@example.test',
      'group: a@example.test;',
      '"quoted local"@example.test',
      '<bob@example.test>',
      'bob@exa mple.test',
      'bob@-example.test',
      'bob..double@example.test',
      'bob@example.test\r\n',
      `${'a'.repeat(65)}@example.test`,
    ]) {
      expect(isPlainAddress(bad), bad).toBe(false);
      const refused = () => validateHeaders(parts({ cc: [{ email: bad }] }));
      expect(refused, bad).toThrow(SendRefusedError);
      expect(refused, bad).toThrow(
        expect.objectContaining({ reason: 'invalid_recipient' }) as Error,
      );
    }
    // A bad From is a header error, not a recipient problem.
    expect(() => validateHeaders(parts({ from: { email: 'not an address' } }))).toThrow(
      HeaderValidationError,
    );
  });

  it(`allows at most ${MAX_RECIPIENTS} recipients across To, Cc and Bcc`, () => {
    const many = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => ({ email: `${tag}${i}@example.test` }));
    expect(() =>
      validateHeaders(parts({ to: many(200, 't'), cc: many(200, 'c'), bcc: many(100, 'b') })),
    ).not.toThrow();
    expect(() =>
      validateHeaders(parts({ to: many(200, 't'), cc: many(200, 'c'), bcc: many(101, 'b') })),
    ).toThrow(expect.objectContaining({ reason: 'invalid_recipient' }) as Error);
  });

  it('lets a draft have no recipients but not a send', () => {
    const empty = parts({ to: [] });
    expect(() => validateHeaders(empty)).not.toThrow();
    expect(() => validateOutgoing(empty)).toThrow(
      expect.objectContaining({ reason: 'invalid_recipient' }) as Error,
    );
    expect(() =>
      validateOutgoing(parts({ to: [], bcc: [{ email: 'b@example.test' }] })),
    ).not.toThrow();
  });

  it('accepts strict Message-IDs and Content-IDs, and lenient foreign ones', () => {
    expect(() =>
      validateHeaders(
        parts({
          rfcMessageId: "<CA+a=b_c.d'e@mail.gmail.com>",
          // Other mailers' IDs (quotes, domain literals) still thread.
          inReplyTo: '<"odd"@[192.0.2.1]>',
          references: ['<"odd"@[192.0.2.1]>'],
          attachments: [attachment('x', { inline: true, contentId: 'img.1@cophrase.test' })],
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateHeaders(
        parts({ attachments: [attachment('x', { inline: true, contentId: 'ü@cophrase.test' })] }),
      ),
    ).toThrow(expect.objectContaining({ field: 'attachments[0].contentId' }) as Error);
  });

  it('refuses before producing a single byte', async () => {
    const stream = buildMime(parts({ subject: 'x\r\nBcc: e@evil.test' }), { keepBcc: true });
    await expect(collect(stream)).rejects.toBeInstanceOf(HeaderValidationError);
  });
});

describe('MIME builder', () => {
  it('gives every build of one message the same Date (the SMTP copy and the Sent append)', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-02T04:47:10Z'), toFake: ['Date'] });
    try {
      const forms = rawForms({ ...parts(), date: undefined });
      const sent = (await collect(forms.dropBcc())).toString('latin1');
      vi.setSystemTime(new Date('2026-12-02T04:47:13Z'));
      const appended = (await collect(forms.keepBcc())).toString('latin1');
      expect(header(sent, 'Date')).toBeDefined();
      expect(header(appended, 'Date')).toBe(header(sent, 'Date'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Bcc only in the keepBcc form; the envelope carries it either way', async () => {
    const message = parts({
      cc: [{ email: 'carol@example.test' }],
      bcc: [{ name: 'Hidden', email: 'hidden@example.test' }],
    });
    const withBcc = await build(message, true);
    const without = await build(message, false);
    expect(header(withBcc, 'Bcc')).toContain('hidden@example.test');
    expect(header(without, 'Bcc')).toBeUndefined();
    expect(without).not.toContain('hidden@example.test');
    // Everything else is the same message (boundaries aside).
    const strip = (raw: string) =>
      parseHeaderBlock(raw)
        .filter((h) => !['bcc', 'content-type'].includes(h.name.toLowerCase()))
        .map((h) => `${h.name}:${h.value}`);
    expect(strip(withBcc)).toEqual(strip(without));
    expect(envelopeOf(message)).toEqual({
      from: 'user@cophrase.test',
      to: ['bob@example.test', 'carol@example.test', 'hidden@example.test'],
    });
  });

  it('dedupes the envelope case-insensitively', () => {
    expect(
      envelopeOf(
        parts({ cc: [{ email: 'BOB@example.test' }], bcc: [{ email: 'bob@EXAMPLE.test' }] }),
      ).to,
    ).toEqual(['bob@example.test']);
  });

  it('writes threading headers, our Message-ID, no X-Mailer, and CRLF line ends', async () => {
    const raw = await build(
      parts({
        inReplyTo: '<parent@example.test>',
        references: ['<root@example.test>', '<parent@example.test>'],
      }),
      true,
    );
    expect(header(raw, 'Message-ID')).toBe('<0192d3f0-aaaa-7bbb-8ccc-123456789abc@cophrase.test>');
    expect(header(raw, 'In-Reply-To')).toBe('<parent@example.test>');
    expect(header(raw, 'References')).toBe('<root@example.test> <parent@example.test>');
    expect(header(raw, 'X-Mailer')).toBeUndefined();
    expect(header(raw, 'Date')).toBe('Wed, 04 Nov 2026 12:00:00 +0000');
    expect(raw.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });

  it('encodes non-ASCII subjects and names and keeps them readable after parsing', async () => {
    const raw = await build(
      parts({
        subject: 'Grüße — 見積もり',
        to: [{ name: 'Zoë "Z" Ångström', email: 'zoe@example.test' }],
      }),
      true,
    );
    expect(/^[\x20-\x7e\r\n\t]*$/.test(raw)).toBe(true);
    const parsed = await parseMime(raw);
    expect(parsed.subject).toBe('Grüße — 見積もり');
    expect(parsed.to).toEqual([{ name: 'Zoë "Z" Ångström', email: 'zoe@example.test' }]);
  });

  it('builds attachments, inline images by Content-ID, and both bodies', async () => {
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const binary = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) & 0xff);
    const raw = await build(
      parts({
        html: '<p>See <img src="cid:logo@cophrase.test"></p>',
        attachments: [
          attachment(binary, { filename: 'data.bin', mimeType: 'application/octet-stream' }),
          attachment(png, {
            filename: 'logo.png',
            mimeType: 'image/png',
            inline: true,
            contentId: 'logo@cophrase.test',
          }),
          attachment('résumé', { filename: 'Résumé 2026.txt', mimeType: 'text/plain' }),
        ],
      }),
      true,
    );
    const parsed = await parseMime(raw);
    expect(parsed.body.html).toContain('cid:logo@cophrase.test');
    expect(parsed.body.text).toBe('Hello there');
    const byName = new Map(parsed.attachments.map((a) => [a.filename, a]));
    expect(byName.get('data.bin')?.data).toEqual(binary);
    expect(byName.get('logo.png')).toMatchObject({ inline: true, contentId: 'logo@cophrase.test' });
    expect(byName.get('logo.png')?.data).toEqual(png);
    expect(new TextDecoder().decode(byName.get('Résumé 2026.txt')?.data)).toBe('résumé');
  });

  it('reads each attachment again on every build', async () => {
    let opened = 0;
    const counted: OutgoingAttachment = {
      ...attachment('again'),
      open: () => {
        opened += 1;
        return Readable.from([new TextEncoder().encode('again')]);
      },
    };
    const message = buildOutgoingMessage({
      ...parts({ attachments: [counted] }),
      kind: 'new',
      parent: null,
    });
    await collect(message.raw!.keepBcc());
    await collect(message.raw!.dropBcc());
    expect(opened).toBe(2);
  });

  it('never reads files or URLs named in the HTML', async () => {
    const raw = await build(
      parts({ html: '<img src="file:///etc/passwd"><img src="https://tracker.example/x.png">' }),
      true,
    );
    expect(raw).not.toContain('root:');
    const parsed = await parseMime(raw);
    expect(parsed.attachments).toEqual([]);
  });

  it('keeps every header line within 998 octets, encoding long subject tokens', async () => {
    const token = `https://example.test/${'x'.repeat(850)}`;
    const raw = await build(
      parts({
        subject: `See ${token} now`,
        to: [{ name: `Name ${'n'.repeat(850)}`, email: 'bob@example.test' }],
        references: [`<${'r'.repeat(800)}@example.test>`, '<b@example.test>'],
      }),
      true,
    );
    const head = raw.slice(0, raw.indexOf('\r\n\r\n'));
    for (const line of head.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
    expect(header(raw, 'Subject')).toMatch(/^=\?UTF-8\?Q\?/);
    expect((await parseMime(raw)).subject).toBe(`See ${token} now`);
  });

  it('sends multipart/* and message/* attachments as opaque bytes', async () => {
    const raw = await build(
      parts({
        attachments: [
          attachment('From: a@b\r\n\r\nhi', { filename: 'fwd.eml', mimeType: 'message/rfc822' }),
          attachment('--x\r\n', { filename: 'parts.bin', mimeType: 'multipart/mixed' }),
        ],
      }),
      true,
    );
    expect(raw).not.toMatch(/Content-Type: (message|multipart\/mixed); name/i);
    const parsed = await parseMime(raw);
    expect(parsed.attachments.map((a) => [a.filename, a.mimeType])).toEqual([
      ['fwd.eml', 'application/octet-stream'],
      ['parts.bin', 'application/octet-stream'],
    ]);
    expect(new TextDecoder().decode(parsed.attachments[0]!.data)).toBe('From: a@b\r\n\r\nhi');
  });

  it('structured messages carry no raw forms', () => {
    const message = buildOutgoingMessage(
      { ...parts(), kind: 'new', parent: null },
      { structured: true },
    );
    expect(message.raw).toBeNull();
  });
});

describe('iMIP part (icalEvent)', () => {
  const reply = (method = 'REPLY', extra = '') =>
    [
      'BEGIN:VCALENDAR',
      'PRODID:-//Example//Test//EN',
      'VERSION:2.0',
      `METHOD:${method}`,
      'BEGIN:VEVENT',
      'UID:event-1@example.test',
      'DTSTAMP:20261104T120000Z',
      'SEQUENCE:2',
      'ORGANIZER:mailto:ana@example.test',
      'ATTENDEE;PARTSTAT=ACCEPTED;CN=Zoë:mailto:user@cophrase.test',
      `SUMMARY:Café review${extra}`,
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');

  it('adds text/calendar as the last alternative with charset and method, and invite.ics', async () => {
    const content = reply();
    const raw = await build(parts({ icalEvent: { method: 'REPLY', content } }), true);
    expect(header(raw, 'content-type')).toMatch(/^multipart\/mixed/);
    const alternative = /Content-Type: multipart\/alternative;\s*boundary="([^"]+)"/.exec(raw);
    expect(alternative).not.toBeNull();
    const boundary = alternative![1]!;
    const section = raw.slice(raw.indexOf(`--${boundary}`), raw.indexOf(`--${boundary}--`));
    const types = [...section.matchAll(/^Content-Type: ([^\r\n]+)/gm)].map((m) => m[1]);
    expect(types).toEqual([
      'text/plain; charset=utf-8',
      'text/html; charset=utf-8',
      'text/calendar; charset=utf-8; method=REPLY',
    ]);
    expect(raw).toMatch(/Content-Type: application\/ics; name=invite\.ics/);
    // The attachment carries the calendar byte for byte (CRLF line ends, UTF-8).
    const base64 = /filename=invite\.ics\r\n[^\r]*\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/.exec(raw);
    expect(Buffer.from(base64![1]!.replace(/\s/g, ''), 'base64').toString('utf8')).toBe(content);
    const parsed = await parseMime(raw);
    // (The parser lists the text/calendar alternative as a part of its own as well.)
    expect(parsed.attachments.map((a) => a.filename)).toContain('invite.ics');
    expect(parsed.body.text).toBe('Hello there');
  });

  it('goes into both raw forms of an outgoing message', async () => {
    const message = buildOutgoingMessage({
      ...parts({ icalEvent: { method: 'REPLY', content: reply() } }),
      kind: 'reply',
      parent: null,
    } as never);
    const raw = message.raw!;
    for (const form of [() => raw.keepBcc(), () => raw.dropBcc()]) {
      const raw = (await collect(form())).toString('latin1');
      expect(raw).toContain('text/calendar; charset=utf-8; method=REPLY');
    }
  });

  it('refuses a part whose METHOD differs, a non-calendar, NUL or an oversized part', () => {
    const refuse = (icalEvent: MimeParts['icalEvent'], field: string) => {
      try {
        validateHeaders(parts({ icalEvent }));
        expect.unreachable('should refuse');
      } catch (error) {
        expect(error).toBeInstanceOf(HeaderValidationError);
        expect((error as HeaderValidationError).field).toBe(field);
      }
    };
    refuse({ method: 'REPLY', content: reply('REQUEST') }, 'icalEvent.content');
    refuse(
      { method: 'REPLY', content: reply().replace('METHOD:REPLY\r\n', '') },
      'icalEvent.content',
    );
    refuse({ method: 'REPLY', content: 'BEGIN:VCARD\r\nEND:VCARD\r\n' }, 'icalEvent.content');
    refuse({ method: 'REPLY', content: reply('REPLY', '\u0000') }, 'icalEvent.content');
    refuse(
      { method: 'REPLY', content: reply('REPLY', 'x'.repeat(MAX_ICAL_EVENT_LENGTH)) },
      'icalEvent.content',
    );
    refuse(
      { method: 'DECLINECOUNTER' as never, content: reply('DECLINECOUNTER') },
      'icalEvent.method',
    );
    // A leading byte-order mark is tolerated.
    expect(() =>
      validateHeaders(
        parts({ icalEvent: { method: 'REPLY', content: String.fromCharCode(0xfeff) + reply() } }),
      ),
    ).not.toThrow();
    // A folded METHOD line and a parameterized one are read as the method.
    expect(() =>
      validateHeaders(
        parts({
          icalEvent: {
            method: 'REPLY',
            content: reply().replace('METHOD:REPLY', 'METHOD:RE\r\n PLY'),
          },
        }),
      ),
    ).not.toThrow();
    // A METHOD inside a component is not the calendar's.
    refuse(
      {
        method: 'REPLY',
        content: reply().replace('METHOD:REPLY\r\n', '').replace('UID:', 'METHOD:REPLY\r\nUID:'),
      },
      'icalEvent.content',
    );
  });

  it('builds as before without one', async () => {
    const raw = await build(parts(), true);
    expect(raw).not.toContain('text/calendar');
    expect(raw).not.toContain('invite.ics');
  });
});

describe('Message-ID', () => {
  it('is <uuidv7@from-domain>, time-ordered and unique', () => {
    const a = createMessageId('User@Example.TEST', Date.UTC(2026, 0, 1));
    const b = createMessageId('user@example.test', Date.UTC(2026, 0, 2));
    expect(a).toMatch(
      /^<[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}@example\.test>$/,
    );
    expect(a < b).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, () => createMessageId('a@b.test'))).size).toBe(
      1000,
    );
  });

  it('uses the ASCII form of an internationalized domain', () => {
    expect(createMessageId('user@bücher.example')).toMatch(/@xn--bcher-kva\.example>$/);
  });

  it('refuses a From without a valid domain', () => {
    expect(() => createMessageId('user@localhost')).toThrow(HeaderValidationError);
    expect(() => createMessageId('nobody')).toThrow(HeaderValidationError);
  });
});
