// SPDX-License-Identifier: AGPL-3.0-only

// The classify request for one message: the email as data (headers, a truncated text body, the
// provider labels as hints) and one question per AI label with at most three examples (the
// newest of each verdict first; excerpts are at most 200 characters by the label schema). The
// runtime then fits it under the 8,000-token cap (one example per label, then a shorter body).
//
// Hashes key the classify cache: the content hash covers what the model saw of the message, the
// definition hash what it was asked (name, instruction and the examples sent). A threshold change
// does not change the answer, so it is not part of the hash.
import {
  AI_LIMITS,
  MAX_REQUEST_EXAMPLES,
  type CalendarMethod,
  type ClassifyCalendarKind,
  type ClassifyExample,
  type ClassifyQuestion,
  type ClassifyRequest,
  type LabelExample,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { createHash } from 'node:crypto';
import { bodyText } from '../runtime/budget.ts';
import type { AiLabel, MessageFacts } from './facts.ts';

type Email = ClassifyRequest['email'];

/** The calendar notification a message's calendar method makes it (a hint for every label). */
export const CALENDAR_KIND: Record<CalendarMethod, ClassifyCalendarKind> = {
  REQUEST: 'invitation',
  REPLY: 'response',
  CANCEL: 'cancellation',
  COUNTER: 'counter_proposal',
  PUBLISH: 'published_event',
};

const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

function address(value: { name?: string; email: string } | null | undefined): string {
  if (!value) return '';
  return clip(value.name ? `${value.name} <${value.email}>` : value.email, 320);
}

/** The email part of a classify request. */
export function classifyEmail(facts: MessageFacts): Email {
  const { row } = facts;
  const text =
    facts.body && (facts.body.text?.trim() || facts.body.html)
      ? bodyText(facts.body, AI_LIMITS.classifyBodyTokens)
      : row.snippet;
  const providerLabels = facts.labels
    .filter((label) => label.source === 'provider')
    .map((label) => clip(label.systemId ?? label.name, 120))
    .slice(0, 50);
  return {
    from: address(row.addresses.from),
    to: (row.addresses.to ?? []).slice(0, 100).map(address),
    cc: (row.addresses.cc ?? []).slice(0, 100).map(address),
    subject: clip(row.subject, 1000),
    date: row.internalDate.toISOString(),
    text: clip(text, 16_000),
    headers: {
      listId: row.listId ? clip(row.listId, 500) : null,
      authenticated: row.fromAuthenticated === true,
      hasAttachment: row.hasAttachments,
      hasInvite: row.calendarMethod !== null,
      // Only when set, so the content hash (the classify cache key) of other mail is unchanged.
      ...(row.calendarMethod ? { calendar: CALENDAR_KIND[row.calendarMethod] } : {}),
    },
    providerLabels,
  };
}

/** At most three examples: the newest of each verdict first, then the next newest. */
export function requestExamples(examples: readonly LabelExample[]): ClassifyExample[] {
  const newest = [...examples].sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  const picked: LabelExample[] = [];
  for (const verdict of ['yes', 'no'] as const) {
    const first = newest.find((example) => example.verdict === verdict);
    if (first) picked.push(first);
  }
  for (const example of newest) {
    if (picked.length >= MAX_REQUEST_EXAMPLES) break;
    if (!picked.includes(example)) picked.push(example);
  }
  return picked.slice(0, MAX_REQUEST_EXAMPLES).map(({ verdict, from, subject, excerpt }) => ({
    verdict,
    from,
    subject,
    excerpt,
  }));
}

export interface BuiltRequest {
  request: ClassifyRequest;
  /** Question id → label. */
  labelOf: Map<string, AiLabel>;
}

/** One question per label (ids `q1`…, opaque to the model), in the order given. */
export function buildClassifyRequest(email: Email, aiLabels: readonly AiLabel[]): BuiltRequest {
  const labelOf = new Map<string, AiLabel>();
  const questions = aiLabels.map((label, index) => {
    const id = `q${index + 1}`;
    labelOf.set(id, label);
    return {
      id,
      name: clip(label.name, 120),
      instruction: label.definition.instruction,
      examples: requestExamples(label.definition.examples),
    };
  });
  return { request: { email, questions }, labelOf };
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** What the model saw of the message. */
export function contentHash(email: Email): string {
  return sha256(email);
}

/** What the model was asked about the label: one question as sent (its id left out). */
export function questionHash(question: ClassifyQuestion): string {
  return sha256({
    name: question.name,
    instruction: question.instruction,
    examples: question.examples,
  });
}

/** Cache key part for the model: provider and model id. */
export function modelKey(providerId: Id<'aip'>, model: string): string {
  return `${providerId}/${model}`;
}
