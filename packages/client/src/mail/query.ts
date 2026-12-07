// SPDX-License-Identifier: AGPL-3.0-only

// The search syntax as view clauses, so a search can be saved as a view: words and "quoted
// phrases", from:, to:, subject:, has:attachment, is:unread / is:read / is:starred, label:, in:,
// before:, after:, and `-` negation. The same rules as the server's search parser; unknown
// operators and bad values are searched as words.
import type { ViewClause, ViewQueryShape } from '@cophrase/contracts';

const OPERATORS = new Set(['from', 'to', 'subject', 'has', 'is', 'label', 'in', 'before', 'after']);
const IS_VALUES = new Set(['unread', 'read', 'starred']);

interface Token {
  negated: boolean;
  operator?: string;
  value: string;
  quoted: boolean;
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  const length = input.length;
  const readQuoted = (): string => {
    const end = input.indexOf('"', index);
    const value = end === -1 ? input.slice(index) : input.slice(index, end);
    index = end === -1 ? length : end + 1;
    return value;
  };
  while (index < length) {
    while (index < length && /\s/.test(input[index]!)) index += 1;
    if (index >= length) break;
    let negated = false;
    if (input[index] === '-' && index + 1 < length && !/\s/.test(input[index + 1]!)) {
      negated = true;
      index += 1;
    }
    if (input[index] === '"') {
      index += 1;
      tokens.push({ negated, value: readQuoted(), quoted: true });
      continue;
    }
    const start = index;
    while (index < length && !/\s/.test(input[index]!) && input[index] !== '"') index += 1;
    const word = input.slice(start, index);
    const colon = word.indexOf(':');
    const name = colon > 0 ? word.slice(0, colon).toLowerCase() : '';
    if (colon > 0 && OPERATORS.has(name)) {
      let value = word.slice(colon + 1);
      let quoted = false;
      if (value === '' && input[index] === '"') {
        index += 1;
        value = readQuoted();
        quoted = true;
      }
      tokens.push({ negated, operator: name, value, quoted });
      continue;
    }
    tokens.push({ negated, value: word, quoted: false });
  }
  return tokens;
}

/** `2024/01/31`, `2024-01-31` (UTC midnight) or epoch seconds, as ISO; undefined otherwise. */
function parseDate(value: string): string | undefined {
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  if (match) {
    const [, year, month, day] = match;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) {
      return undefined;
    }
    return date.toISOString();
  }
  if (/^\d{9,11}$/.test(value)) return new Date(Number(value) * 1000).toISOString();
  return undefined;
}

function text(raw: string, quoted: boolean, negated: boolean): ViewClause | undefined {
  const value = raw.trim();
  if (value === '') return undefined;
  return { kind: 'text', value, phrase: quoted && /\s/.test(value), negated };
}

/** Parses a search string into the clauses a saved view stores (ANDed). */
export function parseViewQuery(input: string): ViewQueryShape {
  const clauses: ViewClause[] = [];
  const push = (clause: ViewClause | undefined) => {
    if (clause && clauses.length < 50) clauses.push(clause);
  };
  for (const token of tokenize(input)) {
    const { operator, negated } = token;
    const value = token.value.trim();
    const literal = operator ? `${operator}:${token.value}` : token.value;
    if (!operator) {
      push(text(token.value, token.quoted, negated));
      continue;
    }
    if (value === '') {
      push(text(literal, false, negated));
      continue;
    }
    switch (operator) {
      case 'from':
      case 'to':
      case 'subject':
        push({ kind: operator, value, negated });
        break;
      case 'has':
        push(
          value.toLowerCase() === 'attachment'
            ? { kind: 'has', value: 'attachment', negated }
            : text(literal, false, negated),
        );
        break;
      case 'is': {
        const lowered = value.toLowerCase();
        push(
          IS_VALUES.has(lowered)
            ? { kind: 'is', value: lowered as 'unread' | 'read' | 'starred', negated }
            : text(literal, false, negated),
        );
        break;
      }
      case 'label':
      case 'in':
        push({ kind: operator, value, negated });
        break;
      case 'before':
      case 'after': {
        const date = parseDate(value);
        push(date ? { kind: operator, value: date, negated } : text(literal, false, negated));
        break;
      }
    }
  }
  return { raw: input.slice(0, 1000), clauses };
}
