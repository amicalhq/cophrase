// SPDX-License-Identifier: AGPL-3.0-only

// BIMI brand logos, for the public avatar service: the `default._bimi` TXT record of the domain
// (or its organizational domain, by the Public Suffix List), a DMARC policy of quarantine or
// reject, and an https `l=` SVG that passes a strict check (no script, no foreign content, no
// event handlers, no external references, no entities). Certificates (`a=`) are not checked and
// a logo is never presented as verified. Every request goes through the SSRF-safe fetcher
// (../fetch.ts). SVG is accepted from BIMI only.
import { Resolver } from 'node:dns/promises';
import type { AvatarFetcher } from '../fetch.ts';
import type { AvatarSourceOutcome } from '../source.ts';
import { registrableDomain } from './domains.ts';
import { attribute, isSpace, parseAttributes, tagNameLength } from './tags.ts';

/** BIMI logos (SVG Tiny PS is small by design). */
export const BIMI_MAX_SVG_BYTES = 64 * 1024;
/**
 * Longest SVG tag: a logo's shape is often one `<path>` whose `d` runs to several KB
 * (RedFlagDeals' is 4.7 KB), so the HTML scanner's 4 KB cap would refuse real logos. The scan
 * stays one linear pass; the size cap bounds it.
 */
export const SVG_MAX_TAG_LENGTH = BIMI_MAX_SVG_BYTES;

/** TXT lookup: each record as its joined strings. */
export type TxtLookup = (name: string) => Promise<string[]>;

/** TXT lookups with the system's servers, 2 s per query and two tries; failures are empty. */
export const systemTxt: TxtLookup = async (name) => {
  const resolver = new Resolver({ timeout: 2000, tries: 2 });
  try {
    return (await resolver.resolveTxt(name)).map((parts) => parts.join(''));
  } catch {
    return [];
  } finally {
    resolver.cancel();
  }
};

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** `v=BIMI1; l=…` → the logo URL, or null (declined with an empty `l=`, malformed, not https). */
export function parseBimi(record: string): string | null {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    tags.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
  }
  if (tags.get('v') !== 'BIMI1') return null;
  const l = tags.get('l') ?? '';
  if (l === '') return null;
  // One location only; https only (the fetcher re-checks everything).
  if (l.includes(',') || !/^https:\/\//i.test(l) || l.length > 2048) return null;
  return l;
}

/**
 * DMARC policy is `quarantine` or `reject` at full enforcement. For a subdomain whose record
 * came from its parent, the subdomain policy `sp=` applies when present (RFC 7489 6.3).
 */
export function dmarcEnforced(record: string, options: { subdomain?: boolean } = {}): boolean {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    tags.set(
      part.slice(0, at).trim().toLowerCase(),
      part
        .slice(at + 1)
        .trim()
        .toLowerCase(),
    );
  }
  if (tags.get('v') !== 'dmarc1') return false;
  const p = (options.subdomain ? tags.get('sp') : undefined) ?? tags.get('p');
  const pct = tags.get('pct');
  return (p === 'quarantine' || p === 'reject') && (pct === undefined || pct === '100');
}

/** The domain, then its organizational domain (Public Suffix List) when that differs. */
function candidates(domain: string): string[] {
  const org = registrableDomain(domain);
  return org && org !== domain ? [domain, org] : [domain];
}

async function txt(lookup: TxtLookup, name: string, prefix: RegExp): Promise<string | null> {
  const records = (await lookup(name)).filter((r) => prefix.test(r.trim()));
  // Several records of one kind are invalid for both BIMI and DMARC.
  return records.length === 1 ? records[0]!.trim() : null;
}

/** Elements a logo may use (SVG Tiny PS shapes, text, gradients and grouping). */
const SVG_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'title',
  'desc',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'lineargradient',
  'radialgradient',
  'stop',
  'solidcolor',
  'use',
  'clippath',
  'mask',
]);
/** The only prefixed attributes allowed. */
const PREFIXED_ATTRIBUTES = new Set(['xlink:href', 'xml:space', 'xml:lang', 'xmlns:xlink']);
/** Elements a logo may have in all, a bound on what a renderer builds from it. */
export const SVG_MAX_ELEMENTS = 2000;

