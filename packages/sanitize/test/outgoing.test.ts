// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import { buildCorpus } from './corpus.ts';
import { audit } from './oracle.ts';
import { VECTORS } from './vectors.ts';
import {
  OUTGOING_MAX_INPUT_CHARS,
  cleanText,
  createOutgoingSanitizer,
  escapeHtml,
  textToHtml,
  type LocalRef,
  type OutgoingSanitizeOptions,
} from '../src/index.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env['TIMING_SCALE']) || 1;

const outgoing = createOutgoingSanitizer();
const API = 'https://mail.example.test';
const none: OutgoingSanitizeOptions = { resolveLocal: () => null, localOrigins: [API] };

function run(html: string, options: OutgoingSanitizeOptions = none) {
  const r = outgoing.sanitize(html, options);
  if (!r.ok) throw new Error(`unexpected refusal: ${r.reason}`);
  return r;
}

/** Remote images are intended in sent mail; everything else the oracle finds is not. */
const unsafe = (html: string) => audit(html).filter((f) => f.severity !== 'leak');

/** Any local or authenticated reference left in an attribute or CSS. */
const LOCAL =
  /(cophrase|blob|attachment|file):|mail\.example\.test|localhost|127\.0\.0\.1|\[::1\]/i;
function localAttributes(html: string): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(/\s([a-z:-]+)="([^"]*)"/gi)) {
    if (LOCAL.test(m[2]!)) found.push(`${m[1]}=${m[2]}`);
  }
  return found;
}

describe('outgoing: XSS vectors', () => {
  const newsletter = buildCorpus().find((e) => e.kind === 'newsletter')!.html;
  describe.each(VECTORS)('$group / $id', (vector) => {
    const payload = vector.html.replaceAll('__X__', 'parent.__hit()');
    it('alone, embedded in an email, and sanitized twice', () => {
      const once = run(payload).html;
      expect(unsafe(once)).toEqual([]);
      expect(unsafe(run(newsletter.replace('</body>', `${payload}</body>`)).html)).toEqual([]);
      expect(unsafe(run(once).html)).toEqual([]);
      expect(once).not.toMatch(/<style|<script|<form|<iframe|<base|<meta|<link|\son\w+=/i);
    });
  });
});

describe('outgoing: removed constructs', () => {
  it('drops scripts, handlers, forms, frames, base, meta, link and style blocks', () => {
    const out = run(
      `<head><base href="https://x.test/"><meta http-equiv="refresh" content="0;url=https://x.test"><link rel=stylesheet href="https://x.test/s.css"><style>p{color:red}</style></head>` +
        `<body onload="x()"><p onclick="x()">hi</p><script>x()</script><form action="https://x.test"><input name=a><button>b</button></form><iframe src="https://x.test"></iframe></body>`,
    ).html;
    // The button's label stays as text (forbidden elements keep their text content).
    expect(out).toBe('<p>hi</p>b');
  });

  it('drops javascript:, vbscript: and data: links and data: images', () => {
    const out = run(
      `<a href="javascript:x()">a</a><a href=" jav&#x09;ascript:x()">b</a><a href="vbscript:x">c</a><a href="data:text/html,x">d</a><img src="data:image/png;base64,iVBORw0KGgo=">`,
    ).html;
    expect(out).not.toMatch(/href|src/);
  });

  it('keeps ordinary formatting and inline styles', () => {
    const out = run(
      `<p style="color:#333;font-weight:bold">a <b>b</b> <i>c</i> <u>d</u> <s>e</s></p><ul><li>x</li></ul><blockquote>q</blockquote>`,
    ).html;
    expect(out).toContain('style="color:#333;font-weight:bold"');
    expect(out).toContain('<ul><li>x</li></ul><blockquote>q</blockquote>');
  });
});

