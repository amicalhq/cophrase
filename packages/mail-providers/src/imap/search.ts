// SPDX-License-Identifier: AGPL-3.0-only

// Maps the simple terms of a user's search string onto IMAP SEARCH criteria. Unknown operators
// fall back to full-text terms; every term is ANDed.
import type { SearchObject } from 'imapflow';

const TOKEN = /(-?)(?:([a-z]+):)?(?:"([^"]*)"|(\S+))/gi;

function parseDate(value: string): Date | null {
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime()) ? null : date;
}

function term(operator: string | undefined, value: string): SearchObject | null {
  switch (operator?.toLowerCase()) {
    case 'from':
      return { from: value };
    case 'to':
      return { to: value };
    case 'cc':
      return { cc: value };
    case 'bcc':
      return { bcc: value };
    case 'subject':
      return { subject: value };
    case 'is':
      switch (value.toLowerCase()) {
        case 'unread':
          return { seen: false };
        case 'read':
          return { seen: true };
        case 'starred':
        case 'flagged':
          return { flagged: true };
        case 'draft':
          return { draft: true };
        default:
          return null;
      }
    case 'has':
      // IMAP cannot search for attachments; multipart/mixed is the usual container for them.
      return value.toLowerCase() === 'attachment'
        ? { header: { 'content-type': 'multipart/mixed' } }
        : null;
    case 'before':
    case 'after': {
      const date = parseDate(value);
      if (!date) return { text: `${operator}:${value}` };
      return operator.toLowerCase() === 'before' ? { before: date } : { since: date };
    }
    case undefined:
      return value ? { text: value } : null;
    default:
      return { text: `${operator}:${value}` };
  }
}

/**
 * Parses a query into IMAP SEARCH criteria. Each term gets its own nesting level (a one-element
 * `or` compiles to just its operand), so repeated keys such as two free-text words still AND.
 */
export function toSearchObject(query: string): SearchObject {
  const terms: SearchObject[] = [];
  for (const match of query.matchAll(TOKEN)) {
    const [, negate, operator, quoted, bare] = match;
    const criteria = term(operator, quoted ?? bare ?? '');
    if (criteria) terms.push(negate ? { not: criteria } : criteria);
  }
  if (terms.length === 0) return { all: true };
  let combined: SearchObject = terms.at(-1)!;
  for (let i = terms.length - 2; i >= 0; i -= 1) combined = { ...terms[i], or: [combined] };
  return combined;
}
