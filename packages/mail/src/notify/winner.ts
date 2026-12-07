// SPDX-License-Identifier: AGPL-3.0-only

// New-mail notifications come from one copy of an account per person. A person who linked the
// same account in two workspaces (before links were limited to one per person) would otherwise
// be told twice about every message, once per copy, on every device. The copy that notifies is
// the merged views' winner (the client's `compareDuplicates`): among the person's own copies,
// a delegated one, then an active one, then the oldest, then the lowest id.
//
// Only the owner's own rows are read, in every workspace they linked the account in.
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, ne, or, sql } from 'drizzle-orm';
import { mailboxes } from '../schema.ts';
import { delegatedMailboxIds } from '../access-hooks.ts';

const ACTIVE = new Set(['connecting', 'syncing', 'ready']);

/** Whether `mailbox` is the copy of its account that notifies its owner. */
export async function notifiesForAccount(
  db: Executor,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  ownerUserId: Id<'usr'>,
): Promise<boolean> {
  const [self] = await db
    .select({
      provider: mailboxes.provider,
      address: mailboxes.address,
      accountKey: mailboxes.accountKey,
    })
    .from(mailboxes)
    .where(and(eq(mailboxes.id, mailbox.id), eq(mailboxes.organizationId, mailbox.organizationId)));
  if (!self) return true;
  const copies = await db
    .select({
      id: mailboxes.id,
      organizationId: mailboxes.organizationId,
      status: mailboxes.status,
      createdAt: mailboxes.createdAt,
    })
    .from(mailboxes)
    .where(
      and(
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, ownerUserId),
        eq(mailboxes.provider, self.provider),
        ne(mailboxes.status, 'removing'),
        or(
          eq(mailboxes.accountKey, self.accountKey),
          sql`lower(${mailboxes.address}) = lower(${self.address})`,
        ),
      ),
    );
  if (copies.length <= 1) return true;
  const delegated = new Set<Id<'mbx'>>();
  const byWorkspace = Map.groupBy(copies, (copy) => copy.organizationId);
  for (const [organizationId, rows] of byWorkspace) {
    const ids = await delegatedMailboxIds(
      db,
      organizationId,
      rows.map((row) => row.id),
    );
    for (const id of ids) delegated.add(id);
  }
  copies.sort(
    (a, b) =>
      Number(!delegated.has(a.id)) - Number(!delegated.has(b.id)) ||
      Number(!ACTIVE.has(a.status)) - Number(!ACTIVE.has(b.status)) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return copies[0]!.id === mailbox.id;
}
