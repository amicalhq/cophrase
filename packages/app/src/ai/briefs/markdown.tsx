// SPDX-License-Identifier: AGPL-3.0-only

// Renders a brief's Markdown. The server already sanitized it (no HTML, no images, no links), and
// this renderer is a second wall: it builds React elements from text only, so raw HTML is never
// parsed, autolinks are never made, and links and images do not exist (`[a](b)` stays literal
// text). It understands headings, paragraphs, lists, quotes, code, rules, bold, italic and code
// spans, which is all a brief uses, plus citation markers: the server stores each citation as a
// numbered footnote (`\[^n\]` once escaped), shown as a superscript number (not a link); the
// cited threads are listed below the brief as chips.
import type { Citation } from '@cophrase/contracts';
import type { ReactNode } from 'react';

/** A source chip's label: the cited thread's subject when known. */
export function citationLabel(
  citation: Citation,
  subjectOf: (threadId: string) => string | undefined,
): string {
  if (citation.kind === 'event') return 'Calendar event';
  return subjectOf(citation.threadId)?.trim() || 'Conversation';
}

export type Block =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'rule' };

/** Undoes the server's escaping (every backslash, bracket and `<` is escaped when stored). */
export function unescapeBrief(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/\\([\\[\]^])/g, '$1');
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}\d{1,9}[.)]\s+(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s{0,3}(```|~~~)/;

export function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'paragraph', text: paragraph.join(' ') });
    paragraph = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      flush();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i]!)) {
        code.push(lines[i]!);
        i += 1;
      }
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    if (line.trim() === '') {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({
        kind: 'heading',
        level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        text: heading[2]!,
      });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      blocks.push({ kind: 'rule' });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (bullet || ordered) {
      flush();
      const isOrdered = ordered !== null && bullet === null;
      const match = isOrdered ? ORDERED : BULLET;
      const items: string[] = [];
      for (; i < lines.length; i += 1) {
        const item = match.exec(lines[i]!);
        if (!item) break;
        items.push(item[1]!);
      }
      i -= 1;
      blocks.push({ kind: 'list', ordered: isOrdered, items });
      continue;
    }
    if (line.startsWith('>')) {
      flush();
      const quote: string[] = [];
      for (; i < lines.length && lines[i]!.startsWith('>'); i += 1)
        quote.push(lines[i]!.replace(/^>\s?/, ''));
      i -= 1;
      blocks.push({ kind: 'quote', text: quote.join(' ') });
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/** A stored footnote marker: `[^n]` with its brackets escaped. */
const CITE = /^\\\[\^(\d{1,3})\\\]$/;

/** The model's reference tags (`\[m85\]`, escaped), the second stored citation format. */
const REFERENCE_TAG = /(?<!\\)\\\[([mte]\d{1,4})\\\]/g;

/**
 * A stored brief holds its citations either as footnote markers or as the model's reference
 * tags. Tags become markers numbered by first use (the order its citations were stored in) when
 * they match the citations one to one, and are dropped otherwise.
 */
export function numberReferenceTags(content: string, citationCount: number): string {
  const order: string[] = [];
  for (const match of content.matchAll(REFERENCE_TAG)) {
    if (!order.includes(match[1]!)) order.push(match[1]!);
  }
  // A brief with footnote markers uses that format: its tag-like text is the model's own.
  if (order.length === 0 || /\\\[\^\d{1,3}\\\]/.test(content)) return content;
  const mapped = order.length === citationCount;
  return content.replace(REFERENCE_TAG, (_match, tag: string) =>
    mapped ? `\\[^${order.indexOf(tag) + 1}\\]` : '',
  );
}

const INLINE =
  /(\\\[\^\d{1,3}\\\])|(`[^`\n]+`)|(\*\*(?!\s)[^*\n]+?(?<!\s)\*\*)|((?<!\w)__(?!\s)[^_\n]+?(?<!\s)__(?!\w))|(\*(?!\s)[^*\n]+?(?<!\s)\*)|((?<!\w)_(?!\s)[^_\n]+?(?<!\s)_(?!\w))/g;

/**
 * Inline emphasis, code spans and citation markers as React nodes; everything else is plain
 * text. A marker shows only for one of the brief's `cites` citations (literal text otherwise).
 */
export function renderInline(text: string, cites = 0): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index;
    if (index > last) nodes.push(unescapeBrief(text.slice(last, index)));
    const token = match[0];
    const cite = CITE.exec(token);
    if (cite) {
      const number = Number(cite[1]);
      nodes.push(
        number >= 1 && number <= cites ? (
          <sup
            key={key++}
            data-testid="brief-cite"
            className="ms-0.5 rounded-sm bg-selected px-1 py-px align-text-top text-2xs font-medium text-fg-secondary tabular-nums"
          >
            {number}
          </sup>
        ) : (
          unescapeBrief(token)
        ),
      );
    } else if (token.startsWith('`'))
      nodes.push(
        <code key={key++} className="rounded-sm bg-hover px-1 text-xs">
          {unescapeBrief(token.slice(1, -1))}
        </code>,
      );
    else if (token.startsWith('**') || token.startsWith('__'))
      nodes.push(<strong key={key++}>{renderInline(token.slice(2, -2), cites)}</strong>);
    else nodes.push(<em key={key++}>{renderInline(token.slice(1, -1), cites)}</em>);
    last = index + token.length;
  }
  if (last < text.length) nodes.push(unescapeBrief(text.slice(last)));
  return nodes;
}

const HEADING_CLASS: Record<number, string> = {
  1: 'text-lg font-semibold text-fg',
  2: 'text-base font-semibold text-fg',
  3: 'text-sm font-semibold text-fg',
  4: 'text-sm font-semibold text-fg',
  5: 'text-sm font-medium text-fg',
  6: 'text-sm font-medium text-fg-secondary',
};

/** `citations`: how many citations the brief stored (marker `n` names citation `n - 1`). */
export function BriefMarkdown({ content, citations = 0 }: { content: string; citations?: number }) {
  const blocks = parseBlocks(numberReferenceTags(content, citations));
  const inline = (text: string) => renderInline(text, citations);
  return (
    <div data-testid="brief-content" className="flex flex-col gap-3 text-sm text-fg-secondary">
      {blocks.map((block, index) => {
        switch (block.kind) {
          case 'heading':
            return (
              <p
                key={index}
                role="heading"
                aria-level={block.level}
                className={HEADING_CLASS[block.level]}
              >
                {inline(block.text)}
              </p>
            );
          case 'paragraph':
            return <p key={index}>{inline(block.text)}</p>;
          case 'list': {
            const List = block.ordered ? 'ol' : 'ul';
            return (
              <List
                key={index}
                className={`flex flex-col gap-1 ps-5 ${block.ordered ? 'list-decimal' : 'list-disc'}`}
              >
                {block.items.map((item, i) => (
                  <li key={i}>{inline(item)}</li>
                ))}
              </List>
            );
          }
          case 'quote':
            return (
              <blockquote key={index} className="border-s-2 border-border ps-3 text-fg-tertiary">
                {inline(block.text)}
              </blockquote>
            );
          case 'code':
            return (
              <pre key={index} className="overflow-x-auto rounded-md bg-hover p-3 text-xs text-fg">
                <code>{unescapeBrief(block.text)}</code>
              </pre>
            );
          case 'rule':
            return <hr key={index} className="border-border" />;
        }
      })}
    </div>
  );
}
