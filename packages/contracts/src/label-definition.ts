// SPDX-License-Identifier: Apache-2.0

// What makes an app label apply itself: a filter over message facts, or an AI instruction answered by the labeling pass. Stored on the
// label (`mail.labels.definition`), so it syncs with the `label` entity and is backed up with it.
// `MessageCondition` is shared with automation conditions. Kept apart from `mail.ts` and `ai.ts`
// so both can use it without an import cycle.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';

/** At most this many active AI labels per mailbox owner; the 31st is refused. */
export const MAX_AI_LABELS = 30;
/** Examples kept per AI label (oldest dropped first). */
export const MAX_LABEL_EXAMPLES = 10;
/** Examples per label sent in one classify request (the newest of each verdict first). */
export const MAX_REQUEST_EXAMPLES = 3;
/** Characters of body text kept in an example. */
export const LABEL_EXCERPT_CHARS = 200;
/**
 * Input tokens one owner's AI label questions may take in a classify request with every example
 * dropped: the 8,000-token request cap less the fixed prompt (≈ 400) and a maximally shrunk email
 * (≈ 1,300). Label create and update refuse a set over it, so the request always fits.
 */
export const CLASSIFY_QUESTION_TOKENS = 6_000;

/** Estimated tokens (≈ 4 characters each) of the questions for these labels, without examples. */
export function classifyQuestionTokens(
  labels: readonly { name: string; instruction: string }[],
): number {
  const questions = labels.map((label, index) => ({
    id: `q${index + 1}`,
    name: label.name,
    instruction: label.instruction,
    examples: [],
  }));
  return Math.ceil(JSON.stringify(questions).length / 4);
}

/** Conditions per filter label or automation (ANDed). */
export const MAX_CONDITIONS = 20;

const negated = { negated: z.boolean().default(false) };

const Domain = z
  .string()
  .toLowerCase()
  .regex(/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/);

const AddressMatch = z
  .object({
    addresses: z.array(z.email().toLowerCase()).max(100).default([]),
    domains: z.array(Domain).max(100).default([]),
  })
  .refine((v) => v.addresses.length + v.domains.length > 0, 'Name an address or a domain');

/**
 * One fact about a message, evaluated in memory on the triggering message. Every kind can be
 * negated. There is no AI condition: AI judgement is expressed as an AI label, then matched with
 * `label`.
 */
export const MessageCondition = z.discriminatedUnion('kind', [
  /** The message carries the label (provider labels included); `negated` for "does not". */
  z.object({ kind: z.literal('label'), labelId: idSchema('lbl'), ...negated }),
  z.object({ kind: z.literal('from'), match: AddressMatch, ...negated }),
  /** Any of To or Cc. */
  z.object({ kind: z.literal('to'), match: AddressMatch, ...negated }),
  /** One of the mailbox's own addresses or aliases is in To or Cc. */
  z.object({ kind: z.literal('toMe'), ...negated }),
  /** The message has a `List-Id` or `List-Unsubscribe` header. */
  z.object({ kind: z.literal('listMail'), ...negated }),
  /** No earlier message from this sender in the owner's mailboxes. */
  z.object({ kind: z.literal('firstTimeSender'), ...negated }),
  /** The sender's domain authenticated the message (DMARC-aligned SPF or DKIM). */
  z.object({ kind: z.literal('authenticated'), ...negated }),
  z.object({ kind: z.literal('hasAttachment'), ...negated }),
  /** The message carries a calendar invitation. */
  z.object({ kind: z.literal('hasInvite'), ...negated }),
  z.object({
    kind: z.literal('header'),
    name: z.string().regex(/^[A-Za-z0-9-]{1,76}$/),
    contains: z.string().min(1).max(200),
    ...negated,
  }),
  z.object({ kind: z.literal('subjectContains'), value: z.string().min(1).max(200), ...negated }),
  z.object({ kind: z.literal('bodyContains'), value: z.string().min(1).max(200), ...negated }),
  /** A provider category (Gmail `category_*`, an Outlook category name). */
  z.object({ kind: z.literal('providerCategory'), value: z.string().min(1).max(64), ...negated }),
]);
export type MessageCondition = z.infer<typeof MessageCondition>;

export const LABEL_VERDICTS = ['yes', 'no'] as const;
export const LabelVerdict = z.enum(LABEL_VERDICTS);
export type LabelVerdict = z.infer<typeof LabelVerdict>;

/**
 * A bounded snapshot of a corrected message, so a deleted message never breaks a label and the
 * prompt needs no mail read. `ref` is the provider identity (it survives a rebuild).
 */
export const LabelExample = z.object({
  verdict: LabelVerdict,
  from: z.string().max(320),
  subject: z.string().max(300),
  excerpt: z.string().max(LABEL_EXCERPT_CHARS),
  ref: z.object({ mailboxId: idSchema('mbx'), providerMessageId: z.string().min(1).max(512) }),
  addedAt: z.iso.datetime({ offset: true }),
});
export type LabelExample = z.infer<typeof LabelExample>;

export const LABEL_APPLIES_TO = ['received', 'sent', 'both'] as const;
export const LabelAppliesTo = z.enum(LABEL_APPLIES_TO);
export type LabelAppliesTo = z.infer<typeof LabelAppliesTo>;

export const DEFAULT_LABEL_THRESHOLD = 0.7;

/** `null` on the label means a plain label (`none`): applied only by hand. Only app labels have one. */
export const LabelDefinition = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('filter'),
    match: z.array(MessageCondition).min(1).max(MAX_CONDITIONS),
  }),
  z.object({
    kind: z.literal('ai'),
    instruction: z.string().trim().min(1).max(500),
    /** Applied when the model's probability is at least this. */
    threshold: z.number().min(0.5).max(0.99).default(DEFAULT_LABEL_THRESHOLD),
    examples: z.array(LabelExample).max(MAX_LABEL_EXAMPLES).default([]),
    appliesTo: LabelAppliesTo.default('received'),
  }),
]);
export type LabelDefinition = z.infer<typeof LabelDefinition>;
export type LabelDefinitionKind = LabelDefinition['kind'] | 'none';
