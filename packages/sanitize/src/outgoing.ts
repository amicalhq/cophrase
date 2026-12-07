// SPDX-License-Identifier: AGPL-3.0-only

// The outgoing profile: HTML the user is about to send (their own editor output, pasted HTML,
// signatures, quoted originals). Nothing that can run, navigate or submit survives, and no
// reference that only means something on this device or to this server leaves it: `cid:`
// references stay only for parts attached to the message, and `cophrase:`, `blob:`,
// `attachment:` URLs and URLs on a local origin (the API serving blobs) become `cid:` references
// to attached parts or are dropped. Remote images are kept exactly as written (a quoted
// newsletter keeps its pictures). The plain-text alternative is derived from the result.
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { rewriteCss } from './css.ts';
import { ALLOWED_ATTR, ALLOWED_TAGS, FORBID_TAGS, STRUCTURE_TAGS } from './policy.ts';
import { MAX_DEPTH, exceedsDepth } from './sanitizer.ts';
import { elementToText } from './text.ts';
import { MAX_CSS_BYTES, normalise, type RewriteContext } from './urls.ts';

/** A reference that must not leave as written. */
export interface LocalRef {
  /**
   * - `cid`: a `cid:` reference; `value` is the decoded Content-ID.
   * - `cophrase`, `blob`, `attachment`: a URL with that scheme; `value` is the whole URL.
   * - `origin`: an http(s) URL on one of `localOrigins`, or on any host with a path matching
   *   `localPaths`; `value` is the whole URL.
   */
  kind: 'cid' | 'cophrase' | 'blob' | 'attachment' | 'origin';
  value: string;
  /** Where it was found: an image source (`src`, `background`, CSS) or a link. */
  usage: 'image' | 'link';
}

export interface OutgoingSanitizeOptions {
  /**
   * Maps a local reference to the Content-ID of a part attached to this message, or null to
   * drop it. Links to local references are always dropped (the callback is not asked).
   * A returned Content-ID that is not a plain `addr-spec`-like token is treated as null.
   */
  resolveLocal: (ref: LocalRef) => string | null;
  /**
   * Origins whose http(s) URLs are local, e.g. `https://mail.example.com` where the server
   * serves blobs (`https://mail.example.com/v1/...`). Loopback hosts and `*.localhost` are
   * always local and always dropped.
   */
  localOrigins?: readonly string[];
  /**
   * Paths that are local on any host, e.g. `/^\/v1\/blobs\//` for a server that may be reached
   * under names not listed in `localOrigins` (fails closed). Matched against the path as written
   * and percent-decoded, lowercased.
   */
  localPaths?: readonly RegExp[];
}

export type OutgoingResult =
  | {
      ok: true;
      /** Body content (no `<html>`, `<head>` or `<style>`), safe to put into the MIME HTML part. */
      html: string;
      /** The text/plain alternative, `\n` line endings, no other control characters. */
      text: string;
      /** Content-IDs referenced as `cid:` in `html`, in order of first use. */
      contentIds: string[];
      /** Local references removed (not attached, or links). */
      dropped: number;
    }
  | {
      /** Over the size or nesting caps (or the parser overflowed): send text instead. */
      ok: false;
      reason: 'too-large' | 'too-deep' | 'error';
    };

export interface OutgoingSanitizer {
  readonly policyVersion: string;
  /** Synchronous; in loops yield to the event loop between messages (see README). */
  sanitize(html: string, options: OutgoingSanitizeOptions): OutgoingResult;
}

export interface CreateOutgoingSanitizerOptions {
  policyVersion?: string;
  /** DOM window for DOMPurify; defaults to its own jsdom window. Must pass the canary. */
  window?: unknown;
}

/** Input larger than this (characters) is refused (`too-large`). */
export const OUTGOING_MAX_INPUT_CHARS = 8 * 1024 * 1024;

/** Content-IDs we are willing to write into a `cid:` URL (RFC 2392 `addr-spec`-ish). */
const CONTENT_ID = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.@]{1,250}$/;

