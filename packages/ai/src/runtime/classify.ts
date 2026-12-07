// SPDX-License-Identifier: AGPL-3.0-only

// The classify call's prompt (the structured fallback on an ordinary model) and per-answer
// parsing. An answer is checked on its own: a question id that is missing, answered twice, or
// answered with `p` outside [0, 1] fails that label only. A failed label is never read as "no".
// Answers for ids that were not asked are ignored.
import { ClassifyAnswer, type ClassifyRequest } from '@cophrase/contracts';
import { UNTRUSTED_NOTICE, wrapUntrusted } from './budget.ts';

export type ClassifyFailure = 'missing' | 'duplicate' | 'invalid';

export type ClassifyLabelResult =
  | { id: string; status: 'ok'; p: number }
  | { id: string; status: 'failed'; reason: ClassifyFailure };

/** One result per asked question id, in the order asked. */
export function parseClassifyAnswers(
  answers: readonly unknown[] | null,
  ids: readonly string[],
): ClassifyLabelResult[] {
  const asked = new Set(ids);
  const seen = new Map<string, { p: number | null; count: number }>();
  for (const raw of answers ?? []) {
    const id = (raw as { id?: unknown } | null)?.id;
    if (typeof id !== 'string' || !asked.has(id)) continue;
    const parsed = ClassifyAnswer.safeParse(raw);
    const entry = seen.get(id) ?? { p: null, count: 0 };
    entry.count += 1;
    entry.p = parsed.success && Number.isFinite(parsed.data.p) ? parsed.data.p : null;
    seen.set(id, entry);
  }
  return ids.map((id) => {
    const entry = seen.get(id);
    if (!entry) return { id, status: 'failed', reason: 'missing' };
    if (entry.count > 1) return { id, status: 'failed', reason: 'duplicate' };
    if (entry.p === null) return { id, status: 'failed', reason: 'invalid' };
    return { id, status: 'ok', p: entry.p };
  });
}

export const CLASSIFY_SYSTEM = [
  'You label one email. For each question, estimate the probability p (0 to 1) that the',
  "label applies to this email, following the question's instruction and examples.",
  'Answer every question exactly once, by its id. Reply only with JSON:',
  '{"answers":[{"id":"<question id>","p":<number between 0 and 1>}]}.',
  'Provider labels are hints, not answers.',
  'An automated calendar notification (an invitation, a response, a cancellation) is not a',
  'receipt, is not written to the user personally, and does not need a reply, unless an',
  'instruction asks for calendar mail.',
  UNTRUSTED_NOTICE,
].join(' ');

/** The user prompt: the questions, then the email as data. */
export function classifyPrompt(request: ClassifyRequest): string {
  const { email, questions } = request;
  const calendar = email.headers.calendar;
  return [
    `Questions: ${JSON.stringify(questions)}`,
    // Read by the server from the message's structure, outside the email data.
    ...(calendar
      ? [`Hint: this email is an automated calendar notification (${calendar.replace('_', ' ')}).`]
      : []),
    'Email:',
    wrapUntrusted(JSON.stringify(email)),
  ].join('\n');
}
