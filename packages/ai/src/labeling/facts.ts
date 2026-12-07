// SPDX-License-Identifier: AGPL-3.0-only

// What the labeling pass knows about one message: its stored facts (addresses, list headers,
// authentication, attachments, invitation), its labels (provider labels are hints and filter
// facts), the mailbox's own addresses, the body text when cached, its direction, and the user who
// owns the mailbox. Read outside any transaction.
//
// Skipped: drafts, deleted messages, messages in spam or trash, and messages
// of mailboxes without an active owner (organization mailboxes, removed mailboxes, owners who
// left the organization).
import { organizationScope } from '@cophrase/db';
import type { LabelAppliesTo, LabelDefinition } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  labels,
  mailboxes,
  messageBodies,
  messageLabels,
  messages,
  sendAsAliases,
} from '@cophrase/mail/schema';
import { and, asc, eq, or, sql } from 'drizzle-orm';

export type MessageRow = typeof messages.$inferSelect;

export interface MessageLabelFact {
  labelId: Id<'lbl'>;
  source: 'provider' | 'app';
  systemId: string | null;
  name: string;
}

export interface MessageFacts {
  row: MessageRow;
  /** The mailbox owner, whose labels apply and in whose name commands run. */
  ownerUserId: Id<'usr'>;
  labels: MessageLabelFact[];
  /** The mailbox address and its send-as aliases, lowercased. */
  ownAddresses: ReadonlySet<string>;
  /**
   * The cached body, or null. Null means the content is incomplete: prompts use the snippet, and
   * conditions on the body are `unknown` (see filters.ts).
   */
  body: { text: string | null; html: string | null } | null;
  direction: 'received' | 'sent';
}

export type SkipReason = 'not_found' | 'draft' | 'spam_or_trash' | 'no_owner';

export type FactsResult = { ok: true; facts: MessageFacts } | { ok: false; reason: SkipReason };

/** Rows of a raw `execute` result on either driver. */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows?: T[] }).rows ?? [];
}

const lower = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();

export async function loadMessageFacts(
  db: Executor,
  organizationId: Id<'org'>,
  messageId: Id<'msg'>,
): Promise<FactsResult> {
  const [found] = await db
    .select({ message: messages, mailbox: mailboxes })
    .from(messages)
    .innerJoin(mailboxes, eq(mailboxes.id, messages.mailboxId))
    .where(organizationScope(organizationId).where(messages, eq(messages.id, messageId)));
  if (!found || found.message.deletedAt || !found.message.threadId) {
    return { ok: false, reason: 'not_found' };
  }
  const { message, mailbox } = found;
  if (message.draft) return { ok: false, reason: 'draft' };
  if (mailbox.status === 'removing' || mailbox.ownerType !== 'user' || !mailbox.ownerUserId) {
    return { ok: false, reason: 'no_owner' };
  }
  const member = await db.execute(
    sql`select 1 from public.members where organization_id = ${organizationId} and user_id = ${mailbox.ownerUserId}`,
  );
  if (rowsOf(member).length === 0) return { ok: false, reason: 'no_owner' };

  const labelRows = await db
    .select({
      labelId: labels.id,
      source: labels.source,
      systemId: labels.systemId,
      name: labels.name,
    })
    .from(messageLabels)
    .innerJoin(labels, eq(labels.id, messageLabels.labelId))
    .where(
      and(
        eq(messageLabels.messageId, message.id),
        sql`${messageLabels.providerState} <> 'pending_remove'`,
      ),
    );
  if (labelRows.some((label) => label.systemId === 'spam' || label.systemId === 'trash')) {
    return { ok: false, reason: 'spam_or_trash' };
  }
  const aliases = await db
    .select({ address: sendAsAliases.address })
    .from(sendAsAliases)
    .where(eq(sendAsAliases.mailboxId, mailbox.id));
  const ownAddresses = new Set(
    [mailbox.address, ...aliases.map((alias) => alias.address)].map(lower).filter(Boolean),
  );
  const [body] = await db
    .select({ text: messageBodies.text, html: messageBodies.html })
    .from(messageBodies)
    .where(eq(messageBodies.messageId, message.id));
  const from = lower(message.addresses.from?.email);
  const sent = labelRows.some((label) => label.systemId === 'sent') || ownAddresses.has(from);
  return {
    ok: true,
    facts: {
      row: message,
      ownerUserId: mailbox.ownerUserId,
      labels: labelRows,
      ownAddresses,
      body: body ?? null,
      direction: sent ? 'sent' : 'received',
    },
  };
}

/** A label that applies itself: a filter or an AI label. */
export interface DefinedLabel {
  id: Id<'lbl'>;
  name: string;
  definition: LabelDefinition;
}

export type AiLabel = DefinedLabel & { definition: Extract<LabelDefinition, { kind: 'ai' }> };

/**
 * The user's labels with a definition: their own and the organization's, oldest first (so the
 * first `MAX_AI_LABELS` are kept should more ever exist).
 */
export async function loadDefinedLabels(
  db: Executor,
  organizationId: Id<'org'>,
  userId: Id<'usr'>,
): Promise<DefinedLabel[]> {
  const rows = await db
    .select({ id: labels.id, name: labels.name, definition: labels.definition })
    .from(labels)
    .where(
      organizationScope(organizationId).where(
        labels,
        eq(labels.source, 'app'),
        sql`${labels.definition} is not null`,
        or(
          and(eq(labels.ownerType, 'user'), eq(labels.ownerId, userId)),
          and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, organizationId)),
        ),
      ),
    )
    .orderBy(asc(labels.createdAt), asc(labels.id));
  return rows.filter((row): row is DefinedLabel => row.definition !== null);
}

export function appliesTo(target: LabelAppliesTo, direction: 'received' | 'sent'): boolean {
  return target === 'both' || target === direction;
}
