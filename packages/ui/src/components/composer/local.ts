// SPDX-License-Identifier: AGPL-3.0-only

// The composer's content rules that need no editor (no Tiptap import): the node and mark set,
// allowed link schemes and which image sources count as local. The main `@cophrase/ui` entry
// exports these with the serializer; the editor itself loads from `@cophrase/ui/composer`.
import type { JSONContent } from '@tiptap/core';

export type { Editor, JSONContent } from '@tiptap/core';

/** Node types the composer keeps; everything else is reduced to these. */
export const COMPOSER_NODES = [
  'doc',
  'paragraph',
  'text',
  'hardBreak',
  'bulletList',
  'orderedList',
  'listItem',
  'blockquote',
  'image',
] as const;
/** Mark types the composer keeps. */
export const COMPOSER_MARKS = ['bold', 'italic', 'underline', 'strike', 'link'] as const;

/** Link schemes a draft may carry. */
const LINK_SCHEMES = /^(https?:|mailto:)/i;
/** Control characters and spaces, which browsers ignore inside a scheme ("java\tscript:"). */
// eslint-disable-next-line no-control-regex
const SCHEME_NOISE = new RegExp('[\\u0000-\\u0020\\u007f]', 'g');

export function isAllowedLink(href: unknown): href is string {
  if (typeof href !== 'string') return false;
  const compact = href.replace(SCHEME_NOISE, '');
  return compact.length > 0 && compact.length <= 2048 && LINK_SCHEMES.test(compact);
}

const BLOB_ID = /\bblb_[0-9a-z]{26}\b/;
/** Server-relative blob paths: owned blobs and uploads, reader blobs of quoted mail. */
const LOCAL_PATH = /^\/v1\/(?:mail\/)?blobs\/[^\s"'<>\\]+$/;

/**
 * Absolute blob URL prefixes of this app's own server (e.g. `https://api.example/v1/blobs/`),
 * set by the app from its transport. Only these (and server-relative paths and the desktop
 * proxy's `cophrase:` scheme) count as local; any other host is remote, however its path looks.
 */
let localPrefixes: readonly string[] = [];

export function setLocalImagePrefixes(prefixes: readonly string[]) {
  localPrefixes = prefixes.filter((prefix) => /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/./i.test(prefix));
}

/** Whether an image source is local (an owned blob, a quoted message's part, the desktop proxy). */
export function isLocalImage(src: unknown): src is string {
  if (typeof src !== 'string' || src.length > 4096 || /[\s"'<>\\]/.test(src)) return false;
  if (/^cophrase:\/\//i.test(src) || LOCAL_PATH.test(src)) return true;
  return localPrefixes.some((prefix) => {
    if (!src.startsWith(prefix)) return false;
    // No path tricks after the prefix (`..`, encoded slashes).
    const rest = src.slice(prefix.length);
    return !/(^|\/)\.\.?(\/|$)|%2f|%5c/i.test(rest);
  });
}

/** The owned blob an image source points at, if any. */
export function blobIdOf(src: unknown): string | null {
  if (!isLocalImage(src)) return null;
  return BLOB_ID.exec(src)?.[0] ?? null;
}

/** An empty document. */
export const EMPTY_DOC: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

/** Plain text as a document, one paragraph per line. */
export function textToDoc(text: string): JSONContent {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return {
    type: 'doc',
    content: lines.map((line) => ({
      type: 'paragraph',
      ...(line ? { content: [{ type: 'text', text: line }] } : {}),
    })),
  };
}