const LOCAL_SCHEME = /^(cid|cophrase|blob|attachment):/i;
// Values found anywhere in an attribute after rewriting mean a local reference slipped through.
const LOCAL_ANYWHERE = /(?:^|[\s"'(,=])(?:cophrase|blob|attachment|file|javascript|vbscript):/i;

/** Attributes whose values are only ever displayed as text. */
const TEXT_ATTRIBUTES = new Set(['alt', 'title', 'aria-label', 'summary', 'abbr']);

type WindowLike = Parameters<typeof createDOMPurify>[0];

interface CallState {
  options: OutgoingSanitizeOptions;
  /** Hostnames of `localOrigins`. */
  hosts: Set<string>;
  contentIds: string[];
  dropped: number;
  css: RewriteContext;
}

/** Lowercase, brackets and trailing dots removed: `LOCALHOST..` and `localhost` are one host. */
function canonicalHost(host: string): string {
  let h = host.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  let end = h.length;
  while (end > 0 && h.charCodeAt(end - 1) === 46) end--;
  return h.slice(0, end);
}

function isLoopbackHost(host: string): boolean {
  const h = canonicalHost(host);
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '0.0.0.0' ||
    h === '::' ||
    h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) ||
    /^::ffff:127\./.test(h) ||
    /^0*7f[0-9a-f]{2}:/.test(h.replace(/^::ffff:/, ''))
  );
}

/** The hostname of a local origin; matched whatever the scheme or port (fails closed). */
function hostOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? canonicalHost(url.hostname)
      : null;
  } catch {
    return null;
  }
}

function decodeCid(value: string): string {
  const bare = value.replace(/^<|>$/g, '');
  try {
    return decodeURIComponent(bare).replace(/^<|>$/g, '');
  } catch {
    return bare;
  }
}

/** The `cid:` URL for a Content-ID (only `%` needs escaping in the accepted alphabet). */
function cidUrl(contentId: string): string {
  return `cid:${contentId.replace(/%/g, '%25')}`;
}

/**
 * Resolves a URL in the outgoing profile. Images: remote http(s) kept (as the URL parser
 * serializes them; protocol-relative becomes https), local references mapped to `cid:` or dropped, everything
 * else (relative, `data:`, `file:`, scripts) dropped. Links: http(s), `mailto:`, `tel:` and
 * in-page anchors kept, local references and everything else dropped.
 */
function resolveUrl(raw: string, usage: 'image' | 'link', state: CallState): string | null {
  const url = normalise(raw);
  if (url === '') return null;
  const local = LOCAL_SCHEME.exec(url);
  if (local) {
    const scheme = local[1]!.toLowerCase() as 'cid' | 'cophrase' | 'blob' | 'attachment';
    return mapLocal(
      {
        kind: scheme,
        value: scheme === 'cid' ? decodeCid(url.slice(local[0].length)) : url,
        usage,
      },
      state,
    );
  }
  if (usage === 'link' && (/^(mailto|tel):/i.test(url) || url.startsWith('#'))) return url;
  if (/^(https?:|[/\\][/\\])/i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(/^[/\\]/.test(url) ? `https:${url}` : url);
    } catch {
      state.dropped++;
      return null;
    }
    if (isLoopbackHost(parsed.hostname)) {
      state.dropped++;
      return null;
    }
    if (state.hosts.has(canonicalHost(parsed.hostname)) || localPath(parsed, state)) {
      return mapLocal({ kind: 'origin', value: parsed.href, usage }, state);
    }
    // Re-serialized by the URL parser, so what leaves is exactly what was checked.
    return parsed.href;
  }
  return null;
}

/** Whether the URL's path (as written or percent-decoded, lowercased) is a local path. */
function localPath(url: URL, state: CallState): boolean {
  const paths = state.options.localPaths;
  if (!paths || paths.length === 0) return false;
  const written = url.pathname.toLowerCase();
  let decoded = written;
  try {
    decoded = decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    // Malformed escapes: judged as written.
  }
  return paths.some((p) => {
    p.lastIndex = 0;
    if (p.test(written)) return true;
    p.lastIndex = 0;
    return p.test(decoded);
  });
}

