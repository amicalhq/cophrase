// SPDX-License-Identifier: AGPL-3.0-only

// A template as a draft starts from it (`mail.draft.create {templateId}` and the composer's
// "Insert template"): its subject, HTML, editor document and attachments with the variables
// filled in. Values come from `contact_addresses.display_name` (sender-controlled), the
// recipient's header name and the sending identity; they are made one line and HTML-escaped in
// HTML (src/quote/imported.ts), written as plain text into the editor document, and stripped of
// line breaks in the subject. Unknown variables and variables without a value stay as written
// and are listed in `unresolved`, which blocks sending until the user edits them out.
import { organizationScope } from '@cophrase/db';
import { TEMPLATE_VARIABLES, type Address, type StoredAttachment } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, or } from 'drizzle-orm';
import { oneLine } from '../quote/attribution.ts';
import {
  fillTemplateHtml,
  fillTemplateText,
  firstName,
  type TemplateValues,
} from '../quote/imported.ts';
import { contactAddresses, templates } from '../schema.ts';

export interface TemplateOwner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export interface FilledTemplate {
  templateId: Id<'tpl'>;
  subject: string;
  html: string;
  /** The editor document with variables filled in; null when the template has none. */
  doc: Record<string, unknown> | null;
  attachments: StoredAttachment[];
  /** Variables left as written (unknown or without a value), in order of first use. */
  unresolved: string[];
}

/** A template the user may use: their own, or one shared with the organization. */
export async function usableTemplate(db: Executor, owner: TemplateOwner, templateId: Id<'tpl'>) {
  const [row] = await db
    .select()
    .from(templates)
    .where(
      organizationScope(owner.organizationId).where(
        templates,
        eq(templates.id, templateId),
        or(eq(templates.userId, owner.userId), eq(templates.visibility, 'organization')),
      ),
    );
  return row ?? null;
}

/**
 * Variable values for a message to `recipient` from `sender`: the recipient's name is the last
 * display name seen for the address (`contact_addresses`), else the name in the header.
 */
export async function templateValues(
  db: Executor,
  owner: TemplateOwner,
  recipient: Address | null,
  sender: { name?: string | null } | null,
): Promise<TemplateValues> {
  let name = recipient?.name ? oneLine(recipient.name, 200) : '';
  const address = recipient?.email.trim().toLowerCase();
  if (address) {
    const [row] = await db
      .select({ displayName: contactAddresses.displayName })
      .from(contactAddresses)
      .where(
        organizationScope(owner.organizationId).where(
          contactAddresses,
          eq(contactAddresses.userId, owner.userId),
          eq(contactAddresses.address, address),
        ),
      );
    if (row?.displayName) name = oneLine(row.displayName, 200);
  }
  const usable = name !== '' && !name.includes('@') ? name : null;
  return {
    'recipient.name': usable,
    'recipient.first_name': firstName(usable),
    'sender.first_name': firstName(sender?.name ?? null),
  };
}

/**
 * Fills variables in the text nodes of an editor (Tiptap) document; returns a new document.
 * Variables in any other string (node and mark attributes: a link's address, an image source)
 * are left as written and listed in `unresolved`, as `fillTemplateHtml` does for tags.
 */
export function fillTemplateDoc(
  doc: Record<string, unknown> | null,
  values: TemplateValues,
): { doc: Record<string, unknown> | null; unresolved: string[] } {
  const unresolved: string[] = [];
  if (!doc) return { doc: null, unresolved };
  const walk = (node: unknown, depth: number, key: string | null): unknown => {
    if (typeof node === 'string') {
      if (key === 'text') return fillText(node, values, unresolved);
      for (const match of node.matchAll(VARIABLE)) {
        if (!unresolved.includes(match[1]!)) unresolved.push(match[1]!);
      }
      return node;
    }
    if (depth > 200 || node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child) => walk(child, depth + 1, null));
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(node as Record<string, unknown>)) {
      out[name] = walk(value, depth + 1, name);
    }
    return out;
  };
  return { doc: walk(doc, 0, null) as Record<string, unknown>, unresolved };
}

/** Variables an editor document uses outside text nodes (never filled). */
export function docAttributeVariables(doc: Record<string, unknown> | null): string[] {
  const values = Object.fromEntries(TEMPLATE_VARIABLES.map((name) => [name, 'x']));
  return fillTemplateDoc(doc, values).unresolved;
}

/** Same syntax as `templateVariables` in `@cophrase/contracts`. */
const VARIABLE = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;

/** Replaces variables in a text node, keeping the node's own spacing; values are one line. */
function fillText(text: string, values: TemplateValues, unresolved: string[]): string {
  return text.replace(VARIABLE, (match, name: string) => {
    const raw = Object.hasOwn(values, name)
      ? (values as Record<string, string | null | undefined>)[name]
      : undefined;
    const value = typeof raw === 'string' ? oneLine(raw, 200) : '';
    if (value === '') {
      if (!unresolved.includes(name)) unresolved.push(name);
      return match;
    }
    return value;
  });
}

/** The template with variables filled in for a message to `recipient`; null when not usable. */
export async function fillTemplate(
  db: Executor,
  owner: TemplateOwner,
  templateId: Id<'tpl'>,
  context: { recipient: Address | null; sender: { name?: string | null } | null },
): Promise<FilledTemplate | null> {
  const row = await usableTemplate(db, owner, templateId);
  if (!row) return null;
  const values = await templateValues(db, owner, context.recipient, context.sender);
  const subject = fillTemplateText(row.subject, values);
  const html = fillTemplateHtml(row.html, values);
  const doc = fillTemplateDoc((row.doc as Record<string, unknown> | null) ?? null, values);
  const unresolved: string[] = [];
  for (const name of [...subject.unresolved, ...html.unresolved, ...doc.unresolved]) {
    if (!unresolved.includes(name)) unresolved.push(name);
  }
  return {
    templateId: row.id,
    subject: subject.text,
    html: html.html,
    doc: doc.doc,
    attachments: row.attachments as StoredAttachment[],
    unresolved,
  };
}
