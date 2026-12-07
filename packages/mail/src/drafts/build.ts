// SPDX-License-Identifier: AGPL-3.0-only

// Server-built replies and forwards (`mail.draft.create`): recipients, subject, From, threading
// headers and the quote reference, from the parent message as stored. One implementation for
// every caller.
//
// - Reply: Reply-To, else From; replying to own sent mail goes to its To. Reply all adds the
//   parent's To and Cc (as Cc). Every own address (the mailbox and its aliases) is removed,
//   except when that leaves a reply to own mail with nobody (a note to self).
// - Subject: `Re:` or `Fwd:` added unless the subject already starts with one (no stacking).
// - From: the payload's alias; for replies and forwards the user's address the parent was
//   addressed to, in any of the user's mailboxes (`replyFromIdentity`, `sendableIdentities`;
//   another account's address creates the draft in that mailbox); else the user's default for
//   the mailbox, the provider's default identity, then the primary address (alias null).
// - In-Reply-To: the parent's Message-ID as stored. References: the parent's References plus
//   its Message-ID, the first and the last 20 kept when longer.
import { organizationScope } from '@cophrase/db';
import type { Address } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createMessageId } from '@cophrase/mail-providers';
import { and, eq, inArray } from 'drizzle-orm';
import type { MailboxRow } from '../mappers.ts';
import { mailboxPreferences, mailboxes, sendAsAliases, type DraftAddresses } from '../schema.ts';
import type { MessageRow } from '../quote/load.ts';

/** Message-IDs kept at each end of References. */
export const REFERENCES_KEEP = 20;
const MAX_RECIPIENTS = 500;

export type AliasRow = typeof sendAsAliases.$inferSelect;

const REPLY_PREFIX = /^\s*(re|aw|sv|antw)\s*(\[\d+\])?\s*:/i;
const FORWARD_PREFIX = /^\s*(fwd?|fw)\s*(\[\d+\])?\s*:/i;

/** `Re: <subject>` / `Fwd: <subject>`, without stacking a second prefix. */
export function prefixedSubject(kind: 'reply' | 'forward', subject: string): string {
  const pattern = kind === 'reply' ? REPLY_PREFIX : FORWARD_PREFIX;
  const trimmed = subject.trim();
  if (pattern.test(trimmed)) return trimmed;
  return trimmed === ''
    ? kind === 'reply'
      ? 'Re:'
      : 'Fwd:'
    : `${kind === 'reply' ? 'Re:' : 'Fwd:'} ${trimmed}`;
}

/** The parent's References plus its Message-ID; longer lists keep the first and last 20. */
export function replyReferences(parent: Pick<MessageRow, 'references' | 'rfcMessageId'>): string[] {
  const all = [...parent.references];
  if (parent.rfcMessageId && !all.includes(parent.rfcMessageId)) all.push(parent.rfcMessageId);
  const ids = all.filter((id) => id.trim() !== '');
  if (ids.length <= REFERENCES_KEEP * 2) return ids;
  return [...ids.slice(0, REFERENCES_KEEP), ...ids.slice(-REFERENCES_KEEP)];
}

function clean(address: Address): { name?: string; email: string } {
  const name = address.name?.trim();
  return { email: address.email.trim(), ...(name ? { name } : {}) };
}

function dedupe(list: readonly Address[], exclude: ReadonlySet<string> = new Set()) {
  const seen = new Set(exclude);
  const out: { name?: string; email: string }[] = [];
  for (const address of list) {
    const key = address.email.trim().toLowerCase();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(clean(address));
  }
  return out;
}

