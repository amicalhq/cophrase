// SPDX-License-Identifier: AGPL-3.0-only

// Editor document → email-safe HTML (a fixed element set with inline styles, no `<style>` blocks,
// no classes) and plain text. Works on the JSON document alone (no DOM), so it runs anywhere and
// treats any input as untrusted: unknown nodes keep only their text, unknown marks are dropped,
// links keep only http(s) and mailto, images only local sources (the server re-sanitizes anyway
// and rewrites local references to `cid:`).
import type { JSONContent } from '@tiptap/core';
import { COMPOSER_MARKS, COMPOSER_NODES, isAllowedLink, isLocalImage } from './local.ts';

export interface SerializeOptions {
  /**
   * The `src` to write for an inline image (e.g. `cid:<contentId>` for an owned blob). Return
   * null to leave the image out. Default: the image's own source.
   */
  imageSrc?: (image: { src: string; blobId: string | null; alt: string | null }) => string | null;
  /**
   * Content-IDs of the draft's own inline attachments: only these may appear as `cid:`
   * references (any other `cid:` is dropped). Default: none.
   */
  contentIds?: ReadonlySet<string>;
}

export interface SerializedBody {
  html: string;
  text: string;
}

const P_STYLE = 'margin:0';
const LIST_STYLE = 'margin:0;padding:0 0 0 24px';
const LI_STYLE = 'margin:0';
const QUOTE_STYLE =
  'margin:0 0 0 8px;padding:0 0 0 12px;border-left:2px solid #d0d0d0;color:#555555';
const IMG_STYLE = 'max-width:100%;height:auto';

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

const NODES = new Set<string>(COMPOSER_NODES);
const MARKS = new Set<string>(COMPOSER_MARKS);
const MAX_DEPTH = 64;

type Mark = NonNullable<JSONContent['marks']>[number];

function children(node: JSONContent): JSONContent[] {
  return Array.isArray(node.content) ? node.content.filter((c) => c && typeof c === 'object') : [];
}

/** Wraps inline HTML in the node's marks, in a fixed order (link outermost). */
function wrapMarks(html: string, marks: readonly Mark[] | undefined): string {
  if (!marks || marks.length === 0) return html;
  const types = new Set(marks.map((m) => m?.type).filter((t) => typeof t === 'string'));
  let out = html;
  if (types.has('strike')) out = `<s>${out}</s>`;
  if (types.has('underline')) out = `<u>${out}</u>`;
  if (types.has('italic')) out = `<em>${out}</em>`;
  if (types.has('bold')) out = `<strong>${out}</strong>`;
  const link = marks.find((m) => m?.type === 'link');
  const href: unknown = link?.attrs?.href;
  if (link && isAllowedLink(href)) out = `<a href="${escapeHtml(href.trim())}">${out}</a>`;
  return out;
}

function imageHtml(node: JSONContent, options: SerializeOptions): string {
  const attrs = node.attrs ?? {};
  const src = typeof attrs.src === 'string' ? attrs.src : '';
  const blobId = typeof attrs.blobId === 'string' ? attrs.blobId : null;
  const alt = typeof attrs.alt === 'string' ? attrs.alt : null;
  const chosen = options.imageSrc ? options.imageSrc({ src, blobId, alt }) : src;
  if (!chosen) return '';
  // Only local images (and `cid:` references chosen by the caller) leave the editor.
  if (/^cid:/i.test(chosen)) {
    if (!options.contentIds?.has(chosen.slice(4))) return '';
  } else if (!isLocalImage(chosen)) return '';
  return `<img src="${escapeHtml(chosen)}" alt="${escapeHtml(alt ?? '')}" style="${IMG_STYLE}">`;
}

function inlineHtml(nodes: readonly JSONContent[], options: SerializeOptions, depth: number) {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      const text = typeof node.text === 'string' ? node.text : '';
      out += wrapMarks(
        escapeHtml(text),
        node.marks?.filter((m) => MARKS.has(m?.type)),
      );
    } else if (node.type === 'hardBreak') out += '<br>';
    else if (node.type === 'image') out += wrapMarks(imageHtml(node, options), node.marks);
    else if (depth < MAX_DEPTH) out += inlineHtml(children(node), options, depth + 1);
  }
  return out;
}

