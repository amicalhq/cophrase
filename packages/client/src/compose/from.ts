// SPDX-License-Identifier: AGPL-3.0-only

// From across accounts, client side: the addresses a composer offers (every linked mailbox's
// send-as identities, grouped by account) and the default From of new mail (the address the
// user last picked on this device, else the server's default mailbox). Replies and forwards get
// their default on the server (`replyFromIdentity` in the contracts), from the parent message.
import type { SendAsAlias } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

/** What a composer needs of a mailbox to offer its addresses. */
export interface FromMailbox {
  id: Id<'mbx'>;
  address: string;
  displayName: string | null;
  /** A mailbox being removed offers nothing. */
  status?: string;
}

export interface FromGroup {
  mailbox: FromMailbox;
  /** The mailbox's identities: the primary address first, then the rest by address. */
  aliases: SendAsAlias[];
}

/** The addresses to send from, one group per mailbox in the mailboxes' order. */
export function fromGroups(
  mailboxes: readonly FromMailbox[],
  aliases: readonly SendAsAlias[],
): FromGroup[] {
  return mailboxes
    .filter((mailbox) => mailbox.status !== 'removing')
    .map((mailbox) => ({
      mailbox,
      aliases: aliases
        .filter((alias) => alias.mailboxId === mailbox.id)
        .sort(
          (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.address.localeCompare(b.address),
        ),
    }))
    .filter((group) => group.aliases.length > 0);
}

/** The From the user last picked (kept per device). */
export interface LastFrom {
  mailboxId: Id<'mbx'>;
  aliasId: Id<'sas'>;
}

/** Reads a stored `LastFrom` leniently (anything malformed is no choice). */
export function parseLastFrom(value: string | null | undefined): LastFrom | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const { mailboxId, aliasId } = parsed;
    if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) return null;
    if (typeof aliasId !== 'string' || !aliasId.startsWith('sas_')) return null;
    return { mailboxId: mailboxId as Id<'mbx'>, aliasId: aliasId as Id<'sas'> };
  } catch {
    return null;
  }
}

/**
 * The From of new mail: the last pick when that identity still exists in a linked mailbox,
 * else null (the server then uses the user's default mailbox and its default identity).
 */
export function newMailFrom(
  last: LastFrom | null,
  mailboxes: readonly FromMailbox[],
  aliases: readonly SendAsAlias[],
): LastFrom | null {
  if (!last) return null;
  const linked = fromGroups(mailboxes, aliases).find(
    (group) => group.mailbox.id === last.mailboxId,
  );
  return linked?.aliases.some((alias) => alias.id === last.aliasId) ? last : null;
}
