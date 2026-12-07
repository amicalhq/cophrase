// SPDX-License-Identifier: AGPL-3.0-only

// The rendering contract for briefs and notify text: no raw HTML, no images and no links,
// whatever the model (or mail it read) tried to inject; fenced code kept as written.
import { describe, expect, it } from 'vitest';
import type { Citation } from '@cophrase/contracts';
import {
  footnoteCitations,
  MAX_BRIEF_CHARS,
  MAX_NOTIFY_CHARS,
  sanitizeBriefMarkdown,
  sanitizeNotifyText,
} from '../src/briefs/index.ts';

/** Markdown constructs that could become active content in a renderer with HTML off. */
function activeConstructs(markdown: string): string[] {
  const found: string[] = [];
  // An unescaped `[` (not preceded by an odd number of backslashes) starts link syntax.
  const unescapedBracket = /(^|[^\\])(\\\\)*\[/;
  if (unescapedBracket.test(markdown)) found.push('bracket');
  if (/<[a-z!/?]/i.test(markdown)) found.push('html');
  if (/!\[/.test(markdown.replace(/\\\[/g, ''))) found.push('image');
  return found;
}

describe('sanitizeBriefMarkdown', () => {
  it('keeps ordinary Markdown', () => {
    const input = '## Needs you\n\n- **Reply** to Ana about the budget [m1]\n- Lunch at 12 _today_';
    const output = sanitizeBriefMarkdown(input);
    expect(output).toContain('## Needs you');
    expect(output).toContain('- **Reply** to Ana about the budget \\[m1\\]');
    expect(output).toContain('_today_');
  });

  it('drops every link, https and mailto included, keeping its text', () => {
    expect(sanitizeBriefMarkdown('See [the doc](https://example.test/a?b=1).')).toBe(
      'See the doc.',
    );
    expect(sanitizeBriefMarkdown('[Mail Ana](mailto:ana@example.test)')).toBe('Mail Ana');
    expect(
      sanitizeBriefMarkdown('[Verify your account](https://phish.test/login "Your bank")'),
    ).toBe('Verify your account');
  });

  it('escapes fenced code like everything else', () => {
    const input = 'Run:\n\n```sh\necho "<b>" [x](javascript:alert(1))\n```';
    const output = sanitizeBriefMarkdown(input);
    expect(output).toBe('Run:\n\n```sh\necho "&lt;b>" x\n```');
    expect(activeConstructs(output), output).toEqual([]);
  });

  it('lets no link or image out after a tab-terminated closing fence', () => {
    const input =
      '```\ncode\n```\t\n[phish](https://evil.test/login) ![t](https://evil.test/p.png)\n' +
      '[ref][r]\n\n[r]: https://evil.test';
    const output = sanitizeBriefMarkdown(input);
    expect(activeConstructs(output), output).toEqual([]);
    expect(output).not.toContain('](https://');
    expect(output).not.toContain('evil.test/p.png');
  });

  const hostile: [string, string][] = [
    ['script tag', '<script>alert(1)</script> hello'],
    ['img onerror', '<img src=x onerror=alert(1)>'],
    ['iframe', '<iframe src="https://evil.test"></iframe>'],
    ['html comment', '<!-- <script>alert(1)</script> -->'],
    ['javascript link', '[click](javascript:alert(1))'],
    ['javascript link, mixed case', '[click](JaVaScRiPt:alert(1))'],
    ['javascript link, leading space', '[click]( javascript:alert(1))'],
    ['javascript link, angle brackets', '[click](<javascript:alert(1)>)'],
    ['javascript link, entity', '[click](java&#115;cript:alert(1))'],
    ['javascript link, percent', '[click](%6Aavascript:alert(1))'],
    ['javascript link, tab', '[click](java\tscript:alert(1))'],
    ['data link', '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)'],
    ['vbscript link', '[x](vbscript:msgbox(1))'],
    ['file link', '[x](file:///etc/passwd)'],
    ['reference definition', '[x][1]\n\n[1]: javascript:alert(1)'],
    ['autolink', '<javascript:alert(1)>'],
    ['remote image', '![tracker](https://evil.test/pixel.png)'],
    ['reference image', '![tracker][p]\n\n[p]: https://evil.test/pixel.png'],
    ['backslash before bracket', '\\[x](javascript:alert(1))'],
    ['nested brackets', '[[x]](javascript:alert(1))'],
    ['link title trick', '[x](javascript:alert(1) "title")'],
    ['newline in destination', '[x](\njavascript:alert(1))'],
    ['svg', '<svg onload=alert(1)>'],
    ['bidi override', 'safe ‮exe.txt'],
  ];

  for (const [name, input] of hostile) {
    it(`neutralizes ${name}`, () => {
      const output = sanitizeBriefMarkdown(input);
      expect(activeConstructs(output), output).toEqual([]);
      expect(output).not.toContain('‮');
    });
  }

  it('turns images into their alt text', () => {
    expect(sanitizeBriefMarkdown('Look ![a chart](https://evil.test/c.png) here')).toBe(
      'Look a chart here',
    );
  });

  it('keeps only the text of a disallowed link', () => {
    expect(sanitizeBriefMarkdown('[click me](javascript:alert(1))')).toBe('click me');
  });

  it('escapes HTML so it shows as text', () => {
    expect(sanitizeBriefMarkdown('a <b>bold</b> claim')).toBe('a &lt;b>bold&lt;/b> claim');
  });

  it('drops control characters and caps the length', () => {
    expect(sanitizeBriefMarkdown('a\u0000b\u0007c')).toBe('abc');
    expect(sanitizeBriefMarkdown('x'.repeat(MAX_BRIEF_CHARS + 50)).length).toBe(MAX_BRIEF_CHARS);
  });
});

describe('sanitizeNotifyText', () => {
  it('removes tags and collapses whitespace', () => {
    expect(sanitizeNotifyText('<b>Hi</b>\n\n<script>alert(1)</script>  there')).toBe(
      'Hi alert(1) there',
    );
    expect(sanitizeNotifyText('<img src=x onerror=alert(1)>Invoice due')).toBe('Invoice due');
  });

  it('leaves no angle brackets, controls or bidi overrides', () => {
    const output = sanitizeNotifyText('a < b > c ‮\u0007 <a href="javascript:x">link</a>');
    expect(output).not.toMatch(/[<>]/);
    expect(output).not.toContain('\u202e');
    expect(output).not.toContain('\u0007');
    expect(output).toBe('a b c link');
  });

  it('caps the length', () => {
    expect(sanitizeNotifyText('y'.repeat(MAX_NOTIFY_CHARS * 2)).length).toBe(MAX_NOTIFY_CHARS);
  });
});

describe('footnoteCitations', () => {
  const thread1 = 'thr_01jc0000000000000000000001';
  const thread2 = 'thr_01jc0000000000000000000002';
  const citable = new Map<string, Citation>([
    ['m1', { kind: 'message', messageId: 'msg_01jc0000000000000000000001', threadId: thread1 }],
    ['m2', { kind: 'message', messageId: 'msg_01jc0000000000000000000002', threadId: thread1 }],
    ['t1', { kind: 'thread', threadId: thread2 }],
    ['e1', { kind: 'event', eventId: 'cev_01jc0000000000000000000001' }],
  ] as [string, Citation][]);
  /** As stored: footnoted, then sanitized with footnotes on. */
  const stored = (text: string) =>
    sanitizeBriefMarkdown(footnoteCitations(text, citable).text, { footnotes: true });
  /** Citation markers in stored text (what the renderer shows as a superscript). */
  const markers = (text: string) => text.match(/\\\[\^\d{1,3}\\\]/g) ?? [];

  it('numbers sources by first use, one per thread, and drops unknown tags', () => {
    const input =
      '- Sign the renewal [m2]\n- Same thread [m1] and [t1]\n- Standup [e1] [m85]\n- Again [m1][m2]';
    const { citations } = footnoteCitations(input, citable);
    expect(stored(input)).toBe(
      '- Sign the renewal\\[^1\\]\n- Same thread\\[^1\\] and\\[^2\\]\n' +
        '- Standup\\[^3\\]\n- Again\\[^1\\]',
    );
    expect(citations).toEqual([citable.get('m2'), citable.get('t1'), citable.get('e1')]);
  });

  it('stores markers no link can form from, and leaves no raw tag', () => {
    const out = stored('Budget [m1]: see [the doc](https://x.test)');
    expect(out).toBe('Budget\\[^1\\]: see the doc');
    expect(activeConstructs(out)).toEqual([]);
    expect(out).not.toMatch(/\[[mte]\d/);
  });

  it('never lets text other than a citation form a marker', () => {
    const hostile = [
      '[^1]',
      '[^^1]',
      '[^^^x] [^^^2]',
      '[[^1]]',
      '[^[^1]]',
      '\\[^1\\]',
      '\\\\[^1\\\\]',
      '[\\^1]',
      '\uE0001\uE001',
      '\uE000\uE0001\uE001\uE001',
      '`[^1]`',
      '```\n[^1]\n```',
    ];
    for (const text of hostile) {
      const { citations } = footnoteCitations(text, citable);
      expect(citations, text).toEqual([]);
      expect(markers(stored(text)), text).toEqual([]);
      // Without footnotes, a sentinel the text carries never becomes a marker either.
      expect(markers(sanitizeBriefMarkdown(text)), text).toEqual([]);
    }
    // A real citation next to hostile text: exactly one marker, the real one.
    expect(markers(stored('[^^1] Renewal [m1] \uE0002\uE001'))).toEqual(['\\[^1\\]']);
    // A sentinel inside a tag is removed first; what is left is an ordinary citation tag.
    expect(markers(stored('[m1\uE000]'))).toEqual(['\\[^1\\]']);
  });
});
