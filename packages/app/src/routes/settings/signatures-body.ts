// SPDX-License-Identifier: AGPL-3.0-only

// Signature and template bodies as the settings screens edit them: plain text, one paragraph
// per line, plus inline images (`cid:` of the signature's attachments). They produce the same
// `ComposeBody` the composer's editor will (an editor document, email-safe HTML and text), so
// the composer can open them; the server cleans the HTML again at every send.
import type { ComposeBody, StoredAttachment } from '@cophrase/contracts';

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

interface DocNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
}

/** Text (and inline images) as an editor document, HTML and text. */
export function textToBody(
  text: string,
  images: readonly Pick<StoredAttachment, 'contentId' | 'filename'>[] = [],
): ComposeBody {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop();
  const paragraphs: DocNode[] = lines.map((line) => ({
    type: 'paragraph',
    ...(line === '' ? {} : { content: [{ type: 'text', text: line }] }),
  }));
  const html = lines.map((line) => (line === '' ? '<p><br></p>' : `<p>${escapeHtml(line)}</p>`));
  for (const image of images) {
    if (!image.contentId) continue;
    const src = `cid:${image.contentId}`;
    paragraphs.push({
      type: 'paragraph',
      content: [{ type: 'image', attrs: { src, alt: image.filename } }],
    });
    html.push(`<p><img src="${escapeHtml(src)}" alt="${escapeHtml(image.filename)}"></p>`);
  }
  return {
    doc: { type: 'doc', content: paragraphs },
    html: html.join(''),
    text: lines.join('\n'),
  };
}

/**
 * Whether a stored body is what these plain-text editors produce (paragraphs of unmarked text,
 * line breaks and, for signatures, `cid:` images), so editing it here loses nothing. Anything
 * richer (marks, lists, links, a body with HTML but no editor document) is edited in the
 * composer instead.
 */
export function isPlainBody(
  doc: Record<string, unknown> | null,
  html: string,
  options: { images: boolean },
): boolean {
  if (!doc) return html.trim() === '';
  const root = doc as unknown as DocNode;
  if (root.type !== 'doc' || !Array.isArray(root.content ?? [])) return false;
  return (root.content ?? []).every(
    (block) =>
      block.type === 'paragraph' &&
      (block.content ?? []).every((node) => {
        if (node.type === 'hardBreak') return true;
        if (node.type === 'text') {
          const marks = (node as { marks?: unknown[] }).marks;
          return !marks || marks.length === 0;
        }
        return (
          options.images &&
          node.type === 'image' &&
          typeof node.attrs?.src === 'string' &&
          node.attrs.src.startsWith('cid:')
        );
      }),
  );
}

function docText(node: DocNode): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  return (node.content ?? []).map(docText).join('');
}

/** The editable text of a stored body: from the editor document, else from the HTML. */
export function bodyToText(doc: Record<string, unknown> | null, html: string): string {
  const root = doc as DocNode | null;
  if (root && Array.isArray(root.content)) {
    return root.content
      .filter((node) => !(node.content ?? []).some((child) => child.type === 'image'))
      .map(docText)
      .join('\n');
  }
  if (typeof DOMParser === 'undefined') return html.replace(/<[^>]*>/g, '');
  const parsed = new DOMParser().parseFromString(
    html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n'),
    'text/html',
  );
  return (parsed.body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}