/** Reply recipients for `kind` from the parent's addresses; `own` holds lowercased addresses. */
export function replyRecipients(
  kind: 'reply' | 'reply_all',
  parent: Pick<MessageRow, 'addresses'>,
  own: ReadonlySet<string>,
): DraftAddresses {
  const a = parent.addresses;
  const from = a.from;
  const fromSelf = from ? own.has(from.email.trim().toLowerCase()) : false;
  const notOwn = (list: readonly Address[]) =>
    list.filter((address) => !own.has(address.email.trim().toLowerCase()));
  let to: { name?: string; email: string }[];
  let cc: { name?: string; email: string }[] = [];
  if (fromSelf) {
    // Replying to own sent mail goes to its To (a note to self keeps its own address).
    to = dedupe(notOwn(a.to).length > 0 ? notOwn(a.to) : a.to);
    if (kind === 'reply_all') {
      cc = dedupe(notOwn(a.cc), new Set(to.map((address) => address.email.toLowerCase())));
    }
  } else {
    const target = a.replyTo.length > 0 ? a.replyTo : from ? [from] : [];
    to = dedupe(notOwn(target));
    if (kind === 'reply_all') {
      cc = dedupe(
        notOwn([...a.to, ...a.cc]),
        new Set(to.map((address) => address.email.toLowerCase())),
      );
    }
  }
  to = to.slice(0, MAX_RECIPIENTS);
  cc = cc.slice(0, Math.max(0, MAX_RECIPIENTS - to.length));
  return { to, cc, bcc: [] };
}

/** The mailbox's send-as identities, verified or not (scoped by organization). */
export async function mailboxAliases(
  db: Executor,
  mailbox: Pick<MailboxRow, 'id' | 'organizationId'>,
): Promise<AliasRow[]> {
  return db
    .select()
    .from(sendAsAliases)
    .where(
      organizationScope(mailbox.organizationId).where(
        sendAsAliases,
        eq(sendAsAliases.mailboxId, mailbox.id),
      ),
    );
}

export interface SendableIdentity {
  mailboxId: Id<'mbx'>;
  aliasId: Id<'sas'> | null;
  address: string;
  isPrimary: boolean;
}

/**
 * Every address the user can send from across `mailboxes` (in their order): usable identities,
 * and a mailbox's primary address (`aliasId` null) when no identity row stands for it.
 */
