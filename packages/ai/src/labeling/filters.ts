// SPDX-License-Identifier: AGPL-3.0-only

// Filter labels: `MessageCondition`s evaluated in memory on one message (ANDed, each can be
// negated). No model call. `firstTimeSender` is the only condition that reads the database, and
// only when a filter uses it.
//
// Evaluation is three-valued: `unknown` means the answer depends on content the server does not
// have yet, and it is never read as a "no", so a negation of it stays `unknown`. A body that is
// not cached is loaded on demand through a `BodyLoader`; a phrase found in the snippet needs no
// body, and every other answer without one is `unknown`. In an AND a `false` wins over `unknown`,
// so body conditions go last and a message a metadata condition rules out fetches nothing.
//
// `header` matches the headers the mail store keeps (List-Id, List-Unsubscribe, Subject, From,
// To, Cc, Message-ID, In-Reply-To); any other header name never matches (so its negation always
// does). `providerCategory` matches a provider label on the message by category id (Gmail
// `category_promotions` or `promotions`) or by name (an Outlook category).
import { organizationScope, trustedScope } from '@cophrase/db';
import type { MessageCondition } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { mailboxes, messages } from '@cophrase/mail/schema';
import { eq, isNull, lt, ne, sql } from 'drizzle-orm';
import { bodyText } from '../runtime/budget.ts';
import type { DefinedLabel, MessageFacts } from './facts.ts';

export type Truth = boolean | 'unknown';

/** Why a decision could not be made: the body it depends on could not be read. */
export const BODY_UNAVAILABLE = 'body_unavailable';

/** Reads a body that was not cached; null when it cannot be had right now. */
export type BodyLoader = (facts: MessageFacts) => Promise<MessageFacts['body']>;

export interface EvaluationContext {
  bodies?: BodyLoader | undefined;
  /** Filter labels still waiting for the body: not on the message, but not a "no" either. */
  heldLabels?: ReadonlySet<Id<'lbl'>> | undefined;
}

type AddressMatch = Extract<MessageCondition, { kind: 'from' }>['match'];

const lower = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();

function addressMatches(address: string, match: AddressMatch): boolean {
  const email = lower(address);
  if (!email) return false;
  if (match.addresses.some((candidate) => lower(candidate) === email)) return true;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return match.domains.some(
    (candidate) => domain === lower(candidate) || domain.endsWith(`.${lower(candidate)}`),
  );
}

function recipients(facts: MessageFacts): string[] {
  const { to, cc } = facts.row.addresses;
  return [...(to ?? []), ...(cc ?? [])].map((address) => lower(address.email));
}

function headerValue(facts: MessageFacts, name: string): string | null {
  const { row } = facts;
  const list = (values: readonly { name?: string; email: string }[] | undefined) =>
    (values ?? []).map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ');
  switch (name.toLowerCase()) {
    case 'list-id':
      return row.listId;
    case 'list-unsubscribe':
      return row.unsubscribe
        ? [
            row.unsubscribe.mailto ? `<mailto:${row.unsubscribe.mailto}>` : '',
            row.unsubscribe.https ? `<${row.unsubscribe.https}>` : '',
          ]
            .filter(Boolean)
            .join(', ')
        : null;
    case 'subject':
      return row.subject;
    case 'from':
      return row.addresses.from ? list([row.addresses.from]) : null;
    case 'to':
      return list(row.addresses.to);
    case 'cc':
      return list(row.addresses.cc);
    case 'message-id':
      return row.rfcMessageId;
    case 'in-reply-to':
      return row.inReplyTo;
    default:
      return null;
  }
}

/** A known body's whole text (never truncated, or a phrase past the cut would read as absent). */
function knownBodyText(facts: MessageFacts): string {
  if (facts.body && (facts.body.text?.trim() || facts.body.html)) {
    return bodyText(facts.body, Number.POSITIVE_INFINITY);
  }
  return facts.row.snippet;
}

