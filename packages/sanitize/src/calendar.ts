// SPDX-License-Identifier: AGPL-3.0-only

// The calendar profile: event and invitation descriptions (untrusted provider HTML: Graph
// `body`, Google `description`) rendered inline in the app, not in an iframe. So it is the
// strictest profile: text, links and basic formatting only. No images or other remote
// resources, no styles or classes, no ids or names (inline markup must not be able to clobber
// the app's DOM), no forms, media or embedded content. Links keep http(s), `mailto:` and `tel:`
// targets and get `rel="noopener noreferrer nofollow"`; the app opens them in the system
// browser. The plain-text form comes from the same cleaned tree.
import createDOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';
import { exceedsDepth } from './sanitizer.ts';
import { elementToText } from './text.ts';
import { normalise } from './urls.ts';

export const CALENDAR_ALLOWED_TAGS = [
  'a',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'br',
  'p',
  'div',
  'span',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'code',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
] as const;

/** Input larger than this (characters) is not rendered as HTML (`too-large`). */
export const CALENDAR_MAX_INPUT_CHARS = 256 * 1024;
/** Nesting deeper than this is not rendered as HTML (`too-deep`). */
export const CALENDAR_MAX_DEPTH = 64;

export type CalendarSanitizeResult =
  | {
      ok: true;
      /** An HTML fragment of the allowed tags; safe to insert into the app's DOM. */
      html: string;
      /** The same content as text, `\n` line endings. */
      text: string;
    }
  | { ok: false; reason: 'too-large' | 'too-deep' | 'error' };

export interface CalendarSanitizer {
  readonly policyVersion: string;
  /** Synchronous; in loops yield to the event loop between descriptions (see README). */
  sanitize(html: string): CalendarSanitizeResult;
}

export interface CreateCalendarSanitizerOptions {
  policyVersion?: string;
  /** DOM window for DOMPurify; defaults to its own jsdom window. Must pass the canary. */
  window?: unknown;
}

type WindowLike = Parameters<typeof createDOMPurify>[0];

const LINK = /^(https?:\/\/|mailto:|tel:)/i;

/** A link target the profile keeps, as the URL parser serializes it; null otherwise. */
function linkTarget(raw: string): string | null {
  const url = normalise(raw);
  if (!LINK.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      // Credentials in a link only serve to disguise its host.
      if (parsed.username || parsed.password) return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

const CANARY =
  '<p id="x" class="y" style="color:red">ok</p><img src="https://t.example/p.png">' +
  '<script>alert(1)</script><a href="javascript:alert(1)">j</a><form><input name="q"></form>' +
  '<svg><a href="https://e.example">s</a></svg><style>p{}</style>';

export function createCalendarSanitizer(
  options: CreateCalendarSanitizerOptions = {},
): CalendarSanitizer {
  const purify = createDOMPurify((options.window ?? new JSDOM('').window) as WindowLike);
  if (purify.isSupported !== true) {
    throw new Error('DOMPurify is not supported on this DOM: refusing to sanitize HTML');
  }
  let depths = new WeakMap<Node, number>();
  let tooDeep = false;
  purify.addHook('uponSanitizeElement', (node) => {
    const depth = (depths.get(node.parentNode as Node) ?? 0) + 1;
    depths.set(node, depth);
    if (depth > CALENDAR_MAX_DEPTH) tooDeep = true;
  });
  purify.addHook('afterSanitizeAttributes', (el) => {
    if (!el.getAttribute) return;
    if (el.tagName.toLowerCase() !== 'a') return;
    const href = el.getAttribute('href');
    const target = href === null ? null : linkTarget(href);
    if (target) {
      el.setAttribute('href', target);
      el.setAttribute('rel', 'noopener noreferrer nofollow');
    } else {
      el.removeAttribute('href');
    }
  });
  const config = {
    ALLOWED_TAGS: [...CALENDAR_ALLOWED_TAGS],
    ALLOWED_ATTR: ['href'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    KEEP_CONTENT: true,
    RETURN_DOM: true,
    // Text of these is never shown (DOMPurify's defaults plus what only renders as chrome).
    FORBID_CONTENTS: [
      'script',
      'style',
      'template',
      'noscript',
      'title',
      'head',
      'svg',
      'math',
      'select',
      'textarea',
      'iframe',
      'object',
      'embed',
    ],
  };

  const sanitize = (html: string): CalendarSanitizeResult => {
    if (html.length > CALENDAR_MAX_INPUT_CHARS) return { ok: false, reason: 'too-large' };
    if (exceedsDepth(html)) return { ok: false, reason: 'too-deep' };
    depths = new WeakMap();
    tooDeep = false;
    try {
      const root = purify.sanitize(html, config) as unknown as Element;
      if (tooDeep) return { ok: false, reason: 'too-deep' };
      return { ok: true, html: root.innerHTML, text: elementToText(root) };
    } catch (error) {
      if (error instanceof RangeError) return { ok: false, reason: 'error' };
      throw error;
    }
  };

  const canary = sanitize(CANARY);
  if (
    !canary.ok ||
    !canary.html.includes('<p>ok</p>') ||
    /<img|<script|<form|<input|<svg|<style|alert|id=|class=|style=|javascript:|https:\/\/e\.example/i.test(
      canary.html,
    )
  ) {
    throw new Error('Calendar HTML sanitizer canary failed: refusing to sanitize HTML');
  }

  return { policyVersion: options.policyVersion ?? '1', sanitize };
}
