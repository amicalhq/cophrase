// SPDX-License-Identifier: AGPL-3.0-only

// The send path's HTML: the outgoing profile applied to the user's body (pasted HTML included),
// the signature and the quoted original, the quote assembly, and text/plain.
import type { StoredAttachment } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { createOutgoingSanitizer, createSanitizer } from '@cophrase/sanitize';
import { VECTORS, audit, buildCorpus } from '@cophrase/sanitize/testing';
import { describe, expect, it } from 'vitest';
import { sanitizerFrom } from '../options.ts';
import { forwardAttribution, replyAttribution } from './attribution.ts';
import {
  fillTemplateHtml,
  unsafeTemplateVariables,
  fillTemplateText,
  firstName,
  sanitizeImportedSignature,
} from './imported.ts';
import { localOrigins } from './body.ts';
import {
  assembleOutgoing,
  plainTextHtml,
  type AssembleInput,
  type QuoteInput,
} from './outgoing.ts';

const outgoing = createOutgoingSanitizer();
const API = 'https://mail.example.test';
const messageId = newId('msg');
const imageBlob = newId('blb');
const fileBlob = newId('blb');
const quotedPart = newId('att');

const own: StoredAttachment[] = [
  {
    blobId: imageBlob,
    filename: 'chart.png',
    mimeType: 'image/png',
    size: 10,
    inline: true,
    contentId: 'chart@draft',
  },
  {
    blobId: fileBlob,
    filename: 'notes.txt',
    mimeType: 'text/plain',
    size: 5,
    inline: false,
    contentId: null,
  },
];

const source = {
  from: { name: 'Alice Example', email: 'alice@example.com' },
  to: [{ email: 'me@example.test' }],
  cc: [],
  subject: 'Plans',
  date: new Date(Date.UTC(2026, 10, 2, 15, 4)),
};

function quote(overrides: Partial<QuoteInput> = {}): QuoteInput {
  return {
    kind: 'reply',
    mode: 'collapsed',
    attribution: replyAttribution(source, 'UTC'),
    messageId,
    original: { html: '<p>Original <img src="cid:logo@alice" alt="logo"></p>', text: 'Original' },
    inlineParts: [
      {
        attachmentId: quotedPart,
        contentId: 'logo@alice',
        filename: 'logo.png',
        mimeType: 'image/png',
        size: 3,
      },
    ],
    ...overrides,
  };
}

function build(input: Partial<AssembleInput> = {}) {
  return assembleOutgoing(outgoing, {
    body: { html: '<p>Hello</p>', text: 'Hello' },
    attachments: own,
    localOrigins: [API],
    ...input,
  });
}

const unsafe = (html: string) => audit(html).filter((f) => f.severity !== 'leak');
const LOCAL = /(cophrase|blob|attachment|file):|mail\.example\.test|localhost|127\.0\.0\.1|\/v1\//i;

describe('XSS corpus through the send path', () => {
  const newsletter = buildCorpus().find((e) => e.kind === 'newsletter')!.html;
  it.each(VECTORS)('$id pasted, quoted and in a signature', (vector) => {
    const payload = vector.html.replaceAll('__X__', 'parent.__hit()');
    const result = build({
      body: { html: `<p>Pasted:</p>${payload}`, text: 'x' },
      signature: { html: payload, attachments: [] },
      quote: quote({
        original: { html: newsletter.replace('</body>', `${payload}</body>`), text: null },
      }),
    });
    expect(unsafe(result.html)).toEqual([]);
    expect(result.html).not.toMatch(
      /<script|<style|<form|<iframe|<base|<meta|<svg|<math|\son\w+=/i,
    );
    expect(result.html).not.toMatch(LOCAL);
  });
});

