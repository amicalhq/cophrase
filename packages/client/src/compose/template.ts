// SPDX-License-Identifier: AGPL-3.0-only

// "Insert template" in the composer: variables filled in from the draft's first recipient and the
// sending identity, the way the server fills a draft created from a template. Only text nodes are
// filled (as plain text; the serializer escapes it); variables in attributes (a link's address,
// an image source) and variables without a value stay as written, are highlighted by the editor
// and block sending until the user edits them out.
import { TEMPLATE_VARIABLES, type TemplateVariable } from '@cophrase/contracts';

export type TemplateValues = Partial<Record<TemplateVariable, string | null>>;

const VARIABLE = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
const MAX_DEPTH = 200;
/** Control characters and the Unicode line and paragraph separators. */
// eslint-disable-next-line no-control-regex
const BREAKS = new RegExp('[\\u0000-\\u001f\\u007f\\u2028\\u2029]+', 'g');

/** One line, at most 200 characters (header-safe and never a layout break). */
function oneLine(value: string): string {
  return value.replace(BREAKS, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

export function firstName(name: string | null | undefined): string | null {
  const clean = name ? oneLine(name.replace(/^"|"$/g, '')) : '';
  if (!clean || clean.includes('@')) return null;
  // "Last, First" → First.
  if (clean.includes(',')) return clean.split(',')[1]?.trim().split(' ')[0] || null;
  return clean.split(' ')[0] ?? null;
}

/** Values for a message to `recipient` from `sender`. */
export function templateValuesFor(
  recipient: { name?: string | undefined; email: string } | undefined,
  sender: { name?: string | null | undefined } | undefined,
): TemplateValues {
  const name = recipient?.name ? oneLine(recipient.name) : '';
  const usable = name && !name.includes('@') ? name : null;
  return {
    'recipient.name': usable,
    'recipient.first_name': firstName(usable),
    'sender.first_name': firstName(sender?.name ?? null),
  };
}

function fill(text: string, values: TemplateValues): string {
  return text.replace(VARIABLE, (match, name: string) => {
    if (!(TEMPLATE_VARIABLES as readonly string[]).includes(name)) return match;
    const value = values[name as TemplateVariable];
    return value ? oneLine(value) : match;
  });
}

/** Fills variables in a subject (one line). */
export function fillTemplateText(text: string, values: TemplateValues): string {
  return fill(text, values);
}

/** Fills variables in the text nodes of an editor document; returns a new document. */
export function fillTemplateDoc<T extends Record<string, unknown> | null>(
  doc: T,
  values: TemplateValues,
): T {
  if (!doc) return doc;
  const walk = (node: unknown, depth: number, key: string | null): unknown => {
    if (typeof node === 'string') return key === 'text' ? fill(node, values) : node;
    if (depth > MAX_DEPTH || node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child) => walk(child, depth + 1, null));
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(node as Record<string, unknown>)) {
      // Attributes are never filled.
      out[name] = name === 'attrs' ? value : walk(value, depth + 1, name);
    }
    return out;
  };
  return walk(doc, 0, null) as T;
}
