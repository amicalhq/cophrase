// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The document around a sanitized body, for an `<iframe srcdoc>` with
 * `sandbox="allow-popups allow-popups-to-escape-sandbox"` (never `allow-scripts` or
 * `allow-same-origin`), plus the two decisions behind dark rendering: whether a body adapts
 * cleanly to a dark surface, and whether its dark rendering is readable.
 *
 * Browser-safe (no jsdom): the checks take a rendered `Document`, such as a same-origin measure
 * frame in the reader or a jsdom window in tests. Import from `@cophrase/sanitize/frame`.
 */

/**
 * How a body is shown. `light`: the app is light, the body on the light surface. `dark`: the
 * body follows the app's dark surface and text. `paper`: the app is dark and the body keeps its
 * original light look, on a light card with an inset margin.
 */
export type FrameLook = 'light' | 'dark' | 'paper';

/** Colors and font of one look. Values go into a stylesheet, so they are validated. */
export interface FrameColors {
  /** Page background; `transparent` shows the surface the frame sits on. */
  background: string;
  text: string;
  link: string;
  /** Left rule of quoted text. */
  quote: string;
  /** A CSS font-family list. */
  font: string;
}

export interface FrameOptions {
  look: FrameLook;
  colors: FrameColors;
  /**
   * Image sources besides `data:`: schemes such as `cophrase:` or origins such as
   * `https://mail.example.com` (where blob routes are served). Default `['cophrase:']`.
   */
  imageSources?: readonly string[];
  /**
   * Must match the mode the fragment was sanitized in. `block` (the default) allows only the
   * image sources above, so a remote image that slipped through still cannot load. `allow` also
   * permits `https:`, or only `imageProxyOrigin` when one is given (the fragment was sanitized
   * with `proxyImage`), so an image that bypassed the proxy cannot load either.
   */
  remoteImages?: 'block' | 'allow';
  /**
   * Origin of the image proxy, e.g. `https://mail.example.com`; used in `allow` mode. `https:`,
   * or `http:` on a loopback host (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) for
   * development, or an app's own scheme (`cophrase:`) when the app loads proxied images through
   * it. Never a web scheme on its own (`https:`, `http:`).
   */
  imageProxyOrigin?: string;
}

const SCHEME_SOURCE = /^[a-z][a-z0-9+.-]*:$/i;
const ORIGIN_SOURCE = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i;
const PROXY_ORIGIN =
  /^(https:\/\/[a-z0-9.-]+|http:\/\/(localhost|[a-z0-9.-]+\.localhost|127\.0\.0\.1|\[::1\]))(:\d{1,5})?$/i;
/** App schemes that may stand for the image proxy (the desktop app's own scheme). */
const APP_PROXY_SCHEMES: ReadonlySet<string> = new Set(['cophrase:']);

/** An app scheme source that may stand for the image proxy: only `cophrase:`. */
function isAppScheme(value: string): boolean {
  return APP_PROXY_SCHEMES.has(value);
}

/** No declaration, rule or tag breaks and no comments: values must stay inside one declaration. */
const SAFE_VALUE = /^[^;{}<>\\]*$/;

/**
 * Whether `origin` may be the frame's `imageProxyOrigin`: `https:`, `http:` on a loopback host,
 * or an app scheme such as `cophrase:`. Check before passing one: `contentSecurityPolicy` throws
 * on anything else.
 */
export function isImageProxyOrigin(origin: string): boolean {
  return PROXY_ORIGIN.test(origin) || isAppScheme(origin);
}

function source(value: string): string {
  if (SCHEME_SOURCE.test(value) || ORIGIN_SOURCE.test(value)) return value;
  throw new Error(`Invalid image source: ${value}`);
}

