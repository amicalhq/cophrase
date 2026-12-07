// SPDX-License-Identifier: AGPL-3.0-only

// Website icon discovery for a brand's organizational domain, the first source for its logo
// (BIMI is the fallback: its logos are often wordmarks that don't read in a small circle):
//
// 1. The home page (`https://<org domain>/`), at most 128 KB of it: `apple-touch-icon` links,
//    the web app manifest's icons, then `<link rel=icon>` links. SVG icons are skipped (SVG
//    comes only from BIMI), and so are icons declared smaller than 48 px. Within each group,
//    declared sizes nearest `ICON_LIMITS.idealSide` come first.
// 2. Then `/apple-touch-icon.png` and `/favicon.ico` (an ICO contributes its PNG entries only,
//    sliced out unchanged; BMP entries would need re-encoding).
//
// The avatar is a circle, so a square icon wins: the first square one of at least
// `ICON_LIMITS.goodSide` px is taken at once; otherwise every fetched icon competes, square
// before not, then the size nearest the ideal. A non-square icon is reported as such so the
// caller can prefer BIMI over it.
//
// The home page and the guessed paths stay on the org domain. Links the page declares (and the
// manifest) may point anywhere: site builders host icons on their CDNs (Framer, Shopify, Wix),
// and the page is the domain's own word. Every request still goes through the SSRF-safe fetcher
// with a generic user agent, and every image passes the raster checks with a 48 px floor. At
// most `MAX_ICON_FETCHES` icon requests per domain.
import type { AvatarFetcher } from '../fetch.ts';
import type { AvatarSourceOutcome } from '../source.ts';
import { registrableDomain } from './domains.ts';
import {
  checkRaster,
  icoPngEntries,
  isIco,
  PUBLIC_IMAGE_LIMITS,
  type RasterInfo,
  type RasterType,
} from './image.ts';
import { htmlTags, type HtmlTag } from './tags.ts';

export const ICON_LIMITS = {
  /** HTML read from the home page. */
  maxHtmlBytes: 128 * 1024,
  maxManifestBytes: 64 * 1024,
  /** Icon requests per domain (the page and manifest not counted). */
  maxIconFetches: 6,
  /** The side preferred: sharp in a 28 px circle on a 3x display, without wasting bytes. */
  idealSide: 180,
  /** A square icon at least this big ends the search. */
  goodSide: 120,
  /** Width over height (or the reverse) up to this counts as square. */
  maxSquareAspect: 1.1,
} as const;

interface Candidate {
  url: string;
  /** Larger declared side, when declared. */
  size: number | undefined;
}

const LINK_TAGS = new Set(['link', 'base']);

/** Attributes of a scanned tag, decoded of the common entities (first of each name wins). */
function attributes(tag: HtmlTag): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of tag.attributes) {
    if (!out.has(a.name) && a.value !== undefined) out.set(a.name, decodeEntities(a.value));
  }
  return out;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim();
}

/** Largest side in a `sizes` value (`48x48 96x96`); undefined for none or `any`. */
export function declaredSize(sizes: string | undefined): number | undefined {
  if (!sizes) return undefined;
  let best: number | undefined;
  for (const token of sizes.toLowerCase().split(/\s+/)) {
    const m = /^(\d{1,4})x(\d{1,4})$/.exec(token);
    if (!m) continue;
    const side = Math.min(Number(m[1]), Number(m[2]));
    if (best === undefined || side > best) best = side;
  }
  return best;
}