describe('local and authenticated references in sent HTML', () => {
  const refs = [
    `cophrase://mail/blobs/${imageBlob}`,
    `${API}/v1/blobs/${imageBlob}`,
    `${API}/v1/uploads/upl_1/parts/0`,
    `HTTPS://MAIL.EXAMPLE.TEST./v1/mail/blobs/attachments/att_1`,
    'blob:https://app.example.test/7c1e',
    'attachment:att_1',
    'file:///Users/me/x.png',
    '/v1/mail/blobs/attachments/att_1',
    'http://127.0.0.1:3000/v1/x',
    `cophrase://mail/blobs/messages/${newId('msg')}/cid/other`,
    // The API reached under a name that is not in localOrigins: local by its path.
    `https://api-alias.example.org/v1/blobs/${imageBlob}`,
    'https://10.1.2.3:8443/v1/mail/blobs/attachments/att_1',
    'https://api-alias.example.org/v1/uploads/upl_1/parts/0',
  ];
  it.each(refs)('%s leaves only as a cid: of an attached part, or not at all', (url) => {
    const html = `<p><img src="${url}"><a href="${url}">l</a><span style="background:url('${url}')">s</span></p><table background="${url}"><tr><td>x</td></tr></table>`;
    const result = build({
      body: { html, text: '' },
      signature: { html, attachments: [] },
      quote: quote({ original: { html, text: null } }),
    });
    expect(result.html).not.toMatch(LOCAL);
    for (const m of result.html.matchAll(/cid:([^"')\s]+)/g)) {
      expect(['chart@draft', 'logo@alice']).toContain(m[1]);
    }
  });

  it('maps a draft image (by blob id, either URL form) to its inline part', () => {
    const r = build({
      body: {
        html: `<p><img src="cophrase://mail/blobs/${imageBlob}"><img src="${API}/v1/blobs/${imageBlob}?v=1"></p>`,
        text: '',
      },
    });
    expect(r.html.match(/src="cid:chart@draft"/g)).toHaveLength(2);
    expect(r.inline.map((a) => a.blobId)).toEqual([imageBlob]);
    expect(r.quotedParts).toEqual([]);
  });

  it('drops a non-inline attachment referenced as an image and unreferenced inline parts stay out', () => {
    const r = build({ body: { html: `<img src="cophrase://mail/blobs/${fileBlob}">`, text: '' } });
    expect(r.html).not.toContain('cid:');
    expect(r.inline).toEqual([]);
    expect(r.dropped).toBeGreaterThan(0);
  });
});

describe('quote assembly', () => {
  it('appends "On …, … wrote:" and the original in a blockquote, re-attaching its inline parts', () => {
    const r = build({ quote: quote() });
    expect(r.html).toContain(
      'On Mon, Nov 2, 2026 at 3:04 PM UTC, Alice Example &lt;alice@example.com&gt; wrote:',
    );
    expect(r.html).toMatch(
      /<blockquote class="gmail_quote" style="[^"]*"><p>Original <img src="cid:logo@alice"/,
    );
    expect(r.quotedParts).toEqual([
      expect.objectContaining({ attachmentId: quotedPart, messageId, sentContentId: 'logo@alice' }),
    ]);
    expect(r.text).toBe(
      'Hello\n\nOn Mon, Nov 2, 2026 at 3:04 PM UTC, Alice Example <alice@example.com> wrote:\n> Original [logo]',
    );
  });

  it('omitted mode sends no quote and no quoted parts', () => {
    const r = build({ quote: quote({ mode: 'omitted' }) });
    expect(r.html).not.toContain('Original');
    expect(r.html).not.toContain('blockquote');
    expect(r.quotedParts).toEqual([]);
  });

  it('renames a quoted part whose Content-ID clashes with the draft', () => {
    const r = build({
      body: { html: '<p><img src="cid:chart@draft"></p>', text: '' },
      quote: quote({
        original: { html: '<img src="cid:chart@draft">', text: null },
        inlineParts: [
          {
            attachmentId: quotedPart,
            contentId: 'chart@draft',
            filename: 'c.png',
            mimeType: 'image/png',
            size: 1,
          },
        ],
      }),
    });
    const [part] = r.quotedParts;
    expect(part!.sentContentId).not.toBe('chart@draft');
    expect(r.html).toContain(`src="cid:${part!.sentContentId}"`);
    expect(r.html).toContain('src="cid:chart@draft"');
    expect(r.inline.map((a) => a.contentId)).toEqual(['chart@draft']);
  });

  it('maps reader blob URLs of the quoted message ("Edit quoted text") to its parts', () => {
    const r = build({
      body: {
        html: `<p>edited</p><img src="cophrase://mail/blobs/messages/${messageId}/cid/logo%40alice"><img src="${API}/v1/mail/blobs/attachments/${quotedPart}">`,
        text: '',
      },
      quote: quote({ mode: 'omitted' }),
    });
    // Omitted: the quote's parts are not available to edited text either.
    expect(r.html).not.toContain('cid:');
    const kept = build({
      body: {
        html: `<p>edited</p><img src="cophrase://mail/blobs/messages/${messageId}/cid/logo%40alice">`,
        text: '',
      },
      quote: quote(),
    });
    expect(kept.html).toContain('<p>edited</p><img src="cid:logo@alice">');
    expect(kept.quotedParts).toHaveLength(1);
  });

  it('keeps remote images in quotes as sent', () => {
    const r = build({
      quote: quote({
        original: { html: '<img src="http://news.example.com/a.png?u=1">', text: null },
      }),
    });
    expect(r.html).toContain('src="http://news.example.com/a.png?u=1"');
  });

  it('builds a forward with the header block and no blockquote', () => {
    const r = build({
      quote: quote({ kind: 'forward', attribution: forwardAttribution(source, 'UTC') }),
    });
    expect(r.text).toContain(
      '---------- Forwarded message ---------\nFrom: Alice Example <alice@example.com>',
    );
    expect(r.text).toContain('Subject: Plans\nTo: me@example.test');
    expect(r.html).not.toContain('<blockquote');
  });

  it('a forward uses the owned copy of an original part with the same Content-ID', () => {
    const copy: StoredAttachment = {
      blobId: newId('blb'),
      filename: 'logo.png',
      mimeType: 'image/png',
      size: 3,
      inline: true,
      contentId: 'logo@alice',
    };
    const r = build({
      attachments: [...own, copy],
      quote: quote({ kind: 'forward', attribution: forwardAttribution(source, 'UTC') }),
    });
    expect(r.quotedParts).toEqual([]);
    expect(r.inline.map((a) => a.blobId)).toEqual([copy.blobId]);
  });

  it('falls back to the text of an original without HTML, escaped', () => {
    const r = build({ quote: quote({ original: { html: null, text: 'a <b>\r\nBcc: x' } }) });
    expect(r.html).toContain('a &lt;b&gt;<br>Bcc: x');
    expect(r.text).toContain('> a <b>\n> Bcc: x');
  });

  it('plain text as HTML keeps tabs and breaks on Unicode line separators', () => {
    const separators = String.fromCharCode(0x2028) + 'p' + String.fromCharCode(0x2029) + 'q';
    expect(plainTextHtml(`a\tb\u0000\u0007${separators}`)).toBe('a\tb<br>p<br>q');
  });

  it('maps a draft image served under another API name by its blob id', () => {
    const r = build({
      body: { html: `<img src="https://api-alias.example.org/v1/blobs/${imageBlob}">`, text: '' },
    });
    expect(r.html).toBe('<img src="cid:chart@draft">');
  });

  it('localOrigins merges the configured origins with the blobUrl origin', () => {
    expect(
      localOrigins({
        localOrigins: ['https://app.example.org/', 'http://localhost:5173', 'not a url'],
        blobUrl: (path) => `https://api.example.org${path}`,
      }),
    ).toEqual(['https://app.example.org', 'http://localhost:5173', 'https://api.example.org']);
    expect(localOrigins({ blobUrl: (path) => `cophrase://${path}` })).toEqual([]);
  });

  it('escapes sender-controlled names and subjects in attributions', () => {
    const hostile = {
      ...source,
      from: { name: '<img src=x onerror=alert(1)>\r\nBcc: evil@x.test', email: 'a@b.test' },
      subject: 'Hi\r\nBcc: evil@x.test',
    };
    const r = build({
      quote: quote({ kind: 'forward', attribution: forwardAttribution(hostile, 'UTC') }),
    });
    expect(unsafe(r.html)).toEqual([]);
    expect(r.html).not.toContain('<img src=x');
    expect(r.text).toContain('From: <img src=x onerror=alert(1)> Bcc: evil@x.test <a@b.test>');
    expect(r.text).toContain('Subject: Hi Bcc: evil@x.test');
    // eslint-disable-next-line no-control-regex -- control characters are what is checked
    expect(r.text).not.toMatch(/[\r\u0000-\u0009\u000b-\u001f]/);
  });

  it('formats dates in the given zone', () => {
    expect(replyAttribution(source, 'America/New_York').text).toBe(
      'On Mon, Nov 2, 2026 at 10:04 AM, Alice Example <alice@example.com> wrote:',
    );
    expect(replyAttribution(source, 'Not/AZone').text).toContain('3:04 PM UTC');
  });

  it('puts the signature between the body and the quote', () => {
    const r = build({
      signature: { html: '<p>-- Me</p>', attachments: [] },
      quote: quote(),
    });
    expect(r.text.indexOf('-- Me')).toBeGreaterThan(r.text.indexOf('Hello'));
    expect(r.text.indexOf('-- Me')).toBeLessThan(r.text.indexOf('wrote:'));
  });

  it('refuses when the whole is over the caps, and falls back to text for a refused body', () => {
    const deep = '<div>'.repeat(300);
    const r = build({ body: { html: deep, text: 'plain body' } });
    expect(r.html).toContain('plain body');
    expect(() =>
      assembleOutgoing(
        { sanitize: () => ({ ok: false, reason: 'too-large' }) },
        { body: { html: 'x', text: 'x' }, attachments: [], localOrigins: [] },
      ),
    ).toThrow(/refused/);
  });
});

describe('imported signatures and template values', () => {
  const incoming = sanitizerFrom(createSanitizer({ policyVersion: '1' }));

  it('passes a provider signature through the reader sanitizer before storage', () => {
    for (const vector of VECTORS) {
      const stored = sanitizeImportedSignature(incoming, vector.html.replaceAll('__X__', 'x()'));
      expect(unsafe(stored)).toEqual([]);
    }
    const kept = sanitizeImportedSignature(
      incoming,
      '<div><img src="https://lh3.example.com/logo.png"> <b>Me</b> <img src="cid:x"></div>',
    );
    expect(kept).toContain('src="https://lh3.example.com/logo.png"');
    expect(kept).not.toContain('cid:');
  });

  it('never stores unsanitized HTML', () => {
    expect(sanitizeImportedSignature(undefined, '<p>x</p>')).toBe('');
  });

  it('escapes variable values and reports unresolved ones', () => {
    const r = fillTemplateHtml(
      '<p title="{{recipient.name}}">Hi {{recipient.first_name}}, {{ sender.first_name }} {{other}}</p>',
      {
        'recipient.name': '"><script>alert(1)</script>',
        'recipient.first_name': '<b>Ada</b>',
        'sender.first_name': null,
      },
    );
    expect(r.html).toBe(
      '<p title="{{recipient.name}}">Hi &lt;b&gt;Ada&lt;/b&gt;, {{ sender.first_name }} {{other}}</p>',
    );
    expect(r.unresolved).toEqual(['recipient.name', 'sender.first_name', 'other']);
    const out = build({ body: { html: r.html, text: '' } }).html;
    expect(unsafe(out)).toEqual([]);
    expect(out).not.toContain('<script');
  });

  it('substitutes only in element text, never in tags or attribute values', () => {
    const values = { 'recipient.name': 'x onmouseover=alert(1)', 'recipient.first_name': 'Ada' };
    const r = fillTemplateHtml(
      `<a href='mailto:{{recipient.first_name}}@x.test' title="a > b" {{recipient.name}}>a < b {{recipient.first_name}}</a>` +
        `<img alt={{recipient.name}}><!-- {{recipient.first_name}} --><p data-x="1">{{recipient.name}}</p>`,
      values,
    );
    expect(r.html).toBe(
      `<a href='mailto:{{recipient.first_name}}@x.test' title="a > b" {{recipient.name}}>a < b Ada</a>` +
        `<img alt={{recipient.name}}><!-- {{recipient.first_name}} --><p data-x="1">x onmouseover=alert(1)</p>`,
    );
    // Variables outside element text block sending.
    expect(r.unresolved).toEqual(['recipient.first_name', 'recipient.name']);
    expect(
      unsafeTemplateVariables(`<a href="{{recipient.name}}">{{sender.first_name}}</a>`),
    ).toEqual(['recipient.name']);
    // The value is text in <p>, never an attribute.
    expect(r.html).not.toMatch(/<[^>]*\sonmouseover=/);
  });

  it('keeps subjects on one line', () => {
    expect(
      fillTemplateText('Re: {{recipient.name}}', { 'recipient.name': 'Ada\r\nBcc: x@y' }),
    ).toEqual({
      text: 'Re: Ada Bcc: x@y',
      unresolved: [],
    });
  });

  it('takes first names from display names', () => {
    expect(firstName('Ada Lovelace')).toBe('Ada');
    expect(firstName('Lovelace, Ada')).toBe('Ada');
    expect(firstName('"Ada"')).toBe('Ada');
    expect(firstName('ada@example.com')).toBeNull();
    expect(firstName('')).toBeNull();
  });
});