describe('outgoing: local and authenticated references', () => {
  const refs = [
    'cophrase://mail/blobs/messages/msg_1/cid/a%40b',
    'COPHRASE://mail/blobs/x',
    'blob:https://app.example.test/0f8e5f2a-1b2c-4d5e-8f90-123456789abc',
    'attachment:att_1',
    `${API}/v1/blobs/blb_01h0000000000000000000000`,
    `${API.toUpperCase()}/v1/mail/blobs/attachments/att_1`,
    'http://mail.example.test/v1/mail/blobs/attachments/att_1',
    'https://mail.example.test:8443/v1/x',
    '//mail.example.test/v1/blobs/x',
    'https://localhost:3000/v1/blobs/x',
    'http://127.0.0.1:4000/x.png',
    'http://[::1]/x.png',
    'http://app.localhost/x.png',
    'http://2130706433/x.png',
    'file:///Users/me/Pictures/x.png',
    '/v1/mail/blobs/attachments/att_1',
    'blobs/x.png',
    ` \tcophrase://mail/x`,
    'https://mail.example.test./v1/blobs/x',
    'https://MAIL.EXAMPLE.TEST./v1/blobs/x',
    'https:mail.example.test/v1/blobs/x',
    'https:\\\\mail.example.test\\v1\\blobs\\x',
    '\\\\mail.example.test/v1/blobs/x',
    'http://localhost./x.png',
    'http://localhost../x.png',
    'https://mail.example.test../v1/x',
    'http://LOCALHOST/x.png',
    'http://app.localhost./x.png',
    'http://0x7f.1/x.png',
    'http://[::ffff:127.0.0.1]/x.png',
  ];
  const places = (url: string) => [
    `<img src="${url}">`,
    `<table background="${url}"><tr><td>x</td></tr></table>`,
    `<div style="background:url('${url}')">x</div>`,
    `<div style="background-image:url(${url})">x</div>`,
    `<a href="${url}">x</a>`,
    `<img srcset="${url} 1x" src="https://ok.test/a.png">`,
    `<blockquote cite="${url}">x</blockquote>`,
    `<q cite="${url}">x</q>`,
  ];

  it.each(refs)('%s never leaves when nothing is attached', (url) => {
    for (const html of places(url)) {
      const out = run(html).html;
      expect(localAttributes(out), html).toEqual([]);
      expect(out).not.toMatch(LOCAL);
    }
  });

  it.each(refs)('%s never leaves when the resolver answers junk', (url) => {
    const junk = ['javascript:alert(1)', 'cophrase://x', 'a b', 'a"b', '', 'x'.repeat(300)];
    for (const answer of junk) {
      for (const html of places(url)) {
        const out = run(html, { resolveLocal: () => answer, localOrigins: [API] }).html;
        expect(out).not.toMatch(LOCAL);
        expect(out).not.toMatch(/javascript|a b|a"b/);
      }
    }
  });

  it('rewrites attached local images to cid: and reports the content ids', () => {
    const seen: LocalRef[] = [];
    const r = run(
      `<img src="cophrase://mail/blobs/blb_1"><img src="${API}/v1/blobs/blb_2"><img src="cid:logo@x"><div style="background:url(blob:https://a.test/u)">x</div><img src="cid:unknown@x">`,
      {
        localOrigins: [API],
        resolveLocal: (ref) => {
          seen.push(ref);
          if (ref.value.includes('blb_1')) return 'one@draft';
          if (ref.value.includes('blb_2')) return 'two@draft';
          if (ref.kind === 'cid' && ref.value === 'logo@x') return 'logo@x';
          if (ref.kind === 'blob') return 'bg@draft';
          return null;
        },
      },
    );
    expect(r.html).toContain('src="cid:one@draft"');
    expect(r.html).toContain('src="cid:two@draft"');
    expect(r.html).toContain('src="cid:logo@x"');
    expect(r.html).toContain('url(cid:bg@draft)');
    expect(r.html).not.toContain('unknown');
    expect(r.contentIds).toEqual(['one@draft', 'two@draft', 'logo@x', 'bg@draft']);
    expect(r.dropped).toBe(1);
    expect(seen.map((s) => s.kind)).toEqual(['cophrase', 'origin', 'cid', 'blob', 'cid']);
    expect(seen.every((s) => s.usage === 'image')).toBe(true);
  });

  it('decodes cid references and escapes % in the content id it writes', () => {
    const resolveLocal = vi.fn((ref: LocalRef) => (ref.kind === 'cid' ? ref.value : null));
    const r = run(`<img src="cid:%3Ca%25b%40x%3E">`, { resolveLocal });
    expect(resolveLocal).toHaveBeenCalledWith({ kind: 'cid', value: 'a%b@x', usage: 'image' });
    expect(r.html).toContain('src="cid:a%25b@x"');
  });

  it('never asks the resolver about links and drops them', () => {
    const resolveLocal = vi.fn(() => 'x@y');
    const out = run(
      `<a href="cophrase://mail/blobs/attachments/att_1">f</a><a href="cid:x@y">g</a><a href="${API}/v1/x">h</a>`,
      { resolveLocal, localOrigins: [API] },
    ).html;
    expect(resolveLocal).not.toHaveBeenCalled();
    expect(out).toBe('<a>f</a><a>g</a><a>h</a>');
  });

  it('keeps remote images (as the URL parser serializes them)', () => {
    const out = run(
      `<img src="http://news.test/a.png?x=1&amp;y=2"><img src="https://cdn.test/b.png"><img src="//cdn.test/c.png"><td background="https://cdn.test/bg.png"></td><div style="background:url(http://cdn.test/d.png)">x</div>`,
    ).html;
    expect(out).toContain('src="http://news.test/a.png?x=1&amp;y=2"');
    expect(out).toContain('src="https://cdn.test/b.png"');
    expect(out).toContain('src="https://cdn.test/c.png"');
    expect(out).toContain('url(http://cdn.test/d.png)');
  });

  it('keeps ordinary links', () => {
    const out = run(
      `<a href="https://a.test/x?y=1">a</a><a href="mailto:me@a.test">m</a><a href="tel:+15551234">t</a><a href="#s">s</a>`,
    ).html;
    expect(out).toContain('href="https://a.test/x?y=1"');
    expect(out).toContain('href="mailto:me@a.test"');
    expect(out).toContain('href="tel:+15551234"');
    expect(out).toContain('href="#s"');
  });

  it('a local host inside another attribute is removed (fail closed)', () => {
    const out = run(`<a href="https://ok.test/?next=${API}/v1/x" title="t">x</a>`).html;
    expect(out).toBe('<a title="t">x</a>');
  });

  it('leaves text-only attributes alone in the final check', () => {
    const out = run(
      `<img src="https://ok.test/a.png" alt="see ${API}/v1/x" title="cophrase://x"><abbr title="blob:y">b</abbr>`,
    ).html;
    expect(out).toContain(`alt="see ${API}/v1/x"`);
    expect(out).toContain('title="cophrase://x"');
    expect(out).toContain('<abbr title="blob:y">');
  });

  describe('local paths on any host', () => {
    const paths = { localPaths: [/^\/v1\/(mail\/)?blobs\//] };
    it.each([
      'https://other-name.example.test/v1/blobs/blb_x',
      'https://10.0.0.5:8443/v1/mail/blobs/attachments/att_1',
      'http://reached-another-way.test/V1/Mail/Blobs/x',
      'https://x.test/v1/%62lobs/blb_y',
      '//proxy.example.test/v1/mail/blobs/messages/m/cid/a',
    ])('%s is local even when its host is not listed', (url) => {
      const seen: string[] = [];
      const html = `<img src="${url}"><a href="${url}">l</a><div style="background:url(${url})">x</div><a href="https://ok.test/?u=${url}">n</a>`;
      const out = run(html, {
        ...paths,
        localOrigins: [API],
        resolveLocal: (ref) => {
          seen.push(ref.kind);
          return null;
        },
      }).html;
      expect(out).not.toMatch(/\/v1\/(mail\/)?blobs|%62lobs/i);
      expect(seen).toEqual(['origin', 'origin']);
    });

    it('maps them to cid: like listed origins and leaves other paths remote', () => {
      const out = run(
        `<img src="https://other.test/v1/blobs/blb_1"><img src="https://cdn.test/v1/images/a.png">`,
        { ...paths, resolveLocal: () => 'one@draft' },
      ).html;
      expect(out).toBe('<img src="cid:one@draft"><img src="https://cdn.test/v1/images/a.png">');
    });
  });
});

describe('outgoing: text/plain', () => {
  const text = (html: string) => run(html).text;

  it('keeps paragraphs, breaks, lists and links readable', () => {
    expect(
      text(
        `<p>Hello <b>there</b>,<br>second line</p><ul><li>one</li><li>two<ul><li>nested</li></ul></li></ul><ol start="3"><li>three</li><li>four</li></ol><p><a href="https://a.test/x">the docs</a>, <a href="https://a.test">https://a.test</a>, <a href="mailto:me@a.test">me@a.test</a></p>`,
      ),
    ).toBe(
      'Hello there,\nsecond line\n\n- one\n- two\n  - nested\n\n3. three\n4. four\n\nthe docs <https://a.test/x>, https://a.test, me@a.test',
    );
  });

  it('prefixes quotes and keeps preformatted text', () => {
    expect(
      text(
        `<p>Reply</p><div>On Monday, A wrote:</div><blockquote><p>first</p><p>second</p><blockquote>older</blockquote></blockquote><pre>  a\n    b</pre>`,
      ),
    ).toBe('Reply\n\nOn Monday, A wrote:\n> first\n>\n> second\n>\n> > older\n\n  a\n    b');
  });

  it('shows image alt text and drops images without one', () => {
    expect(text(`<p>a <img src="https://x.test/i.png" alt="Logo"> b <img src="x"></p>`)).toBe(
      'a [Logo] b',
    );
  });

  it('never contains CR, other control characters or a header block', () => {
    const cases = [
      `<p>a\r\nBcc: evil@x.test\r\n\r\nbody</p>`,
      `<p>a&#13;&#10;Bcc: evil@x.test</p>`,
      `<pre>Subject: x\r\n\r\nTo: y\rz</pre>`,
      `<p>a\u2028Bcc: x\u2029y\u0085z</p>`,
      `<p>nul\u0000 bell\u0007 esc\u001b del\u007f c1\u009b</p>`,
      `<a href="https://a.test/%0D%0ABcc:x">link&#13;text</a>`,
      `<img alt="a&#13;&#10;Bcc: x">`,
    ];
    for (const html of cases) {
      const t = text(html);
      // eslint-disable-next-line no-control-regex -- control characters are what is checked
      expect(t, html).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
    }
    expect(text(cases[0]!)).toBe('a Bcc: evil@x.test body');
    expect(text(cases[2]!)).toBe('Subject: x\n\nTo: y\nz');
  });

  it('cleanText normalises line endings and strips controls', () => {
    expect(cleanText('a\r\nb\rc\u2028d\u0000e\u00a0f')).toBe('a\nb\nc\nde f');
  });
});

describe('outgoing: caps and helpers', () => {
  it('refuses oversized and deeply nested input', () => {
    expect(outgoing.sanitize('a'.repeat(OUTGOING_MAX_INPUT_CHARS + 1), none)).toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(outgoing.sanitize('<div>'.repeat(300), none)).toEqual({ ok: false, reason: 'too-deep' });
  });

  it(
    'stays linear on many lines, long blank runs and long dotted hosts',
    () => {
      const cases = [
        '<p>a</p><br>'.repeat(40_000),
        `<pre>${'x \n'.repeat(100_000)}${' '.repeat(100_000)}y</pre>`,
        `<img src="https://a${'.'.repeat(50_000)}b/x.png"><a href="https://ok.test/${'//'.repeat(20_000)}">x</a>`,
        `<blockquote>${'<p>q</p>'.repeat(20_000)}</blockquote>`,
      ];
      // Quadratic work on these inputs takes minutes; on a developer machine the four together take
      // about 1 s. The test timeout holds all four budgets (Vitest's default is 5 s).
      for (const html of cases) {
        const t = performance.now();
        outgoing.sanitize(html, none);
        expect(performance.now() - t, html.slice(0, 40)).toBeLessThan(3000 * TIMING_SCALE);
      }
    },
    4 * 3000 * TIMING_SCALE,
  );

  it('is not re-entrant', () => {
    expect(() =>
      outgoing.sanitize('<img src="cid:a">', {
        resolveLocal: () => {
          outgoing.sanitize('<p>x</p>', none);
          return null;
        },
      }),
    ).toThrow(/re-entrant/);
    expect(run('<p>ok</p>').html).toBe('<p>ok</p>');
  });

  it('escapes HTML and turns text into HTML', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
    expect(textToHtml('a <b>\r\nc\u0000')).toBe('a &lt;b&gt;<br>c');
  });
});
