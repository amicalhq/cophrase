// SPDX-License-Identifier: AGPL-3.0-only

// URL classification and CSS neutralising. Everything here is pure; per-call state is passed in.

export type RewriteKind = 'cid' | 'attachment';

export interface RewriteContext {
  /** Caller's rewriter. Only reached through {@link rewriteChecked}. */
  rewriteUrl: (kind: RewriteKind, ref: string) => string;
  /** Rewriter results must match this or the URL is dropped. */
  urlPattern: RegExp;
  remoteImages: 'block' | 'allow';
  /**
   * In `allow` mode, replaces each remote image URL with the caller's proxied URL. Results must
   * match `urlPattern` or the image is dropped.
   */
  proxyImage?: ((url: string) => string) | undefined;
  /** Number of remote image references seen so far. */
  remoteCount: number;
  /** Characters of CSS this message may still use. */
  cssBudget: number;
  /** URLs written into CSS by the sanitizer; the final CSS check accepts nothing else. */
  emitted: Set<string>;
  /**
   * Replaces {@link resolveImageUrl} for CSS `url()` (the outgoing profile). Null drops the whole
   * declaration instead of substituting a placeholder.
   */
  resolveCssImage?: (raw: string) => string | null;
}

export const DEFAULT_URL_PATTERN = /^cophrase:\/\/[^\s,"'()\\<>]{1,2040}$/;
export const MAX_CSS_BYTES = 256 * 1024;

/**
 * Encodes a reference for use as one URL path segment: nothing outside `[A-Za-z0-9_-]` and
 * percent escapes survives, so `/`, `,`, `..`, quotes and parentheses cannot reach the rewriter raw.
 */
export function encodeRef(ref: string): string {
  return encodeURIComponent(ref).replace(
    /[!'()*~.]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

/** Calls the caller's rewriter with an encoded ref and validates what comes back. */
export function rewriteChecked(ctx: RewriteContext, kind: RewriteKind, ref: string): string | null {
  if (!ref || ref.length > 512) return null;
  const out = ctx.rewriteUrl(kind, encodeRef(ref));
  return typeof out === 'string' && ctx.urlPattern.test(out) ? out : null;
}

/** 1x1 transparent GIF used in place of blocked remote images. */
export const PLACEHOLDER_IMAGE =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const SAFE_DATA_IMAGE = /^data:image\/(png|gif|jpe?g|webp);base64,[a-z0-9+/=\s]+$/i;
const MAX_DATA_IMAGE = 256 * 1024;
const MAX_ORIGINAL_URL = 2048;

export interface ImageResolution {
  /** Value for the attribute or CSS url(); null means drop it. */
  value: string | null;
  /** Remote image that was blocked and is safe to remember in `data-cophrase-src`. */
  blockedOriginal?: string;
}

function decodeRef(ref: string): string {
  const bare = ref.replace(/^<|>$/g, '');
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
}

/** Browsers drop tab/newline anywhere in a URL and trim leading/trailing C0 controls and space. */
export function normalise(raw: string): string {
  // eslint-disable-next-line no-control-regex -- C0 controls are exactly what browsers trim
  return raw.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
}

/**
 * Resolves an image-like URL (img src, background, CSS url()). `cid:` and `attachment:` go through
 * the caller's rewriter; remote http(s) and protocol-relative URLs are blocked or upgraded to
 * https; small base64 raster data URIs are kept; relative and every other scheme are dropped
 * (a relative URL would resolve against the embedding app inside a srcdoc iframe).
 */
export function resolveImageUrl(raw: string, ctx: RewriteContext): ImageResolution {
  const url = normalise(raw);
  const scheme = /^(cid|attachment):/i.exec(url);
  if (scheme) {
    const ref = decodeRef(url.slice(scheme[0].length));
    return { value: rewriteChecked(ctx, scheme[1]!.toLowerCase() as RewriteKind, ref) };
  }
  if (/^(https?:|[/\\][/\\])/i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(/^[/\\]/.test(url) ? `https:${url}` : url);
    } catch {
      return { value: null };
    }
    ctx.remoteCount++;
    if (ctx.remoteImages === 'allow' && ctx.proxyImage) {
      // The proxy fetches the URL as written (it may use http on port 80); the client loads
      // only the proxied URL.
      const proxied = ctx.proxyImage(parsed.href);
      return {
        value: typeof proxied === 'string' && ctx.urlPattern.test(proxied) ? proxied : null,
      };
    }
    // http is upgraded to https (mixed content is never fetched; most hosts serve both).
    parsed.protocol = 'https:';
    if (ctx.remoteImages === 'allow') return { value: parsed.href };
    const original = parsed.href.length <= MAX_ORIGINAL_URL ? parsed.href : undefined;
    return { value: PLACEHOLDER_IMAGE, blockedOriginal: original };
  }
  if (SAFE_DATA_IMAGE.test(url) && url.length < MAX_DATA_IMAGE) return { value: url };
  return { value: null };
}

export function resolveSrcset(srcset: string, ctx: RewriteContext): string {
  return srcset
    .split(',')
    .map((candidate) => {
      const [u, descriptor] = candidate.trim().split(/\s+/, 2);
      if (!u) return '';
      const r = resolveImageUrl(u, ctx).value;
      // A blocked remote candidate must not become a placeholder candidate.
      if (!r || r === PLACEHOLDER_IMAGE) return '';
      return `${r}${descriptor ? ` ${descriptor}` : ''}`;
    })
    .filter(Boolean)
    .join(', ');
}

/** Links: http(s), mailto, tel and in-page anchors; `attachment:` goes through the rewriter. */
export function resolveLink(raw: string, ctx: RewriteContext): string | null {
  const url = normalise(raw);
  if (/^(https?:|mailto:|tel:)/i.test(url)) return url;
  if (url.startsWith('#')) return url;
  const att = /^attachment:/i.exec(url);
  if (att) {
    const ref = decodeRef(url.slice(att[0].length));
    return rewriteChecked(ctx, 'attachment', ref);
  }
  return null;
}

function cssString(value: string): string {
  // Percent-encoding keeps the URL equivalent while making it inert inside a CSS string.
  return value.replace(
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is encoded
    /[\\"()<>\u0000-\u001f\u007f]/g,
    (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`,
  );
}

/** A CSS `url("…")` token for a value produced by the caller or a placeholder. */
export function cssUrl(value: string): string {
  return `url("${cssString(value)}")`;
}