function resolveUrl(href: string, base: string): string | null {
  if (!href || href.length > 2048 || /^data:/i.test(href)) return null;
  try {
    const url = new URL(href, base);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function isSvg(url: string, type: string | undefined): boolean {
  return (type ?? '').toLowerCase().includes('svg') || /\.svgz?(?:[?#]|$)/i.test(url);
}

/** Usable when undeclared, or declared within 48–1024 px. */
function sizeOk(size: number | undefined): boolean {
  return (
    size === undefined ||
    (size >= PUBLIC_IMAGE_LIMITS.minIconSide && size <= PUBLIC_IMAGE_LIMITS.maxSide)
  );
}

/** Declared sizes first (nearest the ideal side first), then undeclared, else document order. */
function bySize(list: Candidate[]): Candidate[] {
  const distance = (size: number | undefined) =>
    size === undefined ? Number.POSITIVE_INFINITY : Math.abs(size - ICON_LIMITS.idealSide);
  return list
    .map((candidate, index) => ({ candidate, index }))
    .sort(
      (a, b) =>
        distance(a.candidate.size) - distance(b.candidate.size) ||
        (b.candidate.size ?? 0) - (a.candidate.size ?? 0) ||
        a.index - b.index,
    )
    .map((entry) => entry.candidate);
}

export interface PageLinks {
  apple: Candidate[];
  icons: Candidate[];
  manifest: string | null;
}

/** Icon and manifest links of an HTML page (no script runs; a scan of `<link>` tags). */
export function pageLinks(html: string, pageUrl: string): PageLinks {
  // One linear scan (tags.ts): no regular expression runs over the page.
  const tags = htmlTags(html, LINK_TAGS);
  let base = pageUrl;
  const baseTag = tags.find((tag) => tag.name === 'base');
  if (baseTag) {
    const href = attributes(baseTag).get('href');
    const resolved = href ? resolveUrl(href, pageUrl) : null;
    if (resolved) base = resolved;
  }
  const apple: Candidate[] = [];
  const icons: Candidate[] = [];
  let manifest: string | null = null;
  for (const tag of tags) {
    if (tag.name !== 'link') continue;
    const attrs = attributes(tag);
    const rel = (attrs.get('rel') ?? '').toLowerCase().split(/\s+/);
    const url = resolveUrl(attrs.get('href') ?? '', base);
    if (!url) continue;
    if (rel.includes('manifest')) {
      manifest ??= url;
      continue;
    }
    const type = attrs.get('type');
    if (isSvg(url, type)) continue;
    const size = declaredSize(attrs.get('sizes'));
    if (rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) {
      apple.push({ url, size: size ?? 180 });
    } else if (rel.includes('icon')) {
      icons.push({ url, size });
    }
  }
  return { apple: bySize(apple), icons: bySize(icons), manifest };
}

/** Icons of a web app manifest (monochrome and SVG ones skipped). */
export function manifestIcons(json: string, manifestUrl: string): Candidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const list = (parsed as { icons?: unknown } | null)?.icons;
  if (!Array.isArray(list)) return [];
  const out: Candidate[] = [];
  for (const entry of list.slice(0, 32)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { src, sizes, type, purpose } = entry as Record<string, unknown>;
    if (typeof src !== 'string') continue;
    if (typeof purpose === 'string' && !purpose.split(/\s+/).includes('any')) continue;
    const url = resolveUrl(src, manifestUrl);
    if (!url || isSvg(url, typeof type === 'string' ? type : undefined)) continue;
    out.push({ url, size: declaredSize(typeof sizes === 'string' ? sizes : undefined) });
  }
  return bySize(out);
}

function textOf(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function isSquare(info: Pick<RasterInfo, 'width' | 'height'>): boolean {
  const long = Math.max(info.width, info.height);
  const short = Math.min(info.width, info.height);
  return long <= short * ICON_LIMITS.maxSquareAspect;
}

interface Found {
  mimeType: RasterType;
  bytes: Uint8Array;
  square: boolean;
  /** Shorter side. */
  side: number;
}

/** Which of two icons fits the circle better: square first, then the side nearest the ideal. */
function better(a: Found, b: Found): Found {
  if (a.square !== b.square) return a.square ? a : b;
  // Under the ideal, bigger is sharper; over it, nearer is lighter. Ties keep the earlier.
  const score = (f: Found) =>
    Math.min(f.side, ICON_LIMITS.idealSide) * 1000 - Math.max(0, f.side - ICON_LIMITS.idealSide);
  return score(b) > score(a) ? b : a;
}

function good(found: Found): boolean {
  return found.square && found.side >= ICON_LIMITS.goodSide;
}

/** The best acceptable image in a fetched icon body (an ICO: its best good PNG entry). */
function acceptIcon(body: Uint8Array): Found | null {
  const options = { minSide: PUBLIC_IMAGE_LIMITS.minIconSide };
  const parts = isIco(body) ? icoPngEntries(body) : [body];
  let best: Found | null = null;
  for (const part of parts) {
    const checked = checkRaster(part, options);
    if (!checked.ok) continue;
    const found: Found = {
      mimeType: checked.info.type,
      bytes: part,
      square: isSquare(checked.info),
      side: Math.min(checked.info.width, checked.info.height),
    };
    best = best ? better(best, found) : found;
  }
  return best;
}

/** A website icon, and whether it is square (a non-square one loses to BIMI). */
export type WebsiteIconOutcome =
  | Exclude<AvatarSourceOutcome, { kind: 'image' }>
  | (Extract<AvatarSourceOutcome, { kind: 'image' }> & { square: boolean });

/**
 * The org domain's website icon. `none` when the site answered but offers no usable icon;
 * `error` only when no request got an answer at all (network, timeout, refused host).
 */
export async function fetchWebsiteIcon(
  fetcher: AvatarFetcher,
  orgDomain: string,
): Promise<WebsiteIconOutcome> {
  const org = registrableDomain(orgDomain);
  if (!org) return { kind: 'none' };
  const sameOrg = (url: URL) => registrableDomain(url.hostname) === org;
  const home = `https://${org}/`;
  let answered = false;
  let lastError = 'network';
  /** `declared`: named by the page (any host); else a guessed path (the org domain only). */
  const candidates: (Candidate & { declared: boolean })[] = [];
  const declare = (list: Candidate[]) =>
    candidates.push(...list.map((candidate) => ({ ...candidate, declared: true })));

  const page = await fetcher(home, {
    maxBytes: ICON_LIMITS.maxHtmlBytes,
    accept: 'text/html,application/xhtml+xml',
    bodyMode: 'prefix',
    allowUrl: sameOrg,
  });
  if (page.ok) {
    answered = true;
    const type = page.contentType.split(';')[0]!.trim().toLowerCase();
    if (page.status === 200 && (type === 'text/html' || type === 'application/xhtml+xml')) {
      const links = pageLinks(textOf(page.body), page.url ?? home);
      declare(links.apple);
      if (links.manifest) {
        const manifest = await fetcher(links.manifest, {
          maxBytes: ICON_LIMITS.maxManifestBytes,
          accept: 'application/manifest+json,application/json',
        });
        if (manifest.ok && manifest.status === 200) {
          declare(manifestIcons(textOf(manifest.body), manifest.url ?? links.manifest));
        }
      }
      declare(links.icons);
    }
  } else {
    lastError = page.code;
  }
  candidates.push({ url: `${home}apple-touch-icon.png`, size: undefined, declared: false });
  candidates.push({ url: `${home}favicon.ico`, size: undefined, declared: false });

  const seen = new Set<string>();
  let fetches = 0;
  let best: Found | null = null;
  for (const candidate of candidates) {
    if (fetches >= ICON_LIMITS.maxIconFetches) break;
    if (seen.has(candidate.url) || !sizeOk(candidate.size)) continue;
    seen.add(candidate.url);
    if (!candidate.declared && !sameOrg(new URL(candidate.url))) continue;
    fetches += 1;
    const r = await fetcher(candidate.url, {
      maxBytes: PUBLIC_IMAGE_LIMITS.maxBytes,
      accept: 'image/png,image/jpeg,image/gif,image/webp,image/x-icon,image/vnd.microsoft.icon',
      ...(candidate.declared ? {} : { allowUrl: sameOrg }),
    });
    if (!r.ok) {
      if (r.code === 'too_large') answered = true;
      else lastError = r.code;
      continue;
    }
    answered = true;
    if (r.status !== 200) continue;
    const found = acceptIcon(r.body);
    if (!found) continue;
    best = best ? better(best, found) : found;
    if (good(best)) break;
  }
  if (best) {
    return {
      kind: 'image',
      image: { mimeType: best.mimeType, bytes: best.bytes },
      square: best.square,
    };
  }
  return answered ? { kind: 'none' } : { kind: 'error', code: lastError };
}
