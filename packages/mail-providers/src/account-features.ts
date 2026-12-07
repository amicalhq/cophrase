// SPDX-License-Identifier: AGPL-3.0-only

// Shared pieces of the account features the provider holds (automatic replies, the user's own
// contacts): the HTML ⇄ plain text conversion of reply messages, and the refusal mapping that keeps
// a missing scope from stopping the mailbox.
import type { ContactFields, ProviderContact } from '@cophrase/contracts';
import { ProviderError } from './adapter.ts';

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function codePointText(code: number): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '�';
  if (code >= 0xd800 && code <= 0xdfff) return '�';
  return String.fromCodePoint(code);
}

/**
 * A reply message's HTML as plain text: line and block breaks become newlines, tags go, entities
 * are decoded, runs of blank lines collapse to one. Only used for display in a text field.
 */
export function replyHtmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?(<\/\1>|$)/gi, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]*>?/g, '')
    .replace(/&(#\d{1,8}|#x[0-9a-f]{1,8}|[a-z]+);/gi, (entity, name: string) => {
      if (name.startsWith('#x') || name.startsWith('#X'))
        return codePointText(parseInt(name.slice(2), 16));
      if (name.startsWith('#')) return codePointText(parseInt(name.slice(1), 10));
      return ENTITIES[name.toLowerCase()] ?? entity;
    })
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Whether a submitted reply message is the text the stored settings read as (line endings and
 * outer whitespace aside): then the stored message, formatting included, is left as it is.
 */
export function sameReplyText(a: string, b: string): boolean {
  const norm = (text: string) => text.replace(/\r\n?/g, '\n').trim();
  return norm(a) === norm(b);
}

/** Plain text as minimal HTML (escaped, newlines as `<br>`), for providers that store HTML. */
export function textToReplyHtml(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  return escaped.replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');
}

/**
 * The provider refused the call (403, not a throttle): the grant lacks the feature's scope, or the
 * account cannot use it. `not_supported`, so the caller shows a reconnect instead of stopping the
 * mailbox, as `auth_revoked` would.
 */
export function featureRefused(name: string, status: number): ProviderError {
  return new ProviderError('not_supported', `${name}: ${status} (not allowed for this grant)`);
}

/**
 * A "new" contact that turned out to exist already (its address matched): the existing contact
 * gains the form's addresses and phones (no repeats, existing ones first), and takes the name,
 * company and note from the form only where the form has one. Nothing the contact had is lost.
 */
export function mergeIntoContact(existing: ProviderContact, form: ContactFields): ContactFields {
  const emails = [...existing.emails];
  const seenEmails = new Set(emails.map((email) => email.trim().toLowerCase()));
  for (const email of form.emails) {
    const key = email.trim().toLowerCase();
    if (!key || seenEmails.has(key)) continue;
    seenEmails.add(key);
    emails.push(email);
  }
  const phoneKey = (number: string) => number.replace(/[^\d+]/g, '');
  const phones = [...existing.phones];
  const seenPhones = new Set(phones.map((phone) => phoneKey(phone.number)));
  for (const phone of form.phones) {
    const key = phoneKey(phone.number);
    if (!key || seenPhones.has(key)) continue;
    seenPhones.add(key);
    phones.push(phone);
  }
  return normalizeContactFields({
    name: form.name?.trim() ? form.name : existing.name,
    emails,
    phones,
    company: form.company?.trim() ? form.company : existing.company,
    note: form.note?.trim() ? form.note : existing.note,
  });
}

/** Trims fields, drops empty and repeated addresses and phones (first wins), keeps the order. */
export function normalizeContactFields(fields: ContactFields): ContactFields {
  const emails: string[] = [];
  const seen = new Set<string>();
  for (const email of fields.emails) {
    const trimmed = email.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    emails.push(trimmed);
  }
  const phones = fields.phones
    .map((phone) => ({ number: phone.number.trim(), type: phone.type }))
    .filter((phone) => phone.number !== '');
  const text = (value: string | null) => (value?.trim() ? value.trim() : null);
  return {
    name: text(fields.name),
    emails,
    phones,
    company: text(fields.company),
    note: fields.note?.trim() ? fields.note : null,
  };
}
