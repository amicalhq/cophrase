// SPDX-License-Identifier: AGPL-3.0-only

// HTML that arrives from outside and is stored for later sending: provider signatures (Gmail
// send-as) and template variable values. Signatures pass the incoming (reader) sanitizer before
// storage, and the outgoing profile again at every send; template values are escaped at
// substitution (they come from `contact_addresses.display_name`, which senders control).
import { TEMPLATE_VARIABLES, type TemplateVariable } from '@cophrase/contracts';
import type { SanitizeFn } from '../options.ts';
import { oneLine } from './attribution.ts';
import { escapeHtml } from './outgoing.ts';

/**
 * A provider signature as it may be stored: cleaned by the reader profile with remote images
 * kept (a signature's logo is its point) and every `cid:`/attachment reference dropped (a
 * provider signature carries no parts). Returns '' without a sanitizer or when the HTML is
 * refused: unsanitized HTML is never stored.
 */
export function sanitizeImportedSignature(sanitize: SanitizeFn | undefined, html: string): string {
  if (!sanitize || html.trim() === '') return '';
  return sanitize(html, { remoteImages: 'allow', rewriteUrl: () => null }).html;
}

export type TemplateValues = Partial<Record<TemplateVariable, string | null>>;

/** Same syntax as `templateVariables` in `@cophrase/contracts`. */
const VARIABLE = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;

function known(name: string): name is TemplateVariable {
  return (TEMPLATE_VARIABLES as readonly string[]).includes(name);
}

function fill(
  source: string,
  values: TemplateValues,
  encode: (value: string) => string,
): { result: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const result = source.replace(VARIABLE, (match, name: string) => {
    const raw = known(name) ? values[name] : undefined;
    const value = typeof raw === 'string' ? oneLine(raw, 200) : '';
    if (value === '') {
      if (!unresolved.includes(name)) unresolved.push(name);
      return match;
    }
    return encode(value);
  });
  return { result, unresolved };
}

/** Variables found where escaping would not make a value safe; left as written. */
function unsafeContext(segment: string, unresolved: string[]): string {
  for (const m of segment.matchAll(VARIABLE)) {
    if (!unresolved.includes(m[1]!)) unresolved.push(m[1]!);
  }
  return segment;
}

/**
 * Substitutes template variables into template HTML. Values are made one line and
 * HTML-escaped, which is sound in element text, so only element text is substituted: the HTML
 * is scanned once, and a variable anywhere else (inside a tag, attribute values included, or a
 * comment) is left as written and listed in `unresolved`, like unknown variables and ones
 * without a value (they block sending; templates refuse them at save, see
 * `unsafeTemplateVariables`). The result is cleaned again by the outgoing profile at send.
 */
export function fillTemplateHtml(
  html: string,
  values: TemplateValues,
): { html: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const text = (segment: string) => {
    const { result, unresolved: missing } = fill(segment, values, escapeHtml);
    for (const name of missing) if (!unresolved.includes(name)) unresolved.push(name);
    return result;
  };
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += text(html.slice(i));
      break;
    }
    out += text(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const stop = end < 0 ? html.length : end + 3;
      out += unsafeContext(html.slice(lt, stop), unresolved);
      i = stop;
      continue;
    }
    // `<` not starting a tag is text (`a < b`).
    if (!/[A-Za-z/!?]/.test(html.charAt(lt + 1))) {
      out += '<';
      i = lt + 1;
      continue;
    }
    // A tag, attributes included, is never substituted (an `href` or `src` value is a URL,
    // where escaping does not make a value safe). Quoted values may contain `>`.
    let j = lt;
    while (j < html.length && html[j] !== '>') {
      const c = html[j];
      if (c === '"' || c === "'") {
        const close = html.indexOf(c, j + 1);
        if (close < 0) {
          j = html.length;
          break;
        }
        j = close;
      }
      j++;
    }
    const stop = Math.min(html.length, j + 1);
    out += unsafeContext(html.slice(lt, stop), unresolved);
    i = stop;
  }
  return { html: out, unresolved };
}

/** Variables a template's HTML uses outside element text (in tags or comments): never filled. */
export function unsafeTemplateVariables(html: string): string[] {
  const values = Object.fromEntries(TEMPLATE_VARIABLES.map((name) => [name, 'x']));
  return fillTemplateHtml(html, values).unresolved;
}

/**
 * Substitutes template variables into a subject or other one-line text: values lose control
 * characters and line breaks (no header injection), nothing is escaped.
 */
export function fillTemplateText(
  text: string,
  values: TemplateValues,
): { text: string; unresolved: string[] } {
  const { result, unresolved } = fill(text, values, (value) => value);
  return { text: oneLine(result, 1000), unresolved };
}

/** First name from a display name: `Ada Lovelace` → `Ada`, `Lovelace, Ada` → `Ada`. */
export function firstName(displayName: string | null | undefined): string | null {
  const name = oneLine(displayName ?? '', 200).replace(/^["']|["']$/g, '');
  if (name === '' || name.includes('@')) return null;
  const comma = name.indexOf(',');
  const given = comma > 0 ? name.slice(comma + 1).trim() : name;
  return given.split(' ')[0] || null;
}
