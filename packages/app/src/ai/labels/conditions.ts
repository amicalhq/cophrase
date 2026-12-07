// SPDX-License-Identifier: AGPL-3.0-only

// The filter-label editor's model: `MessageCondition` as editable rows (a kind, "is"/"is not" and
// the typed text), converted both ways. A row becomes a condition only when the contract accepts
// it, so the server never has to refuse what the editor built.
import { MAX_CONDITIONS, MessageCondition } from '@cophrase/contracts';

export type ConditionKind = MessageCondition['kind'];

/** Kinds a user can add, in the order the picker lists them. */
export const ADDABLE_KINDS: readonly ConditionKind[] = [
  'from',
  'to',
  'toMe',
  'listMail',
  'firstTimeSender',
  'authenticated',
  'hasAttachment',
  'hasInvite',
  'subjectContains',
  'bodyContains',
  'header',
  'providerCategory',
];

export const KIND_TEXT: Record<ConditionKind, string> = {
  label: 'carries a label',
  from: 'is from',
  to: 'is sent to',
  toMe: 'is addressed to me',
  listMail: 'is list mail',
  firstTimeSender: 'is from a first-time sender',
  authenticated: 'passed sender checks',
  hasAttachment: 'has an attachment',
  hasInvite: 'has an invitation',
  header: 'has a header containing',
  subjectContains: 'has a subject containing',
  bodyContains: 'has text containing',
  providerCategory: 'is in the category',
};

/** Whether a kind takes typed text. */
export function takesText(kind: ConditionKind): boolean {
  return (
    kind === 'from' ||
    kind === 'to' ||
    kind === 'header' ||
    kind === 'subjectContains' ||
    kind === 'bodyContains' ||
    kind === 'providerCategory'
  );
}

export interface ConditionDraft {
  kind: ConditionKind;
  negated: boolean;
  /** Addresses and domains (`from`, `to`), the value to look for, or a category. */
  text: string;
  /** The header name (`header`). */
  header: string;
  /** A label condition keeps its label; the editor does not build new ones. */
  labelId: string;
}

export function emptyDraft(kind: ConditionKind): ConditionDraft {
  return { kind, negated: false, text: '', header: '', labelId: '' };
}

export function toDraft(condition: MessageCondition): ConditionDraft {
  const base = { negated: condition.negated, header: '', labelId: '' };
  switch (condition.kind) {
    case 'from':
    case 'to':
      return {
        ...base,
        kind: condition.kind,
        text: [...condition.match.addresses, ...condition.match.domains].join(', '),
      };
    case 'header':
      return { ...base, kind: 'header', text: condition.contains, header: condition.name };
    case 'subjectContains':
    case 'bodyContains':
    case 'providerCategory':
      return { ...base, kind: condition.kind, text: condition.value };
    case 'label':
      return { ...base, kind: 'label', text: '', labelId: condition.labelId };
    default:
      return { ...base, kind: condition.kind, text: '' };
  }
}

/** Splits "a@b.example, example.org" into addresses (with an @) and domains. */
export function splitAddressList(text: string): { addresses: string[]; domains: string[] } {
  const items = text
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return {
    addresses: items.filter((item) => item.includes('@')),
    domains: items.filter((item) => !item.includes('@')),
  };
}

export type ConditionResult =
  { ok: true; condition: MessageCondition } | { ok: false; error: string };

const INCOMPLETE = 'Fill in every condition.';

/** The condition a draft stands for, or why it isn't one yet. */
export function toCondition(draft: ConditionDraft): ConditionResult {
  const negated = draft.negated;
  const text = draft.text.trim();
  let candidate: unknown;
  switch (draft.kind) {
    case 'from':
    case 'to':
      if (text === '') return { ok: false, error: INCOMPLETE };
      candidate = { kind: draft.kind, negated, match: splitAddressList(text) };
      break;
    case 'header':
      if (text === '' || draft.header.trim() === '') return { ok: false, error: INCOMPLETE };
      candidate = { kind: 'header', negated, name: draft.header.trim(), contains: text };
      break;
    case 'subjectContains':
    case 'bodyContains':
    case 'providerCategory':
      if (text === '') return { ok: false, error: INCOMPLETE };
      candidate = { kind: draft.kind, negated, value: text };
      break;
    case 'label':
      candidate = { kind: 'label', negated, labelId: draft.labelId };
      break;
    default:
      candidate = { kind: draft.kind, negated };
  }
  const parsed = MessageCondition.safeParse(candidate);
  if (parsed.success) return { ok: true, condition: parsed.data };
  if (draft.kind === 'from' || draft.kind === 'to')
    return { ok: false, error: 'Use full addresses (ana@example.com) or domains (example.com).' };
  if (draft.kind === 'header')
    return { ok: false, error: 'A header name has letters, numbers and dashes only.' };
  return { ok: false, error: INCOMPLETE };
}

export type ConditionsResult =
  { ok: true; conditions: MessageCondition[] } | { ok: false; error: string };

/** All drafts as conditions (at least one, at most `MAX_CONDITIONS`), or the first problem. */
export function toConditions(drafts: readonly ConditionDraft[]): ConditionsResult {
  if (drafts.length === 0) return { ok: false, error: 'Add at least one condition.' };
  if (drafts.length > MAX_CONDITIONS)
    return { ok: false, error: `Use at most ${MAX_CONDITIONS} conditions.` };
  const conditions: MessageCondition[] = [];
  for (const draft of drafts) {
    const result = toCondition(draft);
    if (!result.ok) return result;
    conditions.push(result.condition);
  }
  return { ok: true, conditions };
}

/** One short line for a condition, for lists ("is not from example.com"). */
export function describeCondition(condition: MessageCondition): string {
  const draft = toDraft(condition);
  const verb = KIND_TEXT[draft.kind];
  const text = condition.kind === 'header' ? `${draft.header}: ${draft.text}` : draft.text;
  const sentence = takesText(draft.kind) ? `${verb} ${text}` : verb;
  return condition.negated ? `is not: ${sentence}` : sentence;
}
