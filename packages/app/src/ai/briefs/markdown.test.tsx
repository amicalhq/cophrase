// SPDX-License-Identifier: AGPL-3.0-only

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BriefMarkdown,
  citationLabel,
  numberReferenceTags,
  parseBlocks,
  unescapeBrief,
} from './markdown.tsx';

const html = (markdown: string, citations = 0) =>
  renderToStaticMarkup(<BriefMarkdown content={markdown} citations={citations} />);

describe('brief markdown', () => {
  it('renders headings, lists, emphasis and code', () => {
    const out = html('# Today\n\n- **Reply** to Ana\n- see `notes`\n\n1. first\n2. second');
    expect(out).toContain('role="heading"');
    expect(out).toContain('<strong>Reply</strong>');
    expect(out).toContain('<code');
    expect(out).toContain('<ul');
    expect(out).toContain('<ol');
  });

  it('never produces links, images or raw HTML, whatever the text says', () => {
    const hostile = [
      '[click](https://evil.example) and ![pic](https://evil.example/x.png)',
      '<img src=x onerror=alert(1)> <a href="https://evil.example">hi</a> <script>1</script>',
      'plain https://evil.example/autolink and <https://evil.example>',
      '[ref]: https://evil.example\n\n[ref]',
      '```\n<a href="https://evil.example">x</a>\n```',
    ];
    for (const text of hostile) {
      const out = html(text);
      expect(out).not.toMatch(/<(a|img|script|iframe|svg|style)[\s>]/i);
      // Only real tags carry attributes; escaped text may still say `href=`.
      expect(out).not.toMatch(/<[^>]*\b(href|src|onerror)=/i);
    }
  });

  it('shows the server-sanitized text as the model wrote it', () => {
    // What the server stores for `See [the thread](https://x.example) <b>now</b> [m1]`.
    const stored = 'See the thread &lt;b>now&lt;/b> \\[m1\\]';
    expect(unescapeBrief(stored)).toContain('<b>now</b>');
    const out = html(stored);
    expect(out).toContain('the thread');
    expect(out).not.toContain('<b>');
    expect(out).not.toMatch(/<[^>]*\bhref=/);
  });

  it('keeps underscores inside words and spaced stars literal', () => {
    const out = html('snake_case_name and 2 * 3 * 4');
    expect(out).not.toContain('<em>');
  });

  it('parses blocks in order', () => {
    expect(parseBlocks('## A\ntext\nmore\n\n---\n> quote').map((b) => b.kind)).toEqual([
      'heading',
      'paragraph',
      'rule',
      'quote',
    ]);
  });

  it('shows stored footnote markers as superscript numbers, never links', () => {
    // As stored for `- Sign the renewal [m1]\n- **Budget** [m2] [e1]`.
    const stored = '- Sign the renewal\\[^1\\]\n- **Budget\\[^2\\]**\\[^3\\]';
    const out = html(stored, 3);
    expect(out).toContain('Sign the renewal<sup data-testid="brief-cite"');
    expect(out.match(/<sup data-testid="brief-cite"[^>]*>(\d)<\/sup>/g)).toHaveLength(3);
    expect(out).toContain('<strong>Budget<sup');
    expect(out).not.toMatch(/<a[\s>]|href=/);
    expect(out).not.toContain('[m');
    // A marker beyond the stored citations stays literal text.
    expect(html('Extra\\[^4\\]', 3)).toContain('Extra[^4]');
    expect(html('Extra\\[^4\\]', 3)).not.toContain('<sup');
  });

  it('shows text the model wrote as markers or tags literally', () => {
    // Stored forms of model text `[^1]`, `\[^1\]` and `\[m1\]` (every `^` and `\` escaped).
    for (const stored of ['See \\[\\^1\\]', 'See \\\\\\[\\^1\\\\\\]', 'See \\\\\\[m1\\\\\\]']) {
      const out = html(stored, 1);
      expect(out, stored).not.toContain('<sup');
    }
    expect(html('2\\^10', 0)).toContain('2^10');
  });

  it('numbers the raw reference tags of a stored brief, or drops them', () => {
    const tagged = 'Renewal \\[m85\\] and lunch \\[t3\\], renewal again \\[m85\\]';
    expect(numberReferenceTags(tagged, 2)).toBe(
      'Renewal \\[^1\\] and lunch \\[^2\\], renewal again \\[^1\\]',
    );
    expect(html(tagged, 2)).not.toContain('m85');
    expect(html(tagged, 2).match(/brief-cite/g)).toHaveLength(3);
    // Tags that do not match the stored citations one to one are dropped.
    expect(numberReferenceTags(tagged, 5)).toBe('Renewal  and lunch , renewal again ');
  });

  it('labels a source chip with its thread subject', () => {
    const thread = { kind: 'thread', threadId: 'thr_01jc0000000000000000000001' } as const;
    expect(citationLabel(thread, () => 'Renewal contract')).toBe('Renewal contract');
    expect(citationLabel(thread, () => undefined)).toBe('Conversation');
    expect(
      citationLabel({ kind: 'event', eventId: 'cev_01jc0000000000000000000001' }, () => 'x'),
    ).toBe('Calendar event');
  });
});