function mapLocal(ref: LocalRef, state: CallState): string | null {
  if (ref.usage === 'link') {
    state.dropped++;
    return null;
  }
  const contentId = state.options.resolveLocal(ref);
  if (typeof contentId !== 'string' || !CONTENT_ID.test(contentId)) {
    state.dropped++;
    return null;
  }
  if (!state.contentIds.includes(contentId)) state.contentIds.push(contentId);
  return cidUrl(contentId);
}

const CANARY =
  '<p>ok</p><img src="x" onerror="alert(1)"><script>alert(1)</script>' +
  '<img src="cophrase://mail/blobs/x"><a href="javascript:alert(1)">j</a>';

export function createOutgoingSanitizer(
  options: CreateOutgoingSanitizerOptions = {},
): OutgoingSanitizer {
  const purify = createDOMPurify((options.window ?? new JSDOM('').window) as WindowLike);
  if (purify.isSupported !== true) {
    throw new Error('DOMPurify is not supported on this DOM: refusing to sanitize HTML');
  }

  let state: CallState | null = null;
  const current = (): CallState => {
    if (!state) throw new Error('sanitizer hook ran outside sanitize()');
    return state;
  };

  let depths = new WeakMap<Node, number>();
  let tooDeep = false;
  purify.addHook('uponSanitizeElement', (node) => {
    const depth = (depths.get(node.parentNode as Node) ?? 0) + 1;
    depths.set(node, depth);
    if (depth > MAX_DEPTH) tooDeep = true;
  });
  purify.addHook('afterSanitizeAttributes', (el) => {
    if (!el.getAttribute) return;
    const s = current();
    const tag = el.tagName.toLowerCase();
    // Never fetched and never useful in sent mail, but they can carry a local URL.
    el.removeAttribute('srcset');
    el.removeAttribute('cite');
    const style = el.getAttribute('style');
    if (style) {
      const css = rewriteCss(style, s.css, 'declarations');
      if (css) el.setAttribute('style', css);
      else el.removeAttribute('style');
    }
    const bg = el.getAttribute('background');
    if (bg !== null) {
      const r = resolveUrl(bg, 'image', s);
      if (r) el.setAttribute('background', r);
      else el.removeAttribute('background');
    }
    if (tag === 'img') {
      const src = el.getAttribute('src');
      const r = src === null ? null : resolveUrl(src, 'image', s);
      if (r) el.setAttribute('src', r);
      else el.removeAttribute('src');
    } else el.removeAttribute('src');
    if (tag === 'a') {
      const href = el.getAttribute('href');
      const r = href === null ? null : resolveUrl(href, 'link', s);
      if (r) el.setAttribute('href', r);
      else el.removeAttribute('href');
    } else el.removeAttribute('href');
  });

  const config = {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ALLOWED_TAGS: [...ALLOWED_TAGS.filter((t) => t !== 'style'), ...STRUCTURE_TAGS],
    ALLOWED_ATTR: [...ALLOWED_ATTR],
    // Local schemes must reach the hook (to become `cid:`), so they pass DOMPurify's check.
    ALLOWED_URI_REGEXP:
      /^(?:(?:https?|mailto|tel|cid|attachment|cophrase|blob):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
    FORBID_TAGS: [...FORBID_TAGS, 'style', 'base', 'meta', 'link'],
    KEEP_CONTENT: true,
    ALLOW_DATA_ATTR: false,
  };

  const sanitize = (html: string, opts: OutgoingSanitizeOptions): OutgoingResult => {
    if (state) throw new Error('sanitize() is not re-entrant: do not call it from resolveLocal');
    if (html.length > OUTGOING_MAX_INPUT_CHARS) return { ok: false, reason: 'too-large' };
    if (exceedsDepth(html)) return { ok: false, reason: 'too-deep' };
    const hosts = new Set<string>();
    for (const o of opts.localOrigins ?? []) {
      const host = hostOf(o);
      if (host) hosts.add(host);
    }
    const call: CallState = {
      options: opts,
      hosts,
      contentIds: [],
      dropped: 0,
      css: {
        rewriteUrl: () => '',
        urlPattern: /$^/,
        remoteImages: 'allow',
        remoteCount: 0,
        cssBudget: MAX_CSS_BYTES,
        emitted: new Set(),
      },
    };
    call.css.resolveCssImage = (raw) => resolveUrl(raw, 'image', call);
    state = call;
    depths = new WeakMap();
    tooDeep = false;
    try {
      const root = purify.sanitize(html, config) as unknown as Element;
      if (tooDeep) return { ok: false, reason: 'too-deep' };
      const body = root.querySelector('body') ?? root;
      call.dropped += verifyNoLocal(body, call);
      return {
        ok: true,
        html: body.innerHTML,
        text: elementToText(body),
        contentIds: call.contentIds,
        dropped: call.dropped,
      };
    } catch (error) {
      if (error instanceof RangeError) return { ok: false, reason: 'error' };
      throw error;
    } finally {
      state = null;
    }
  };

  const canary = sanitize(CANARY, { resolveLocal: () => null });
  if (
    !canary.ok ||
    !canary.html.includes('<p>ok</p>') ||
    /onerror|<script|alert|cophrase:|javascript:/i.test(canary.html)
  ) {
    throw new Error('Outgoing HTML sanitizer canary failed: refusing to sanitize HTML');
  }

  return { policyVersion: options.policyVersion ?? '1', sanitize };
}

/**
 * Last check on the cleaned tree: no attribute may still name a local scheme, a local origin
 * or a loopback host, wherever it is (the hooks should have removed them all; this fails
 * closed if a path was missed). Returns how many attributes it removed.
 */
function verifyNoLocal(root: Element, state: CallState): number {
  let removed = 0;
  const elements = [root, ...Array.from(root.querySelectorAll('*'))];
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      // Shown as text, never fetched or followed: a URL written there is just words.
      if (TEXT_ATTRIBUTES.has(attr.name.toLowerCase())) continue;
      const lower = attr.value.toLowerCase();
      if (
        LOCAL_ANYWHERE.test(attr.value) ||
        namesLocalHost(attr.value, state) ||
        // Text backstop for whatever the URL parser reads differently.
        [...state.hosts].some((host) => lower.includes(`//${host}`)) ||
        /(?:^|[\s"'(,=])(?:https?:)?[/\\]{2}(?:localhost|127\.|\[::1\])/i.test(attr.value)
      ) {
        el.removeAttribute(attr.name);
        removed++;
      }
    }
  }
  return removed;
}

// Where an http(s) or scheme-relative URL may start inside a value, also nested in another
// URL's query (`https://a.test/?next=https://local/...`).
const URL_START = /https?:|[/\\]{2}/gi;
const URL_END = /[\s"'()<>]/;
const MAX_URL_CANDIDATES = 64;
const MAX_CANDIDATE_CHARS = 2048;

/**
 * Whether any URL in the value points at a local origin's host or a loopback host. Values with
 * more candidates than the cap count as local (fail closed, and bounded work).
 */
function namesLocalHost(value: string, state: CallState): boolean {
  let seen = 0;
  for (const m of value.matchAll(URL_START)) {
    if (++seen > MAX_URL_CANDIDATES) return true;
    const rest = value.slice(m.index, m.index + MAX_CANDIDATE_CHARS);
    const end = rest.search(URL_END);
    const candidate = end < 0 ? rest : rest.slice(0, end);
    let url: URL;
    try {
      url = new URL(/^[/\\]/.test(candidate) ? `https:${candidate}` : candidate);
    } catch {
      continue;
    }
    if (
      isLoopbackHost(url.hostname) ||
      state.hosts.has(canonicalHost(url.hostname)) ||
      localPath(url, state)
    )
      return true;
  }
  return false;
}
