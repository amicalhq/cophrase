// SPDX-License-Identifier: AGPL-3.0-only

// HTML → text/plain for outgoing mail, from a sanitized DOM. Blocks become lines, lists keep
// their bullets and numbers, links show their target, quotes get `> ` prefixes. The result uses
// `\n` line endings only and carries no other control character, so nothing in a body can turn
// into a bare CR or LF in the MIME the message builder writes.

const BLOCK = new Set([
  'address',
  'article',
  'aside',
  'center',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'header',
  'main',
  'nav',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'caption',
]);
/** Blocks set off by a blank line. */
const PARAGRAPH = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'ul', 'ol']);
const SKIP = new Set(['head', 'style', 'script', 'title', 'template', 'noscript']);
const MAX_LIST_DEPTH = 16;

/** Index after the last character of `s` that is not a space or tab (linear, no regex). */
function endWithoutBlanks(s: string): number {
  let i = s.length;
  while (i > 0 && (s.charCodeAt(i - 1) === 32 || s.charCodeAt(i - 1) === 9)) i--;
  return i;
}

/** Trailing `\n` count of `s`. */
function trailingNewlines(s: string): number {
  let n = 0;
  while (n < s.length && s.charCodeAt(s.length - 1 - n) === 10) n++;
  return n;
}

/**
 * Output in chunks. Everything that looks at the end of the output works on the last chunk
 * only, so the work stays linear in the input however many lines a message has.
 */
class Writer {
  private readonly parts: string[] = [];
  /** Pending line break count before the next text (0, 1 = new line, 2 = blank line). */
  pending = 0;
  /** At the start of a line (leading spaces are dropped). */
  atLineStart: boolean;

  constructor(atLineStart = true) {
    this.atLineStart = atLineStart;
  }

  get empty(): boolean {
    return this.parts.length === 0;
  }

  toString(): string {
    return this.parts.join('');
  }

  private trimEnd(): void {
    while (this.parts.length > 0) {
      const last = this.parts[this.parts.length - 1]!;
      const end = endWithoutBlanks(last);
      if (end > 0) {
        if (end < last.length) this.parts[this.parts.length - 1] = last.slice(0, end);
        return;
      }
      this.parts.pop();
    }
  }

  private newlinesAtEnd(): number {
    let n = 0;
    for (let i = this.parts.length - 1; i >= 0 && n < 2; i--) {
      const part = this.parts[i]!;
      const t = trailingNewlines(part);
      n += t;
      if (t < part.length) break;
    }
    return n;
  }

  write(text: string, keepIndent = false): void {
    if (text === '') return;
    if (this.pending > 0 && !this.empty) {
      this.trimEnd();
      // A `<br>` already ended the line: a following block adds only what is still missing.
      const missing = this.pending - this.newlinesAtEnd();
      if (missing > 0) this.parts.push('\n'.repeat(missing));
      this.atLineStart = true;
    }
    this.pending = 0;
    let t = text;
    if (this.atLineStart && !keepIndent) {
      let i = 0;
      while (i < t.length && t.charCodeAt(i) === 32) i++;
      t = t.slice(i);
    }
    if (t === '') return;
    this.parts.push(t);
    this.atLineStart = t.endsWith('\n');
  }
}

function newline(w: Writer, count: 1 | 2): void {
  if (w.empty) return;
  w.pending = Math.max(w.pending, count);
}

function write(w: Writer, text: string, keepIndent = false): void {
  w.write(text, keepIndent);
}

function hrefLabel(href: string): string | null {
  if (href === '' || href.startsWith('#') || /^cid:/i.test(href)) return null;
  return href;
}

/** `text <url>` unless the text already says it. */
function linkSuffix(text: string, href: string): string {
  const label = hrefLabel(href);
  if (!label) return '';
  const t = text.trim();
  const bare = label.replace(/^mailto:/i, '').replace(/^tel:/i, '');
  const strip = (s: string) => s.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (t === '' || t === label || t === bare || strip(t) === strip(label))
    return t === '' ? label : '';
  return ` <${label}>`;
}

function children(node: Node): Node[] {
  return Array.from(node.childNodes);
}