/** Whether an earlier live message from the same sender exists in the owner's mailboxes. */
async function hasEarlierFromSender(db: Executor, facts: MessageFacts): Promise<boolean> {
  const from = lower(facts.row.addresses.from?.email);
  if (!from) return false;
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(
      mailboxes,
      organizationScope(trustedScope(facts.row.organizationId)).where(
        mailboxes,
        eq(mailboxes.id, messages.mailboxId),
      ),
    )
    .where(
      organizationScope(trustedScope(facts.row.organizationId)).where(
        messages,
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, facts.ownerUserId),
        ne(messages.id, facts.row.id),
        isNull(messages.deletedAt),
        lt(messages.internalDate, facts.row.internalDate),
        sql`lower(${messages.addresses} -> 'from' ->> 'email') = ${from}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Evaluates conditions against one message; lazily reads the database for first-time senders. */
export class FilterEvaluator {
  readonly #db: Executor;
  readonly #facts: MessageFacts;
  readonly #context: EvaluationContext;
  #firstTime: Promise<boolean> | undefined;

  constructor(db: Executor, facts: MessageFacts, context: EvaluationContext = {}) {
    this.#db = db;
    this.#facts = facts;
    this.#context = context;
  }

  async matches(condition: MessageCondition): Promise<Truth> {
    const result = await this.#holds(condition);
    if (result === 'unknown') return result;
    return condition.negated ? !result : result;
  }

  async matchesAll(conditions: readonly MessageCondition[]): Promise<Truth> {
    if (conditions.length === 0) return false;
    const bodyLast = [...conditions].sort(
      (a, b) => Number(a.kind === 'bodyContains') - Number(b.kind === 'bodyContains'),
    );
    let all: Truth = true;
    for (const condition of bodyLast) {
      const result = await this.matches(condition);
      if (result === false) return false;
      if (result === 'unknown') all = 'unknown';
    }
    return all;
  }

  async #bodyContains(value: string): Promise<Truth> {
    const facts = this.#facts;
    const wanted = lower(value);
    if (!facts.body) {
      if (lower(facts.row.snippet).includes(wanted)) return true;
      facts.body = (await this.#context.bodies?.(facts)) ?? null;
      if (!facts.body) return 'unknown';
    }
    return lower(knownBodyText(facts)).includes(wanted);
  }

  async #holds(condition: MessageCondition): Promise<Truth> {
    const facts = this.#facts;
    const { row } = facts;
    switch (condition.kind) {
      case 'label':
        if (facts.labels.some((label) => label.labelId === condition.labelId)) return true;
        return this.#context.heldLabels?.has(condition.labelId) ? 'unknown' : false;
      case 'from':
        return addressMatches(row.addresses.from?.email ?? '', condition.match);
      case 'to':
        return recipients(facts).some((address) => addressMatches(address, condition.match));
      case 'toMe':
        return recipients(facts).some((address) => facts.ownAddresses.has(address));
      case 'listMail':
        return row.listId !== null || row.unsubscribe !== null;
      case 'firstTimeSender':
        this.#firstTime ??= hasEarlierFromSender(this.#db, facts).then((earlier) => !earlier);
        return this.#firstTime;
      case 'authenticated':
        return row.fromAuthenticated === true;
      case 'hasAttachment':
        return row.hasAttachments;
      case 'hasInvite':
        return row.calendarMethod !== null;
      case 'header': {
        const value = headerValue(facts, condition.name);
        return value !== null && lower(value).includes(lower(condition.contains));
      }
      case 'subjectContains':
        return lower(row.subject).includes(lower(condition.value));
      case 'bodyContains':
        return this.#bodyContains(condition.value);
      case 'providerCategory': {
        const value = lower(condition.value);
        return facts.labels.some(
          (label) =>
            label.source === 'provider' &&
            ((label.systemId?.startsWith('category_') &&
              (label.systemId === value || label.systemId === `category_${value}`)) ||
              lower(label.name) === value),
        );
      }
    }
  }
}

export interface FilterLabelMatch {
  /** Every condition holds. */
  matched: DefinedLabel[];
  /** The answer depends on a body that could not be read: neither applied nor ruled out. */
  held: DefinedLabel[];
}

/** Sorts the filter labels by whether their conditions hold for the message. */
export async function matchingFilterLabels(
  db: Executor,
  facts: MessageFacts,
  labels: readonly DefinedLabel[],
  bodies?: BodyLoader,
): Promise<FilterLabelMatch> {
  const heldLabels = new Set<Id<'lbl'>>();
  const evaluator = new FilterEvaluator(db, facts, { bodies, heldLabels });
  // Again until no new label is held: a filter may read another filter's label.
  for (;;) {
    const before = heldLabels.size;
    const matched: DefinedLabel[] = [];
    const held: DefinedLabel[] = [];
    for (const label of labels) {
      if (label.definition.kind !== 'filter') continue;
      const result = await evaluator.matchesAll(label.definition.match);
      if (result === true) matched.push(label);
      if (result === 'unknown') {
        held.push(label);
        heldLabels.add(label.id);
      }
    }
    if (heldLabels.size === before) return { matched, held };
  }
}
