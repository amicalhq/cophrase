// SPDX-License-Identifier: AGPL-3.0-only

// Linear-time scanning of markup tags for the icon and SVG checks. No regular expression runs
// over untrusted text with nested or overlapping quantifiers: every loop moves forward, so a
// page of adversarial markup (an unclosed tag, an endless attribute name, thousands of `<!--`)
// costs one pass, not one pass per position.

/** Tags longer than this are skipped (HTML) or refused (SVG). */
export const MAX_TAG_LENGTH = 4096;

const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\f']);

export function isSpace(char: string | undefined): boolean {
  return char !== undefined && WHITESPACE.has(char);
}

export interface Attribute {
  /** Lowercased. */
  name: string;
  /** Undefined for an attribute without `=`. */
  value: string | undefined;
}

/**
 * The attributes of a tag's inside (`a="1" b='2' c=3 d`), in order. `start` is where they
 * begin (after the tag name). Never fails: what it can't read it skips.
 */
export function parseAttributes(tag: string, start = 0): Attribute[] {
  const out: Attribute[] = [];
  let i = start;
  const n = tag.length;
  while (i < n) {
    while (i < n && (isSpace(tag[i]) || tag[i] === '/')) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !isSpace(tag[i]) && tag[i] !== '=' && tag[i] !== '/' && tag[i] !== '>') i++;
    if (i === nameStart) {
      // A stray `=` or quote: step over it.
      i++;
      continue;
    }
    const name = tag.slice(nameStart, i).toLowerCase();
    let j = i;
    while (j < n && isSpace(tag[j])) j++;
    if (tag[j] !== '=') {
      out.push({ name, value: undefined });
      continue;
    }
    j++;
    while (j < n && isSpace(tag[j])) j++;
    const quote = tag[j];
    if (quote === '"' || quote === "'") {
      const close = tag.indexOf(quote, j + 1);
      const end = close === -1 ? n : close;
      out.push({ name, value: tag.slice(j + 1, end) });
      i = end + 1;
    } else {
      const valueStart = j;
      while (j < n && !isSpace(tag[j])) j++;
      out.push({ name, value: tag.slice(valueStart, j) });
      i = j;
    }
  }
  return out;
}

/** Length of the tag name at `start` (`[A-Za-z][A-Za-z0-9._:-]*`), 0 when there is none. */
export function tagNameLength(text: string, start: number): number {
  const first = text.charCodeAt(start);
  const letter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
  if (!letter(first)) return 0;
  let i = start + 1;
  for (; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (letter(c) || (c >= 48 && c <= 57) || c === 46 || c === 95 || c === 45 || c === 58) continue;
    break;
  }
  return i - start;
}

export interface HtmlTag {
  /** Lowercased. */
  name: string;
  attributes: Attribute[];
}

/**
 * The opening tags named in `names` (lowercase) of an HTML text, in order. A tag without a `>`
 * within `MAX_TAG_LENGTH` is skipped; comments are skipped whole.
 */
export function htmlTags(html: string, names: ReadonlySet<string>): HtmlTag[] {
  const out: HtmlTag[] = [];
  let i = 0;
  // The next `>` at or after a position, cached: positions only grow, so the search over the
  // text happens once in total, however many tags are skipped before the same `>`.
  let gt = -2;
  const nextGt = (from: number) => {
    if (gt !== -1 && gt < from) gt = html.indexOf('>', from);
    return gt;
  };
  while (i < html.length) {
    const open = html.indexOf('<', i);
    if (open === -1) break;
    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    const length = tagNameLength(html, open + 1);
    if (length === 0) {
      i = open + 1;
      continue;
    }
    const name = html.slice(open + 1, open + 1 + length).toLowerCase();
    const after = html[open + 1 + length];
    if (!names.has(name) || !(after === '>' || after === '/' || isSpace(after))) {
      i = open + 1 + length;
      continue;
    }
    const close = nextGt(open);
    if (close === -1) break;
    if (close - open > MAX_TAG_LENGTH) {
      i = open + 1 + length;
      continue;
    }
    out.push({ name, attributes: parseAttributes(html.slice(open + 1 + length, close)) });
    i = close + 1;
  }
  return out;
}

/** First attribute of a name, decoded of nothing (callers decode entities they accept). */
export function attribute(attributes: readonly Attribute[], name: string): string | undefined {
  return attributes.find((a) => a.name === name)?.value;
}