/** C0 controls other than tab, LF and CR, or DEL (escape sequences of other encodings). */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return true;
  }
  return false;
}

interface OpenElement {
  name: string;
  id: string | undefined;
  /** The element is or contains a `<use>`. */
  hasUse: boolean;
}

/**
 * Strict SVG check, by allowlist: UTF-8 only (an XML declaration may name no other encoding; no
 * control characters but tab and line breaks), every tag is a known SVG element without a
 * namespace prefix, attributes are unprefixed (bar a few `xml:`/`xlink:` ones) and never event
 * handlers, references are internal (`#id`), and there is no DOCTYPE, entity, CDATA or
 * processing instruction other than the XML declaration. Elements nest properly, number at most
 * `SVG_MAX_ELEMENTS`, and no `<use>` points at an element that is or holds a `<use>` (no
 * expansion bombs, no cycles). False for anything else. One linear pass (tags.ts): adversarial
 * input costs no more than the size cap. The logo is also only ever served as an image with a
 * sandboxing CSP (routes.ts).
 */
export function safeSvg(bytes: Uint8Array): boolean {
  // UTF-16 (and any other) byte order marks fail strict UTF-8 decoding.
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return false;
  }
  if (text.startsWith('﻿')) text = text.slice(1);
  if (hasControl(text) || text.includes('﻿')) return false;
  let i = 0;
  const n = text.length;
  const skipSpace = () => {
    while (i < n && isSpace(text[i])) i++;
  };
  skipSpace();
  if (text.startsWith('<?xml', i)) {
    const close = text.indexOf('?>', i);
    if (close === -1 || close - i > 256) return false;
    const declaration = parseAttributes(text.slice(i + 5, close));
    const encoding = attribute(declaration, 'encoding');
    if (encoding !== undefined && encoding.trim().toLowerCase() !== 'utf-8') return false;
    i = close + 2;
  }
  // Comments, then the root element.
  for (;;) {
    skipSpace();
    if (!text.startsWith('<!--', i)) break;
    const close = text.indexOf('-->', i + 4);
    if (close === -1) return false;
    i = close + 3;
  }
  if (!text.startsWith('<svg', i) || !(isSpace(text[i + 4]) || text[i + 4] === '>')) return false;

  const stack: OpenElement[] = [];
  const idHasUse = new Map<string, boolean>();
  const useTargets: string[] = [];
  let elements = 0;
  let rootClosed = false;
  while (i < n) {
    const open = text.indexOf('<', i);
    // Text between tags holds no `>` (an angle bracket the tokenizer would not account for).
    const textEnd = open === -1 ? n : open;
    const stray = text.indexOf('>', i);
    if (stray !== -1 && stray < textEnd) return false;
    if (open === -1) {
      if (text.slice(i).trim() !== '') return false;
      break;
    }
    if (rootClosed) {
      // Only comments and white space after the root.
      if (text.slice(i, open).trim() !== '' || !text.startsWith('<!--', open)) return false;
    }
    if (text.startsWith('<!--', open)) {
      const close = text.indexOf('-->', open + 4);
      if (close === -1) return false;
      i = close + 3;
      continue;
    }
    const close = text.indexOf('>', open);
    if (close === -1 || close - open > SVG_MAX_TAG_LENGTH) return false;
    const inner = text.slice(open + 1, close);
    if (inner.includes('<')) return false;
    const closing = inner.startsWith('/');
    const nameStart = closing ? 1 : 0;
    const length = tagNameLength(inner, nameStart);
    if (length === 0) return false;
    const name = inner.slice(nameStart, nameStart + length).toLowerCase();
    const after = inner[nameStart + length];
    if (after !== undefined && after !== '/' && !isSpace(after)) return false;
    if (!SVG_ELEMENTS.has(name)) return false;
    if (closing) {
      if (inner.slice(nameStart + length).trim() !== '') return false;
      const top = stack.pop();
      if (!top || top.name !== name) return false;
      if (top.id !== undefined) idHasUse.set(top.id, top.hasUse);
      if (top.hasUse && stack.length > 0) stack[stack.length - 1]!.hasUse = true;
      if (stack.length === 0) rootClosed = true;
      i = close + 1;
      continue;
    }
    if (stack.length === 0 && (elements > 0 || name !== 'svg')) return false;
    elements += 1;
    if (elements > SVG_MAX_ELEMENTS) return false;
    const attributes = parseAttributes(inner, nameStart + length);
    for (const a of attributes) {
      if (a.name.includes(':') && !PREFIXED_ATTRIBUTES.has(a.name)) return false;
      if (a.name.startsWith('on')) return false;
    }
    const element: OpenElement = {
      name,
      id: attribute(attributes, 'id'),
      hasUse: name === 'use',
    };
    if (name === 'use') {
      const href = attribute(attributes, 'href') ?? attribute(attributes, 'xlink:href');
      if (href === undefined || !href.trim().startsWith('#')) return false;
      useTargets.push(href.trim().slice(1));
      // A `<use>` inside a `<use>`.
      if (stack.some((entry) => entry.name === 'use')) return false;
    }
    if (inner.trimEnd().endsWith('/')) {
      if (element.id !== undefined) idHasUse.set(element.id, element.hasUse);
      if (element.hasUse && stack.length > 0) stack[stack.length - 1]!.hasUse = true;
      if (stack.length === 0) rootClosed = true;
    } else {
      stack.push(element);
    }
    i = close + 1;
  }
  if (!rootClosed || stack.length > 0) return false;
  // No `<use>` points at an element that is or holds a `<use>` (an ancestor included).
  for (const target of useTargets) {
    if (idHasUse.get(target) !== false) return false;
  }
  const body = text;
  // No character references (they could spell out what the checks below look for) and no CSS
  // escapes: only the five predefined entities.
  if (/&(?!(?:amp|lt|gt|quot|apos);)/.test(body) || body.includes('\\')) return false;
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(body)) return false;
  if (/\son[a-z]+\s*=/i.test(body)) return false;
  // Internal references (`href="#id"`) only.
  if (/(?:xlink:)?href\s*=\s*(?:"\s*(?!#)|'\s*(?!#)|(?!["'#]))/i.test(body)) return false;
  // `url(#gradient)` is an internal reference; any other `url(` could fetch.
  if (/javascript:|data:|url\s*\(\s*(?!['"]?#)/i.test(body)) return false;
  return !/@import/i.test(body);
}

export async function fetchBimiLogo(
  fetcher: AvatarFetcher,
  lookup: TxtLookup,
  domain: string,
): Promise<AvatarSourceOutcome> {
  const d = domain.toLowerCase();
  if (!DOMAIN.test(d)) return { kind: 'none' };
  let location: string | null = null;
  let policyDomain: string | null = null;
  for (const name of candidates(d)) {
    const record = await txt(lookup, `default._bimi.${name}`, /^v=BIMI1(;|\s|$)/i);
    if (!record) continue;
    const parsed = parseBimi(record);
    if (parsed === null) return { kind: 'none' };
    location = parsed;
    policyDomain = name;
    break;
  }
  if (!location || !policyDomain) return { kind: 'none' };
  let enforced = false;
  for (const name of candidates(d)) {
    const record = await txt(lookup, `_dmarc.${name}`, /^v=DMARC1(;|\s|$)/i);
    if (!record) continue;
    enforced = dmarcEnforced(record, { subdomain: name !== d });
    break;
  }
  if (!enforced) return { kind: 'none' };
  const r = await fetcher(location, {
    maxBytes: BIMI_MAX_SVG_BYTES,
    accept: 'image/svg+xml',
  });
  if (!r.ok) return { kind: 'error', code: r.code };
  if (r.status === 404) return { kind: 'none' };
  if (r.status !== 200) return { kind: 'error', code: `http_${r.status}` };
  const type = r.contentType.split(';')[0]!.trim().toLowerCase();
  if (type !== 'image/svg+xml' || !safeSvg(r.body)) return { kind: 'error', code: 'not_svg' };
  return { kind: 'image', image: { mimeType: 'image/svg+xml', bytes: r.body } };
}