export async function sendableIdentities(
  db: Executor,
  organizationId: Id<'org'>,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<SendableIdentity[]> {
  if (mailboxIds.length === 0) return [];
  const [boxes, aliases] = await Promise.all([
    db
      .select({ id: mailboxes.id, address: mailboxes.address })
      .from(mailboxes)
      .where(
        organizationScope(organizationId).where(mailboxes, inArray(mailboxes.id, [...mailboxIds])),
      ),
    db
      .select()
      .from(sendAsAliases)
      .where(
        organizationScope(organizationId).where(
          sendAsAliases,
          inArray(sendAsAliases.mailboxId, [...mailboxIds]),
        ),
      ),
  ]);
  const out: SendableIdentity[] = [];
  for (const id of mailboxIds) {
    const box = boxes.find((entry) => entry.id === id);
    if (!box) continue;
    const own = aliases.filter((alias) => alias.mailboxId === id && usableAlias(alias));
    for (const alias of own) {
      out.push({
        mailboxId: id,
        aliasId: alias.id,
        address: alias.address,
        isPrimary: alias.isPrimary,
      });
    }
    const primary = box.address.trim().toLowerCase();
    if (!own.some((alias) => alias.address.trim().toLowerCase() === primary)) {
      out.push({ mailboxId: id, aliasId: null, address: box.address, isPrimary: true });
    }
  }
  return out;
}

/**
 * Every address that is the user's own across `mailboxIds`, lowercased: primary addresses and
 * every identity, verified or not (unlike `sendableIdentities`, which lists what can send).
 */
export async function allOwnAddresses(
  db: Executor,
  organizationId: Id<'org'>,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<Set<string>> {
  if (mailboxIds.length === 0) return new Set();
  const [boxes, aliases] = await Promise.all([
    db
      .select({ address: mailboxes.address })
      .from(mailboxes)
      .where(
        organizationScope(organizationId).where(mailboxes, inArray(mailboxes.id, [...mailboxIds])),
      ),
    db
      .select({ address: sendAsAliases.address })
      .from(sendAsAliases)
      .where(
        organizationScope(organizationId).where(
          sendAsAliases,
          inArray(sendAsAliases.mailboxId, [...mailboxIds]),
        ),
      ),
  ]);
  return new Set([...boxes, ...aliases].map((entry) => entry.address.trim().toLowerCase()));
}

/** Every address that is the user's own in this mailbox, lowercased. */
export function ownAddresses(mailbox: Pick<MailboxRow, 'address'>, aliases: readonly AliasRow[]) {
  return new Set([
    mailbox.address.trim().toLowerCase(),
    ...aliases.map((alias) => alias.address.trim().toLowerCase()),
  ]);
}

export interface ResolvedFrom {
  alias: AliasRow | null;
  from: { name?: string; email: string };
}

/** The From of an alias, or of the mailbox's primary address when `alias` is null. */
export function fromOf(
  mailbox: Pick<MailboxRow, 'address' | 'displayName'>,
  alias: AliasRow | null,
) {
  const email = alias?.address ?? mailbox.address;
  const name = (alias ? (alias.displayName ?? mailbox.displayName) : mailbox.displayName)?.trim();
  return { email, ...(name ? { name } : {}) };
}

/**
 * Whether drafts may send as an alias: provider aliases once verified; user-defined (IMAP)
 * identities always (they stay unverified until the SMTP server accepts one).
 */
export function usableAlias(alias: Pick<AliasRow, 'verified' | 'source'>): boolean {
  return alias.verified || alias.source === 'user';
}

/** The From for a new draft (see the header comment for the order). */
export async function resolveFrom(
  db: Executor,
  input: {
    userId: Id<'usr'>;
    mailbox: Pick<MailboxRow, 'id' | 'organizationId' | 'address' | 'displayName'>;
    aliases: readonly AliasRow[];
    requested?: Id<'sas'>;
    parent?: Pick<MessageRow, 'addresses'> | null;
  },
): Promise<ResolvedFrom | null> {
  const usable = input.aliases.filter(usableAlias);
  const pick = (alias: AliasRow | null): ResolvedFrom => ({
    alias,
    from: fromOf(input.mailbox, alias),
  });
  if (input.requested) {
    const alias = usable.find((row) => row.id === input.requested);
    return alias ? pick(alias) : null;
  }
  if (input.parent) {
    const a = input.parent.addresses;
    const addressed = new Set(
      [...a.to, ...a.cc, ...a.bcc].map((address) => address.email.trim().toLowerCase()),
    );
    // A non-primary alias the parent was sent to wins; the primary address is the fallback.
    const match =
      usable.find((alias) => !alias.isPrimary && addressed.has(alias.address.toLowerCase())) ??
      usable.find((alias) => addressed.has(alias.address.toLowerCase()));
    if (match) return pick(match);
  }
  const [preference] = await db
    .select({ aliasId: mailboxPreferences.defaultSendAsAliasId })
    .from(mailboxPreferences)
    .where(
      and(
        eq(mailboxPreferences.userId, input.userId),
        eq(mailboxPreferences.mailboxId, input.mailbox.id),
      ),
    );
  const preferred = preference?.aliasId
    ? usable.find((alias) => alias.id === preference.aliasId)
    : undefined;
  if (preferred) return pick(preferred);
  const providerDefault = usable.find((alias) => alias.isDefault);
  if (providerDefault) return pick(providerDefault);
  return pick(null);
}

/**
 * A new Message-ID on the From address's domain (falling back to the mailbox address when the
 * From cannot carry one).
 */
export function newRfcMessageId(fromEmail: string, mailboxAddress: string, now: number): string {
  try {
    return createMessageId(fromEmail, now);
  } catch {
    return createMessageId(mailboxAddress, now);
  }
}
