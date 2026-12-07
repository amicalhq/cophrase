// SPDX-License-Identifier: AGPL-3.0-only

import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { ALLOWED_ATTR, ALLOWED_TAGS, FORBID_TAGS, STRUCTURE_TAGS } from './policy.ts';
import { rewriteCss } from './css.ts';
import {
  DEFAULT_URL_PATTERN,
  MAX_CSS_BYTES,
  cssUrl,
  resolveImageUrl,
  resolveLink,
  resolveSrcset,
  type RewriteContext,
  type RewriteKind,
} from './urls.ts';

export interface SanitizeOptions {
  /**
   * Maps a `cid:` Content-ID or an `attachment:` reference to a URL the reader can load. `ref` is
   * already encoded as one URL path segment (`encodeURIComponent` plus `. ! ' ( ) * ~`), so it can
   * be appended to a path as is; `decodeURIComponent` it for lookups. The returned URL must match
   * the sanitizer's `urlPattern` (default `cophrase://` followed by no whitespace, comma, quote,
   * parenthesis, backslash or angle bracket); anything else is dropped, so a rewriter can never
   * put `javascript:` into an `href` or `src`. Called synchronously, many times per message.
   * It must not call `sanitize` (re-entrancy throws) and an exception it throws propagates.
   */
  rewriteUrl: (kind: RewriteKind, ref: string) => string;
  /**
   * `block` replaces remote images with a transparent placeholder; `allow` keeps them (https).
   * "Load images" in a reader means re-sanitizing in `allow` mode (and pairing it with a
   * `buildFrameDocument` that allows images): `data-cophrase-src` only records blocked `img` sources,
   * not `background` or CSS images, so it cannot rebuild the message by itself.
   */
  remoteImages: 'block' | 'allow';
  /**
   * In `allow` mode, maps each remote image URL (`http:` or `https:`, as written) to a proxied
   * URL (such as the server's image proxy), so the reader never loads the remote host itself.
   * Results must match the sanitizer's `urlPattern`, like `rewriteUrl`'s; anything else drops the
   * image. Without it, allowed remote images keep their URL, upgraded to `https:`.
   */
  proxyImage?: (url: string) => string;
}

export type UnrenderableReason = 'too-large' | 'too-deep' | 'error';

export type SanitizeResult =
  | {
      unrenderable: false;
      /** HTML fragment: `<style>` blocks followed by one `div.cophrase-body`. Not a document. */
      html: string;
      /** Remote image references found (blocked or allowed, depending on the mode). */
      remoteImages: number;
    }
  | {
      /** Input beyond the size or nesting caps (or that overflowed the parser). Show text/plain. */
      unrenderable: true;
      reason: UnrenderableReason;
      html: '';
      remoteImages: 0;
    };

export interface SanitizeManyOptions {
  /** Yield to the event loop after this many messages. Default 20. */
  yieldEvery?: number;
}

export interface Sanitizer {
  readonly policyVersion: string;
  /**
   * Synchronous and CPU-bound. In a loop over many messages use {@link Sanitizer.sanitizeMany}:
   * jsdom keeps weak references that only get collected when the event loop turns, so a tight
   * synchronous loop grows memory without bound.
   */
  sanitize(html: string, options: SanitizeOptions): SanitizeResult;
  /** Sanitizes in order, yielding to the event loop every `yieldEvery` messages. */
  sanitizeMany(
    items: Iterable<{ html: string; options: SanitizeOptions }>,
    options?: SanitizeManyOptions,
  ): Promise<SanitizeResult[]>;
}

export interface CreateSanitizerOptions {
  /** Stored by callers next to cached output so a policy change invalidates it. */
  policyVersion: string;
  /**
   * DOM window DOMPurify runs on. Defaults to one long-lived jsdom window. Only a spec-compliant
   * DOM is acceptable: the window is rejected unless DOMPurify reports support and the canary
   * passes.
   */
  window?: unknown;
  /** Allowed shape of `rewriteUrl` results. Default: `cophrase://` URLs without unsafe characters. */
  urlPattern?: RegExp;
}

/** Input larger than this (characters) is `unrenderable`. */
export const MAX_INPUT_CHARS = 2 * 1024 * 1024;
/** Element nesting deeper than this is `unrenderable`. */
export const MAX_DEPTH = 256;

const VOID_OR_IMPLIED = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
  'p',
  'li',
  'dt',
  'dd',
  'tr',
  'td',
  'th',
  'thead',
  'tbody',
  'tfoot',
  'option',
  'optgroup',
  'colgroup',
  'caption',
  'rt',
  'rp',
]);