function render(node: Node, w: Writer, ctx: { pre: number; lists: string[] }): void {
  if (node.nodeType === 3) {
    const raw = node.nodeValue ?? '';
    if (ctx.pre > 0) write(w, raw, true);
    else write(w, raw.replace(/\s+/g, ' '));
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (SKIP.has(tag)) return;
  switch (tag) {
    case 'br':
      write(w, '\n');
      w.atLineStart = true;
      return;
    case 'hr':
      newline(w, 1);
      write(w, '----------');
      newline(w, 1);
      return;
    case 'img': {
      const alt = (el.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim();
      if (alt) write(w, `[${alt}]`);
      return;
    }
    case 'a': {
      const sub = new Writer(w.atLineStart);
      for (const child of children(el)) render(child, sub, ctx);
      const text = sub.toString();
      write(w, text);
      const suffix = linkSuffix(text, el.getAttribute('href') ?? '');
      if (suffix) write(w, suffix);
      return;
    }
    case 'blockquote': {
      newline(w, 1);
      const sub = new Writer();
      for (const child of children(el)) render(child, sub, ctx);
      const body = finish(sub.toString());
      if (body !== '') {
        write(
          w,
          body
            .split('\n')
            .map((line) => (line === '' ? '>' : `> ${line}`))
            .join('\n'),
        );
      }
      newline(w, 1);
      return;
    }
    case 'li': {
      newline(w, 1);
      const depth = Math.min(ctx.lists.length, MAX_LIST_DEPTH);
      const indent = '  '.repeat(Math.max(0, depth - 1));
      const marker = ctx.lists.length > 0 ? ctx.lists[ctx.lists.length - 1]! : '-';
      const parent = el.parentElement;
      let bullet = '- ';
      if (marker === 'ol' && parent) {
        const start = Number.parseInt(parent.getAttribute('start') ?? '1', 10);
        const index = Array.from(parent.children)
          .filter((c) => c.tagName.toLowerCase() === 'li')
          .indexOf(el);
        bullet = `${(Number.isFinite(start) ? start : 1) + Math.max(0, index)}. `;
      }
      write(w, indent + bullet, true);
      w.atLineStart = false;
      for (const child of children(el)) render(child, w, ctx);
      newline(w, 1);
      return;
    }
    case 'ul':
    case 'ol': {
      // A nested list continues its parent item on the next line, not after a blank one.
      newline(w, ctx.lists.length > 0 ? 1 : 2);
      ctx.lists.push(tag);
      for (const child of children(el)) render(child, w, ctx);
      ctx.lists.pop();
      newline(w, ctx.lists.length > 0 ? 1 : 2);
      return;
    }
    case 'td':
    case 'th': {
      for (const child of children(el)) render(child, w, ctx);
      write(w, ' ');
      return;
    }
    case 'pre': {
      newline(w, 2);
      ctx.pre++;
      for (const child of children(el)) render(child, w, ctx);
      ctx.pre--;
      newline(w, 2);
      return;
    }
    default:
      break;
  }
  const paragraph = PARAGRAPH.has(tag);
  const block = paragraph || BLOCK.has(tag);
  if (block) newline(w, paragraph ? 2 : 1);
  for (const child of children(el)) render(child, w, ctx);
  if (block) newline(w, paragraph ? 2 : 1);
}

/**
 * Line endings to `\n`, every other control character (and Unicode line/paragraph separators,
 * which some clients treat as breaks) removed or replaced, trailing spaces trimmed, at most one
 * blank line in a row.
 */
export function cleanText(text: string): string {
  return (
    text
      .replace(/\r\n?/g, '\n')
      .replace(/[\u2028\u2029\u0085]/g, '\n')
      // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u0084\u0086-\u009f]/g, '')
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map((line) => line.slice(0, endWithoutBlanks(line)))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
  );
}

/** {@link cleanText}, then leading and trailing line breaks removed. */
function finish(text: string): string {
  const cleaned = cleanText(text);
  let start = 0;
  while (start < cleaned.length && cleaned.charCodeAt(start) === 10) start++;
  return cleaned.slice(start, cleaned.length - trailingNewlines(cleaned.slice(start)));
}

/** text/plain for a sanitized element (a body or a fragment's container). */
export function elementToText(root: Node): string {
  const w = new Writer();
  render(root, w, { pre: 0, lists: [] });
  return finish(w.toString());
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

/** Plain text as HTML: escaped, control characters removed, line breaks kept as `<br>`. */
export function textToHtml(text: string): string {
  return escapeHtml(cleanText(text)).replace(/\n/g, '<br>');
}