/** Functions and at-rules that load or evaluate something: never in a color or font value. */
const ACTIVE_VALUE = /url\s*\(|@|expression|image-set\s*\(/i;

function cssValue(value: string): string {
  if (
    !SAFE_VALUE.test(value) ||
    ACTIVE_VALUE.test(value) ||
    value.includes('/*') ||
    value.includes('*/')
  )
    throw new Error(`Invalid style value: ${value}`);
  return value;
}

/** Builds the CSP for the srcdoc document. */
export function contentSecurityPolicy(
  options: Pick<FrameOptions, 'imageSources' | 'remoteImages' | 'imageProxyOrigin'> = {},
): string {
  const img = ['data:', ...(options.imageSources ?? ['cophrase:']).map(source)];
  if (options.remoteImages === 'allow') {
    const origin = options.imageProxyOrigin;
    if (origin !== undefined && !isImageProxyOrigin(origin))
      throw new Error(`Invalid image proxy origin: ${origin}`);
    img.push(origin ?? 'https:');
  }
  return [
    "default-src 'none'",
    "script-src 'none'",
    `img-src ${[...new Set(img)].join(' ')}`,
    "style-src 'unsafe-inline'",
    'font-src data:',
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/**
 * The full srcdoc document for a sanitized fragment. Its CSP comes first and is a second line
 * of defense behind the sanitizer and the sandbox: no scripts, fetches or forms, images only
 * from the given sources. Links open outside the frame.
 *
 * The `color-scheme` here must match the iframe element's (`frameColorScheme`): Chromium
 * paints an opaque backdrop behind a frame whose scheme differs from its embedder's. The body's
 * own `prefers-color-scheme` rules are pinned to the look (`pinColorScheme`), since inside a
 * frame they follow the system setting, not the app's.
 */
export function buildFrameDocument(html: string, options: FrameOptions): string {
  const { look } = options;
  const c = options.colors;
  const scheme = frameColorScheme(look);
  const padding = look === 'paper' ? '16px 20px' : '2px 0';
  const doc =
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(options)}">` +
    '<meta name="referrer" content="no-referrer">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<meta name="color-scheme" content="${scheme}">` +
    '<base target="_blank">' +
    `<style>:root{color-scheme:${scheme};background:${cssValue(c.background)};color:${cssValue(c.text)}}` +
    `body{margin:0;padding:${padding};font:14px/1.55 ${cssValue(c.font)};overflow-wrap:anywhere}` +
    `a,a:link,a:visited{color:${cssValue(c.link)}}img{max-width:100%;height:auto}table{max-width:100%}` +
    'pre{white-space:pre-wrap}' +
    `blockquote{margin:0 0 0 .5em;padding-left:.75em;border-left:2px solid ${cssValue(c.quote)}}</style>` +
    `</head><body data-look="${look}" data-frame="">${pinColorScheme(html, scheme)}</body></html>`;
  // The stamp is a hash of the document itself, so a frame can tell which document it holds.
  return doc.replace('data-frame=""', `data-frame="${hash(doc)}"`);
}

/** FNV-1a, 32-bit, as 8 hex digits. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** The stamp of a document built by `buildFrameDocument` (its srcdoc string). */
export function documentStamp(srcdoc: string): string | null {
  return /<body data-look="[a-z]+" data-frame="([0-9a-f]{8})">/.exec(srcdoc)?.[1] ?? null;
}

/**
 * Whether a loaded frame holds the document stamped `stamp`. After a `srcdoc` change the frame
 * keeps the previous document until the new one loads, so code reading it must check first.
 */
export function holdsDocument(doc: Document | null | undefined, stamp: string | null): boolean {
  return !!stamp && doc?.body?.getAttribute('data-frame') === stamp;
}

const STYLE_BLOCK = /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi;
const SCHEME_FEATURE = /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi;
// Each replacement is one parenthesized condition, so `not (…)` and `and (…)` stay valid.
const ALWAYS = '(min-width:0px)';
const NEVER = '((max-width:0px) and (min-width:1px))';

/**
 * Rewrites `(prefers-color-scheme: …)` in the fragment's `<style>` blocks into conditions that
 * always or never match, so the body's own dark or light styles follow `scheme`.
 */
export function pinColorScheme(html: string, scheme: 'light' | 'dark'): string {
  return html.replace(
    STYLE_BLOCK,
    (_m, open: string, css: string, close: string) =>
      open +
      css.replace(SCHEME_FEATURE, (_f, wanted: string) =>
        wanted.toLowerCase() === scheme ? ALWAYS : NEVER,
      ) +
      close,
  );
}

/** The `color-scheme` of a look, for both the document and the iframe element. */
export function frameColorScheme(look: FrameLook): 'light' | 'dark' {
  return look === 'dark' ? 'dark' : 'light';
}

/**
 * How a body can follow a dark surface. `adaptive`: it has its own
 * `prefers-color-scheme: dark` styles. `neutral`: no background or text color on the body or
 * its outer tables, so the app's colors can stand in. `styled`: it paints its own page, so it
 * stays on paper. `neutral` and `adaptive` bodies still need `checkContrast` to pass.
 */
export type BodyAdaptation = 'adaptive' | 'neutral' | 'styled';

const DARK_MEDIA = /@media[^{]*prefers-color-scheme\s*:\s*dark/i;
const PAINTS = /(?:^|[;\s])(?:background(?:-color|-image)?|color)\s*:/i;
const PAGE_SELECTOR = /(?:^|[\s,>+~])(?:html|body|table|\.cophrase-body)(?![\w-])/i;
const RULE = /([^{}]+)\{([^{}]*)\}/g;

function paints(el: Element): boolean {
  return (
    el.hasAttribute('bgcolor') ||
    el.hasAttribute('background') ||
    el.hasAttribute('text') ||
    PAINTS.test(el.getAttribute('style') ?? '')
  );
}

/** Classifies a sanitized fragment parsed into `root` (a document or an element holding it). */
export function classifyBody(root: ParentNode): BodyAdaptation {
  const sheets = Array.from(root.querySelectorAll('style'), (s) => s.textContent ?? '');
  if (sheets.some((css) => DARK_MEDIA.test(css))) return 'adaptive';
  for (const css of sheets) {
    for (const [, selector, declarations] of css.matchAll(RULE)) {
      if (PAGE_SELECTOR.test(selector!) && PAINTS.test(` ${declarations!}`)) return 'styled';
    }
  }
  const body = root.querySelector('.cophrase-body') ?? root.querySelector('body');
  if (!body) return 'neutral';
  if (paints(body)) return 'styled';
  for (const table of Array.from(body.querySelectorAll('table'))) {
    if (!table.parentElement?.closest('table') && paints(table)) return 'styled';
  }
  if (outerBlocks(body).some(paints)) return 'styled';
  return 'neutral';
}

/** Elements that frame a page when they wrap the body's content. */
const BLOCK_TAGS = new Set([
  'DIV',
  'CENTER',
  'SECTION',
  'ARTICLE',
  'MAIN',
  'HEADER',
  'FOOTER',
  'ASIDE',
  'NAV',
  'FORM',
  'BLOCKQUOTE',
]);

/**
 * The body's outer wrappers: its block children, and below a block that is the only element in
 * its parent, the chain of only-child blocks (`div > center > div` wrapper chains).
 */
function outerBlocks(body: Element): Element[] {
  const out = Array.from(body.children).filter((el) => BLOCK_TAGS.has(el.tagName));
  let el: Element | undefined = body.children.length === 1 ? out[0] : undefined;
  for (let depth = 0; el && depth < 6; depth++) {
    const next: Element | undefined = el.children.length === 1 ? el.children[0] : undefined;
    el = next && BLOCK_TAGS.has(next.tagName) ? next : undefined;
    if (el) out.push(el);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Contrast

/** Gamma-encoded sRGB (0–1) plus alpha. */
type Rgba = [r: number, g: number, b: number, a: number];

const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const clamp = (c: number) => Math.min(1, Math.max(0, c));

function component(value: string, scale: number): number {
  return value.endsWith('%') ? Number(value.slice(0, -1)) / 100 : Number(value) / scale;
}

function oklchToRgb(l: number, chroma: number, hueDegrees: number): [number, number, number] {
  const hue = (hueDegrees * Math.PI) / 180;
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ].map((c) => toGamma(clamp(c))) as [number, number, number];
}

/**
 * Parses the color forms computed styles produce (`rgb()`, `rgba()`, `oklch()`,
 * `color(srgb …)`, `transparent`) and hex. Anything else is `null`: unknown, so callers treat
 * it as unreadable rather than guess.
 */
export function parseColor(input: string): Rgba | null {
  const value = input.trim().toLowerCase();
  if (value === 'transparent') return [0, 0, 0, 0];
  const hex = /^#([0-9a-f]{3,8})$/.exec(value)?.[1];
  if (hex && hex.length !== 5 && hex.length !== 7) {
    const parts = hex.length <= 4 ? hex.split('').map((h) => h + h) : (hex.match(/../g) ?? []);
    if (parts.length === 3) parts.push('ff');
    return parts.map((p) => parseInt(p, 16) / 255) as Rgba;
  }
  const fn = /^([a-z]+)\(([^()]*)\)$/.exec(value);
  if (!fn) return null;
  const args = fn[2]!
    .replace(/\s*\/\s*/, ' / ')
    .split(/[\s,]+/)
    .filter(Boolean);
  const slash = args.indexOf('/');
  const main = slash === -1 ? args : args.slice(0, slash);
  const alphaArg =
    slash === -1 ? (fn[1] === 'rgba' ? main.splice(3)[0] : undefined) : args[slash + 1];
  const alpha = alphaArg === undefined ? 1 : component(alphaArg, 1);
  let rgb: number[];
  switch (fn[1]) {
    case 'rgb':
    case 'rgba':
      rgb = main.slice(0, 3).map((v) => component(v, 255));
      break;
    case 'oklch':
      rgb = oklchToRgb(component(main[0] ?? '', 1), Number(main[1]), Number(main[2] ?? 0) || 0);
      break;
    case 'color':
      if (main[0] !== 'srgb') return null;
      rgb = main.slice(1, 4).map((v) => component(v, 1));
      break;
    default:
      return null;
  }
  const out = [...rgb, alpha];
  return out.length === 4 && out.every((n) => Number.isFinite(n)) ? (out.map(clamp) as Rgba) : null;
}

/** Composite `top` over an opaque `bottom`. */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [
    top[0] * a + bottom[0] * (1 - a),
    top[1] * a + bottom[1] * (1 - a),
    top[2] * a + bottom[2] * (1 - a),
    1,
  ];
}

function luminance([r, g, b]: Rgba): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function ratio(fg: Rgba, bg: Rgba): number {
  const [hi, lo] = [luminance(over(fg, bg)), luminance(bg)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
}

const toCss = ([r, g, b]: Rgba) =>
  `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;

/**
 * Computed facts about elements, each worked out once per element and derived from its parent's,
 * so a check costs one style lookup per element however deep the tree.
 */
class StyleWalk {
  readonly hints: boolean;
  private readonly view: Window;
  private readonly styles = new Map<Element, CSSStyleDeclaration>();
  private readonly layerCache = new Map<Element, Rgba[] | null>();
  private readonly opacityCache = new Map<Element, number>();
  private readonly hiddenCache = new Map<Element, boolean>();

  constructor(view: Window) {
    this.view = view;
    this.hints = presentationalHints(view.document);
  }

  style(el: Element): CSSStyleDeclaration {
    let cs = this.styles.get(el);
    if (!cs) {
      cs = this.view.getComputedStyle(el);
      this.styles.set(el, cs);
    }
    return cs;
  }

  /** Background layers from `el` outwards to the first opaque one; `null` when unknown. */
  layers(el: Element): Rgba[] | null {
    const known = this.layerCache.get(el);
    if (known !== undefined) return known;
    const cs = this.style(el);
    let result: Rgba[] | null;
    if (
      (cs.filter && cs.filter !== 'none') ||
      !/^(normal)?$/.test(cs.mixBlendMode ?? '') ||
      (cs.backgroundImage && cs.backgroundImage !== 'none')
    ) {
      result = null;
    } else {
      let color = parseColor(cs.backgroundColor || 'transparent');
      if (color && color[3] === 0 && !this.hints && el.hasAttribute('bgcolor'))
        color = parseColor(el.getAttribute('bgcolor')!);
      if (!color) result = null;
      else if (color[3] >= 1) result = [color];
      else {
        const outer = el.parentElement ? this.layers(el.parentElement) : [];
        result = outer && (color[3] > 0 ? [color, ...outer] : outer);
      }
    }
    this.layerCache.set(el, result);
    return result;
  }

  opacity(el: Element): number {
    const known = this.opacityCache.get(el);
    if (known !== undefined) return known;
    const own = Number(this.style(el).opacity);
    const value =
      (Number.isFinite(own) ? own : 1) * (el.parentElement ? this.opacity(el.parentElement) : 1);
    this.opacityCache.set(el, value);
    return value;
  }

  hidden(el: Element): boolean {
    const known = this.hiddenCache.get(el);
    if (known !== undefined) return known;
    const cs = this.style(el);
    const result =
      cs.display === 'none' ||
      cs.visibility === 'hidden' ||
      cs.visibility === 'collapse' ||
      Number(cs.opacity) === 0 ||
      cs.fontSize === '0px' ||
      (cs.maxHeight === '0px' && cs.overflow === 'hidden') ||
      (el.parentElement ? this.hidden(el.parentElement) : false);
    this.hiddenCache.set(el, result);
    return result;
  }

  /** Contrast of `el`'s text on its background; 0 when unknown, NaN when the text is invisible. */
  contrast(el: Element, backdrop: Rgba): number {
    const cs = this.style(el);
    const fill = cs.getPropertyValue('-webkit-text-fill-color');
    const font = this.hints ? null : fontColor(el);
    const fg = parseColor(font ?? (fill && fill !== 'currentcolor' ? fill : cs.color));
    if (!fg) return 0;
    const alpha = fg[3] * this.opacity(el);
    if (alpha === 0) return NaN;
    const layers = this.layers(el);
    if (!layers) return 0;
    return ratio([fg[0], fg[1], fg[2], alpha], composite(layers, backdrop));
  }
}

/**
 * The opaque color painted behind `element`, compositing translucent backgrounds of it and its
 * ancestors (in its own document). `null` when an image, gradient, filter or unknown color is
 * in the way. `fallback` is the canvas when nothing opaque is found (default white).
 */
export function backgroundBehind(element: Element, fallback = '#ffffff'): string | null {
  const view = element.ownerDocument.defaultView;
  const base = parseColor(fallback);
  if (!view || !base) return null;
  const layers = new StyleWalk(view).layers(element);
  return layers ? toCss(composite(layers, base)) : null;
}

function composite(layers: Rgba[], base: Rgba): Rgba {
  // Layers run from the element outwards; paint from the outermost in.
  return layers.reduceRight((acc, layer) => over(layer, acc), [base[0], base[1], base[2], 1]);
}

/**
 * Whether the renderer maps presentational attributes (`bgcolor`, `<font color>`) into computed
 * styles. Browsers do; jsdom does not, so the check reads those attributes itself there.
 */
function presentationalHints(doc: Document): boolean {
  const view = doc.defaultView;
  if (!view || !doc.body) return true;
  const probe = doc.createElement('font');
  probe.setAttribute('color', '#010203');
  probe.hidden = true;
  doc.body.append(probe);
  const mapped = view.getComputedStyle(probe).color.replace(/\s/g, '') === 'rgb(1,2,3)';
  probe.remove();
  return mapped;
}

/** The `<font color>` that colors `el` when the renderer ignores presentational attributes. */
function fontColor(el: Element): string | null {
  for (let n: Element | null = el; n; n = n.parentElement) {
    if ((n as HTMLElement).style?.color) return null;
    if (n.tagName === 'FONT' && n.hasAttribute('color')) return n.getAttribute('color');
  }
  return null;
}

export interface ContrastFailure {
  /** The start of the text, for messages and tests. */
  text: string;
  /** The contrast reached; 0 when it could not be determined. */
  ratio: number;
}

export interface ContrastReport {
  /** Every visible text node reaches the minimum. */
  ok: boolean;
  /** Text nodes checked. */
  checked: number;
  /** Lowest ratio found (Infinity with no text). */
  lowest: number;
  failures: ContrastFailure[];
  /** The check stopped at its element limit or time budget (and failed). */
  gaveUp: boolean;
}

export interface ContrastOptions {
  /** WCAG ratio every text node must reach. Default 4.5 (AA body text). */
  minimum?: number;
  /** The opaque color behind the frame when the document's own background is transparent. */
  backdrop?: string;
  /** Text-bearing elements to look at before giving up (as a failure). Default 2000. */
  limit?: number;
  /**
   * Milliseconds the check may run before giving up (as a failure). Default 8: it runs on the
   * main thread in one go, so a huge body goes to paper instead of holding up a frame.
   */
  budgetMs?: number;
}

const now = () => globalThis.performance?.now() ?? Date.now();

/**
 * Checks every visible text node of a rendered body against what is painted behind it. Unknown
 * colors, images or gradients behind text, filters and blend modes count as failures, as does
 * running past the element limit or time budget, so a failed report means "keep this message
 * on paper", not "this message is unreadable".
 */
export function checkContrast(doc: Document, options: ContrastOptions = {}): ContrastReport {
  const minimum = options.minimum ?? 4.5;
  const limit = options.limit ?? 2000;
  const deadline = now() + (options.budgetMs ?? 8);
  const report: ContrastReport = {
    ok: true,
    checked: 0,
    lowest: Infinity,
    failures: [],
    gaveUp: false,
  };
  const fail = (text: string, value: number) => {
    report.ok = false;
    report.lowest = Math.min(report.lowest, value);
    if (report.failures.length < 20)
      report.failures.push({ text: text.slice(0, 60), ratio: value });
  };
  const view = doc.defaultView;
  const backdrop = parseColor(options.backdrop ?? '#ffffff');
  if (!view || !doc.body || !backdrop) {
    fail('', 0);
    return report;
  }
  const walk = new StyleWalk(view);
  const byElement = new Map<Element, number>();
  const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    const el = node.parentElement;
    if (!el || !/\S/.test(text) || el.closest('style, title, script')) continue;
    let value = byElement.get(el);
    if (value === undefined) {
      if (byElement.size >= limit || now() > deadline) {
        report.gaveUp = true;
        fail(text, 0);
        break;
      }
      value = walk.hidden(el) ? NaN : walk.contrast(el, backdrop);
      byElement.set(el, value);
    }
    if (Number.isNaN(value)) continue; // Hidden or invisible ink.
    report.checked++;
    if (value < minimum) fail(text.trim(), value);
    else report.lowest = Math.min(report.lowest, value);
  }
  return report;
}