/**
 * Cheap pre-scan, before any DOM exists: approximate element nesting depth, so
 * obviously deep input never reaches the parser. It is not authoritative (comments,
 * raw text and foreign content can fool it); the post-parse depth hook is.
 */
export function exceedsDepth(html: string): boolean {
  const open: string[] = [];
  let foreign = 0;
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9:-]*)[^>]*?(\/?)>/gi)) {
    const name = m[2]!.toLowerCase();
    if (VOID_OR_IMPLIED.has(name)) continue;
    if (m[1]) {
      const at = open.lastIndexOf(name);
      if (at < 0) continue;
      for (let i = open.length - 1; i >= at; i--)
        if (open[i] === 'svg' || open[i] === 'math') foreign--;
      open.length = at;
    } else if (m[3] && foreign > 0) continue;
    else {
      open.push(name);
      if (name === 'svg' || name === 'math') foreign++;
      if (open.length > MAX_DEPTH) return true;
    }
  }
  return false;
}

/** Class of the wrapper that replaces `<body>` in the returned fragment. */
export const BODY_CLASS = 'cophrase-body';

const CANARY = '<p>ok</p><img src="x" onerror="alert(1)"><script>alert(1)</script>';
const COLOR = /^[#\w(),.\s%-]{1,64}$/;

type WindowLike = Parameters<typeof createDOMPurify>[0];

export function createSanitizer(options: CreateSanitizerOptions): Sanitizer {
  const urlPattern = options.urlPattern ?? DEFAULT_URL_PATTERN;
  const purify = createDOMPurify((options.window ?? new JSDOM('').window) as WindowLike);
  // DOMPurify returns its input unchanged on a DOM it cannot use; refuse to run at all.
  if (purify.isSupported !== true) {
    throw new Error('DOMPurify is not supported on this DOM: refusing to sanitize HTML');
  }

  // Per-call state read by the hooks; sanitize() is synchronous so this cannot interleave.
  let ctx: RewriteContext | null = null;
  const current = (): RewriteContext => {
    if (!ctx) throw new Error('sanitizer hook ran outside sanitize()');
    return ctx;
  };

  // Authoritative depth cap on the parsed tree (the string pre-scan is only a cheap first gate).
  // Elements arrive in document order, so a parent's depth is always known before its children.
  let depths = new WeakMap<Node, number>();
  let tooDeep = false;
  purify.addHook('uponSanitizeElement', (node, data) => {
    const depth = (depths.get(node.parentNode as Node) ?? 0) + 1;
    depths.set(node, depth);
    if (depth > MAX_DEPTH) tooDeep = true;
    if (data.tagName === 'style' && node.textContent)
      node.textContent = rewriteCss(styleSheetText(node as Element), current(), 'sheet');
  });
  purify.addHook('afterSanitizeAttributes', (el) => {
    if (!el.getAttribute) return;
    const c = current();
    const tag = el.tagName.toLowerCase();
    const style = el.getAttribute('style');
    if (style) el.setAttribute('style', rewriteCss(style, c, 'declarations'));
    const bg = el.getAttribute('background');
    if (bg) {
      const r = resolveImageUrl(bg, c);
      if (r.value) el.setAttribute('background', r.value);
      else el.removeAttribute('background');
    }
    if (tag === 'img') {
      const src = el.getAttribute('src');
      const start = c.remoteCount;
      if (src) {
        const r = resolveImageUrl(src, c);
        if (r.value) el.setAttribute('src', r.value);
        else el.removeAttribute('src');
        if (r.blockedOriginal) el.setAttribute('data-cophrase-src', r.blockedOriginal);
      }
      const afterSrc = c.remoteCount;
      const srcset = el.getAttribute('srcset');
      if (srcset) {
        const rewritten = resolveSrcset(srcset, c);
        // One image counts once, however many of its sources are remote.
        c.remoteCount = afterSrc > start ? afterSrc : Math.min(c.remoteCount, start + 1);
        if (rewritten) el.setAttribute('srcset', rewritten);
        else el.removeAttribute('srcset');
      }
    } else el.removeAttribute('srcset');
    if (tag === 'a') {
      const href = el.getAttribute('href');
      const safe = href ? resolveLink(href, c) : null;
      if (safe) {
        el.setAttribute('href', safe);
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer nofollow');
      } else el.removeAttribute('href');
    }
  });

  const config = {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ALLOWED_TAGS: [...ALLOWED_TAGS, ...STRUCTURE_TAGS],
    ALLOWED_ATTR: [...ALLOWED_ATTR, 'srcset'],
    // DOMPurify tests every attribute that is not "URI safe" against this regexp, not only URLs,
    // so it keeps the default's scheme-less alternatives or width/align/... would be dropped.
    ALLOWED_URI_REGEXP:
      /^(?:(?:https?|mailto|tel|cid|attachment):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
    FORBID_TAGS,
    ADD_DATA_URI_TAGS: ['img'],
    KEEP_CONTENT: true,
    ALLOW_DATA_ATTR: false,
  };

  const sanitize = (html: string, opts: SanitizeOptions): SanitizeResult => {
    // A rewriter that calls back in would reset the shared state mid-message: fail closed.
    if (ctx) throw new Error('sanitize() is not re-entrant: do not call it from rewriteUrl');
    if (html.length > MAX_INPUT_CHARS) return unrenderable('too-large');
    if (exceedsDepth(html)) return unrenderable('too-deep');
    const state: RewriteContext = {
      rewriteUrl: opts.rewriteUrl,
      urlPattern,
      remoteImages: opts.remoteImages,
      proxyImage: opts.proxyImage,
      remoteCount: 0,
      cssBudget: MAX_CSS_BYTES,
      emitted: new Set(),
    };
    ctx = state;
    depths = new WeakMap();
    tooDeep = false;
    try {
      const root = purify.sanitize(html, config) as unknown as Element;
      // Never serialize a tree deeper than the cap: serializers recurse.
      if (tooDeep) return unrenderable('too-deep');
      return { unrenderable: false, html: toFragment(root), remoteImages: state.remoteCount };
    } catch (error) {
      // A parser stack overflow on pathological input must not take the caller down.
      if (error instanceof RangeError) return unrenderable('error');
      throw error;
    } finally {
      ctx = null;
    }
  };

  const sanitizeMany: Sanitizer['sanitizeMany'] = async (items, manyOptions) => {
    const every = Math.max(1, manyOptions?.yieldEvery ?? 20);
    const results: SanitizeResult[] = [];
    for (const item of items) {
      results.push(sanitize(item.html, item.options));
      if (results.length % every === 0) await new Promise<void>((r) => setImmediate(r));
    }
    return results;
  };

  // Canary: the real pipeline must neutralise a known payload and keep ordinary content.
  const canary = sanitize(CANARY, { rewriteUrl: () => '', remoteImages: 'block' });
  if (
    canary.unrenderable ||
    !canary.html.includes('<p>ok</p>') ||
    /onerror|<script|alert/i.test(canary.html)
  ) {
    throw new Error('HTML sanitizer canary failed: refusing to sanitize HTML');
  }

  return { policyVersion: options.policyVersion, sanitize, sanitizeMany };
}

/**
 * A `<style>` block's CSS with its `media` attribute folded in (`@media <query> { ... }`), since
 * the attribute itself doesn't survive: without this, a `media="(prefers-color-scheme: dark)"`
 * block would apply in light mode too. A query that could break out of the rule drops the block.
 */
export function styleSheetText(style: Element): string {
  const css = style.textContent ?? '';
  const media = style.getAttribute('media')?.trim();
  if (!media || media.toLowerCase() === 'all') return css;
  if (!/^[\w\s(),:.\-/]+$/.test(media) || media.length > 200) return '';
  return `@media ${media}{${css}}`;
}

function unrenderable(reason: UnrenderableReason): SanitizeResult {
  return { unrenderable: true, reason, html: '', remoteImages: 0 };
}

/** Head `<style>` blocks, then the body contents inside a wrapper carrying the body's look. */
function toFragment(root: Element): string {
  const parts: string[] = [];
  const head = root.querySelector('head');
  for (const style of Array.from(head?.querySelectorAll('style') ?? []))
    parts.push(style.outerHTML);
  const body = root.querySelector('body');
  const wrapper = root.ownerDocument.createElement('div');
  const css: string[] = [];
  const cls = [BODY_CLASS];
  if (body) {
    for (const attr of Array.from(body.attributes)) {
      const v = attr.value;
      switch (attr.name) {
        case 'bgcolor':
          if (COLOR.test(v)) css.push(`background-color:${v}`);
          break;
        case 'text':
          if (COLOR.test(v)) css.push(`color:${v}`);
          break;
        case 'background':
          css.push(`background-image:${cssUrl(v)}`);
          break;
        case 'style':
          css.push(v);
          break;
        case 'class':
          cls.push(v);
          break;
        case 'link':
        case 'vlink':
        case 'alink':
        case 'id':
        case 'name':
          break;
        default:
          wrapper.setAttribute(attr.name, v);
      }
    }
    while (body.firstChild) wrapper.appendChild(body.firstChild);
  }
  wrapper.setAttribute('class', cls.join(' '));
  if (css.length) wrapper.setAttribute('style', css.join(';'));
  parts.push(wrapper.outerHTML);
  return parts.join('');
}
