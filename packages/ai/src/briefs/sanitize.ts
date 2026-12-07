// SPDX-License-Identifier: AGPL-3.0-only

// The rendering contract for model output shown to the user outside a chat bubble:
//
// - Brief content is Markdown sanitized on the server before it is stored (`sanitizeBriefMarkdown`):
//   no HTML (every `<` is an entity), no images (replaced by their alt text) and no links at all
//   (a link keeps its text; the brief's citations name its sources). Every bracket and backslash
//   is escaped everywhere, fenced code included (no code passthrough, so no parser differential
//   over where code ends; literal backslashes in code are accepted), so no link, image,
//   reference definition or autolink can form, whatever the model (or mail it read) wrote.
//   Citations are numbered footnote markers (`footnoteCitations`) made from sentinels after
//   escaping; `^` is escaped too, so no marker can form from the text.
// - The client renders briefs as Markdown with raw HTML off, GFM autolink literals off, and links
//   and images disabled (defense in depth: a renderer bug still shows no link or image).
// - `notify` text is plain text (`sanitizeNotifyText`): rendered as text, never as Markdown or
//   HTML; tags are removed and whitespace collapsed.
//
// Both drop control and bidirectional-override characters.

import type { Citation } from '@cophrase/contracts';

/** Stored brief content is at most this long. */
export const MAX_BRIEF_CHARS = 20_000;
/** Notification text is at most this long. */
export const MAX_NOTIFY_CHARS = 500;

// C0/C1 controls except tab and newline, and bidirectional embedding/override/isolate marks.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

function clean(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(UNSAFE_CHARS, '');
}

/**
 * Escapes text so no Markdown link, image, autolink or HTML can form from it, nor a citation
 * marker (`^` is escaped too, so `\\[^n\\]` only ever comes from a footnote sentinel).
 */
function escapeInline(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/</g, '&lt;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\^/g, '\\^');
}

// Footnote sentinels (private-use characters): `footnoteCitations` writes START n END for a
// citation, after removing every sentinel character from the model's text; only
// `sanitizeBriefMarkdown(..., { footnotes: true })` turns them into markers, after escaping.
const FOOTNOTE_START = '\uE000';
const FOOTNOTE_END = '\uE001';
const SENTINELS = /[\uE000\uE001]/g;
const FOOTNOTE = /\uE000(\d{1,3})\uE001/g;

const IMAGE = /!\[([^[\]\n]{0,500})\](?:\([^)\n]*\)|\[[^\]\n]*\])?/g;
const LINK =
  /\[([^[\]\n]{0,500})\]\(\s*<?((?:[^\s()<>]|\([^\s()<>]*\)){0,2000})>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

/**
 * Model-written Markdown made safe to store and render (see the contract above). With
 * `footnotes`, the input is `footnoteCitations` output and its sentinels become citation markers
 * (`\\[^n\\]`); otherwise sentinels are removed and no marker can form.
 */
export function sanitizeBriefMarkdown(
  markdown: string,
  options: { footnotes?: boolean } = {},
): string {
  const escaped = escapeInline(
    clean(markdown)
      .replace(IMAGE, (_match, alt: string) => alt)
      .replace(LINK, (_match, label: string) => label),
  );
  const text = (
    options.footnotes ? escaped.replace(FOOTNOTE, (_match, n: string) => `\\[^${n}\\]`) : escaped
  )
    .replace(SENTINELS, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > MAX_BRIEF_CHARS ? `${text.slice(0, MAX_BRIEF_CHARS - 1).trimEnd()}…` : text;
}

/**
 * A brief's citations as numbered footnotes. Each reference tag the model wrote (`[m85]`,
 * `[t3]`, `[e2]`) becomes footnote `n`, numbered by the source it names in order of first use:
 * tags of messages in one thread share the thread's number, so the stored citations hold one
 * entry per cited thread (or event), entry `n - 1` for footnote `n`. Unknown tags are dropped.
 * Footnotes are sentinels the model's text cannot contain (removed from it first), turned into
 * markers only by `sanitizeBriefMarkdown(text, { footnotes: true })` after escaping, so nothing
 * the model (or mail it repeated) wrote can form a marker. The renderer shows a marker as a
 * superscript number, never a link.
 */
export function footnoteCitations(
  text: string,
  citable: ReadonlyMap<string, Citation>,
): { text: string; citations: Citation[] } {
  const citations: Citation[] = [];
  const numberOf = new Map<string, number>();
  const sourceKey = (citation: Citation) =>
    citation.kind === 'event'
      ? `e:${citation.eventId}:${citation.instanceKey ?? ''}`
      : `t:${citation.threadId}`;
  const out = text
    .replace(SENTINELS, '')
    .replace(/ ?\[([mte]\d{1,4})\]/g, (match, tag: string) => {
      const citation = citable.get(tag);
      if (!citation) return '';
      const key = sourceKey(citation);
      let number = numberOf.get(key);
      if (number === undefined) {
        citations.push(citation);
        number = citations.length;
        numberOf.set(key, number);
      }
      return `${FOOTNOTE_START}${number}${FOOTNOTE_END}`;
    })
    // One thread cited twice in a row shows once.
    .replace(/(\uE000(\d+)\uE001)(?:\uE000\2\uE001)+/g, '$1');
  return { text: out, citations };
}

/** Text for a notification: plain, one paragraph, tags removed, at most 500 characters. */
export function sanitizeNotifyText(text: string): string {
  const plain = clean(text)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > MAX_NOTIFY_CHARS
    ? `${plain.slice(0, MAX_NOTIFY_CHARS - 1).trimEnd()}…`
    : plain;
}
