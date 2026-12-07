// SPDX-License-Identifier: AGPL-3.0-only

// Gmail-style search syntax, the same for every provider:
//   words and "quoted phrases" (full text), from:, to:, subject:, has:attachment,
//   is:unread / is:read / is:starred, label:, in:, before:, after:, and `-` negation of any
//   of them. Operator values may be quoted (subject:"weekly report"). Unknown operators are
//   searched as plain words. All clauses must match (AND).

export type Clause =
  | { kind: 'text'; value: string; phrase: boolean; negated: boolean }
  | { kind: 'from' | 'to' | 'subject'; value: string; negated: boolean }
  | { kind: 'has'; value: 'attachment' | 'list'; negated: boolean }
  | { kind: 'is'; value: 'unread' | 'read' | 'starred'; negated: boolean }
  | { kind: 'label'; value: string; negated: boolean }
  | { kind: 'in'; value: string; negated: boolean }
  | { kind: 'before' | 'after'; value: Date; negated: boolean };

export interface ParsedQuery {
  clauses: Clause[];
}

const OPERATORS = new Set(['from', 'to', 'subject', 'has', 'is', 'label', 'in', 'before', 'after']);

interface Token {
  negated: boolean;
  /** Operator name, lowercased, when the token is `name:value`. */
  operator?: string;
  value: string;
  quoted: boolean;
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  const length = input.length;
  const readQuoted = (): string => {
    // Starts after the opening quote; an unterminated quote runs to the end.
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
    // A word directly followed by a quote ("foo"bar) continues as a separate token.
    tokens.push({ negated, value: word, quoted: false });
  }
  return tokens;
}

/** `2024/01/31`, `2024-01-31` (UTC midnight) or epoch seconds, as Gmail accepts. */
export function parseSearchDate(value: string): Date | undefined {
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(value);
  if (match) {
    const [, year, month, day] = match;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) {
      return undefined;
    }
    return date;
  }
  if (/^\d{9,11}$/.test(value)) return new Date(Number(value) * 1000);
  return undefined;
}

const IS_VALUES = new Set(['unread', 'read', 'starred']);

function textClause(token: Token, raw: string): Clause | undefined {
  const value = raw.trim();
  if (value === '') return undefined;
  return { kind: 'text', value, phrase: token.quoted && /\s/.test(value), negated: token.negated };
}

export function parseSearchQuery(input: string): ParsedQuery {
  const clauses: Clause[] = [];
  for (const token of tokenize(input)) {
    const { operator, negated } = token;
    const value = token.value.trim();
    const literal = operator ? `${operator}:${token.value}` : token.value;
    if (!operator) {
      const clause = textClause(token, token.value);
      if (clause) clauses.push(clause);
      continue;
    }
    if (value === '') {
      const clause = textClause({ ...token, quoted: false }, literal);
      if (clause) clauses.push(clause);
      continue;
    }
    switch (operator) {
      case 'from':
      case 'to':
      case 'subject':
        clauses.push({ kind: operator, value, negated });
        break;
      case 'has':
        if (value.toLowerCase() === 'attachment' || value.toLowerCase() === 'list') {
          // `list`: a mailing-list message (List-Id or List-Unsubscribe); `-has:list` is people.
          clauses.push({
            kind: 'has',
            value: value.toLowerCase() as 'attachment' | 'list',
            negated,
          });
        } else {
          clauses.push({ kind: 'text', value: literal, phrase: false, negated });
        }
        break;
      case 'is': {
        const lowered = value.toLowerCase();
        if (IS_VALUES.has(lowered)) {
          clauses.push({ kind: 'is', value: lowered as 'unread' | 'read' | 'starred', negated });
        } else {
          clauses.push({ kind: 'text', value: literal, phrase: false, negated });
        }
        break;
      }
      case 'label':
      case 'in':
        clauses.push({ kind: operator, value, negated });
        break;
      case 'before':
      case 'after': {
        const date = parseSearchDate(value);
        if (date) clauses.push({ kind: operator, value: date, negated });
        else clauses.push({ kind: 'text', value: literal, phrase: false, negated });
        break;
      }
    }
  }
  return { clauses };
}

/** Whether the query needs message bodies (full-text terms) or only headers. */
export function needsBodies(query: ParsedQuery): boolean {
  return query.clauses.some((clause) => clause.kind === 'text');
}

/**
 * The oldest message time the query can match (`after:`), or undefined when unbounded.
 * Negated date clauses flip: `-before:D` is `after:D`.
 */
export function lowerBound(query: ParsedQuery): Date | undefined {
  let bound: Date | undefined;
  for (const clause of query.clauses) {
    const isLower =
      (clause.kind === 'after' && !clause.negated) || (clause.kind === 'before' && clause.negated);
    if (isLower && (clause.kind === 'after' || clause.kind === 'before')) {
      if (!bound || clause.value > bound) bound = clause.value;
    }
  }
  return bound;
}