function blockHtml(node: JSONContent, options: SerializeOptions, depth: number): string {
  if (depth > MAX_DEPTH) return '';
  const inner = () => children(node).map((child) => blockHtml(child, options, depth + 1));
  switch (node.type) {
    case 'doc':
      return inner().join('');
    case 'paragraph': {
      const content = inlineHtml(children(node), options, depth + 1);
      return `<p style="${P_STYLE}">${content || '<br>'}</p>`;
    }
    case 'bulletList':
      return `<ul style="${LIST_STYLE}">${inner().join('')}</ul>`;
    case 'orderedList': {
      const start = Number(node.attrs?.start);
      const startAttr =
        Number.isInteger(start) && start > 1 && start < 1e6 ? ` start="${start}"` : '';
      return `<ol${startAttr} style="${LIST_STYLE}">${inner().join('')}</ol>`;
    }
    case 'listItem':
      return `<li style="${LI_STYLE}">${inner().join('')}</li>`;
    case 'blockquote':
      return `<blockquote style="${QUOTE_STYLE}">${inner().join('')}</blockquote>`;
    case 'text':
    case 'hardBreak':
    case 'image':
      return `<p style="${P_STYLE}">${inlineHtml([node], options, depth + 1) || '<br>'}</p>`;
    default: {
      // Not in the schema: keep the text only.
      if (NODES.has(String(node.type))) return inner().join('');
      const text = plainOf(node, depth + 1);
      return text ? `<p style="${P_STYLE}">${escapeHtml(text)}</p>` : inner().join('');
    }
  }
}

function plainOf(node: JSONContent, depth: number): string {
  if (depth > MAX_DEPTH) return '';
  if (node.type === 'text') return typeof node.text === 'string' ? node.text : '';
  if (node.type === 'hardBreak') return '\n';
  return children(node)
    .map((child) => plainOf(child, depth + 1))
    .join('');
}

function inlineText(nodes: readonly JSONContent[], depth: number): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      const text = typeof node.text === 'string' ? node.text : '';
      const href: unknown = node.marks?.find((m) => m?.type === 'link')?.attrs?.href;
      out += isAllowedLink(href) && href.trim() !== text.trim() ? `${text} (${href.trim()})` : text;
    } else if (node.type === 'hardBreak') out += '\n';
    else if (node.type === 'image') {
      const alt: unknown = node.attrs?.alt;
      out += typeof alt === 'string' && alt ? `[${alt}]` : '';
    } else if (depth < MAX_DEPTH) out += inlineText(children(node), depth + 1);
  }
  return out;
}

function blockText(node: JSONContent, depth: number): string[] {
  if (depth > MAX_DEPTH) return [];
  const kids = children(node);
  switch (node.type) {
    case 'doc':
      return kids.flatMap((child) => blockText(child, depth + 1));
    case 'paragraph':
      return inlineText(kids, depth + 1).split('\n');
    case 'bulletList':
    case 'orderedList': {
      const start = Number(node.attrs?.start);
      let n = Number.isInteger(start) && start > 0 ? start : 1;
      return kids.flatMap((item) => {
        const lines = blockText(item, depth + 1);
        const marker = node.type === 'bulletList' ? '- ' : `${n++}. `;
        return lines.map((line, i) => (i === 0 ? marker : ' '.repeat(marker.length)) + line);
      });
    }
    case 'listItem':
      return kids.flatMap((child) => blockText(child, depth + 1));
    case 'blockquote':
      return kids.flatMap((child) => blockText(child, depth + 1)).map((line) => `> ${line}`);
    default:
      return inlineText([node], depth + 1).split('\n');
  }
}

/** The document as email-safe HTML and plain text. */
export function serializeComposerDoc(
  doc: JSONContent | null | undefined,
  options: SerializeOptions = {},
): SerializedBody {
  if (!doc || typeof doc !== 'object') return { html: '', text: '' };
  const root: JSONContent = doc.type === 'doc' ? doc : { type: 'doc', content: [doc] };
  const lines = blockText(root, 0);
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop();
  const text = lines.join('\n');
  // An empty editor (one empty paragraph) is an empty body.
  if (text === '' && !hasImage(root, 0)) return { html: '', text: '' };
  return { html: blockHtml(root, options, 0), text };
}

function hasImage(node: JSONContent, depth: number): boolean {
  if (depth > MAX_DEPTH) return false;
  if (node.type === 'image') return true;
  return children(node).some((child) => hasImage(child, depth + 1));
}

/** Owned blob ids of the document's inline images, in order of first use. */
export function docImageBlobIds(doc: JSONContent | null | undefined): string[] {
  const out: string[] = [];
  const walk = (node: JSONContent, depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (node.type === 'image') {
      const id: unknown = node.attrs?.blobId;
      if (typeof id === 'string' && !out.includes(id)) out.push(id);
    }
    for (const child of children(node)) walk(child, depth + 1);
  };
  if (doc && typeof doc === 'object') walk(doc, 0);
  return out;
}

/** `{{variable}}` names left anywhere in the document (text and attributes) and the subject. */
export function unresolvedVariables(doc: JSONContent | null | undefined, subject = ''): string[] {
  const out: string[] = [];
  const pattern = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
  const scan = (value: string) => {
    for (const match of value.matchAll(pattern)) if (!out.includes(match[1]!)) out.push(match[1]!);
  };
  scan(subject);
  const walk = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH * 2) return;
    if (typeof value === 'string') scan(value);
    else if (Array.isArray(value)) value.forEach((v) => walk(v, depth + 1));
    else if (value && typeof value === 'object')
      Object.values(value as Record<string, unknown>).forEach((v) => walk(v, depth + 1));
  };
  walk(doc, 0);
  return out;
}
