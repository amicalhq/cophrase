// SPDX-License-Identifier: AGPL-3.0-only

// The same account reachable through more than one mailbox: your link in one workspace and your
// link in another (made before links were limited to one per person), or your link and another
// member's mailbox delegated to you. Merged views (All inboxes, the built-in views, search, unread
// sums) show one copy per account, the winner; the others stay reachable from their own sidebar
// row. The order is total, so app-only actions always land on the same copy.
import type { Mailbox } from '@cophrase/contracts';

/** What the rule reads of a mailbox. */
export type DuplicateCandidate = Pick<
  Mailbox,
  'id' | 'organizationId' | 'provider' | 'address' | 'status' | 'createdAt' | 'accountKey'
> &
  Partial<Pick<Mailbox, 'ownerUserId'>>;

export interface DuplicateContext {
  /** The viewer: a mailbox they own beats one delegated to them. Unknown: nobody owns any. */
  userId?: string | null | undefined;
  /**
   * Delegated mailboxes: ones whose owner granted other members rights on them, so their state
   * is what those members see. Preferred after the viewer's own.
   */
  delegated?: ReadonlySet<string> | undefined;
}

/** One account with more than one mailbox. */
export interface DuplicateGroup<T extends DuplicateCandidate = DuplicateCandidate> {
  key: string;
  winner: T;
  /** The other copies, in the rule's order. */
  losers: T[];
}

export interface MailboxDuplicates<T extends DuplicateCandidate = DuplicateCandidate> {
  /** Every mailbox's winner (itself when it is the only copy or the winner). */
  winnerOf: ReadonlyMap<string, T>;
  /** Mailboxes that lose to another copy of the same account. */
  losers: ReadonlySet<string>;
  /** Accounts with more than one copy. */
  groups: DuplicateGroup<T>[];
}

/** Which account a mailbox is: `(provider, account key)`. */
export function mailboxAccountKey(mailbox: DuplicateCandidate): string {
  return `${mailbox.provider}:${mailbox.accountKey}`;
}

const ACTIVE = new Set<Mailbox['status']>(['connecting', 'syncing', 'ready']);

/**
 * Orders two copies of one account, winner first: your own over one delegated to you; then a
 * delegated one; then an active one over one needing attention; then the oldest; then
 * the id, so the order never ties.
 */
export function compareDuplicates(
  a: DuplicateCandidate,
  b: DuplicateCandidate,
  context: DuplicateContext = {},
): number {
  const own = (m: DuplicateCandidate) =>
    context.userId != null && m.ownerUserId === context.userId ? 0 : 1;
  const delegated = (m: DuplicateCandidate) => (context.delegated?.has(m.id) ? 0 : 1);
  const active = (m: DuplicateCandidate) => (ACTIVE.has(m.status) ? 0 : 1);
  return (
    own(a) - own(b) ||
    delegated(a) - delegated(b) ||
    active(a) - active(b) ||
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** The winner per account among `mailboxes` (rows being removed take no part). */
export function findDuplicates<T extends DuplicateCandidate>(
  mailboxes: Iterable<T>,
  context: DuplicateContext = {},
): MailboxDuplicates<T> {
  const byKey = new Map<string, T[]>();
  for (const mailbox of mailboxes) {
    if (mailbox.status === 'removing') continue;
    const key = mailboxAccountKey(mailbox);
    const copies = byKey.get(key);
    if (copies) copies.push(mailbox);
    else byKey.set(key, [mailbox]);
  }
  const winnerOf = new Map<string, T>();
  const losers = new Set<string>();
  const groups: DuplicateGroup<T>[] = [];
  for (const [key, copies] of byKey) {
    copies.sort((a, b) => compareDuplicates(a, b, context));
    const [winner, ...rest] = copies as [T, ...T[]];
    for (const copy of copies) winnerOf.set(copy.id, winner);
    if (rest.length === 0) continue;
    for (const loser of rest) losers.add(loser.id);
    groups.push({ key, winner, losers: rest });
  }
  return { winnerOf, losers, groups };
}

/**
 * Accounts you linked yourself in more than one workspace: the ones to resolve by keeping one
 * copy. Another member's copy delegated to you is not one (delegation is how a second person
 * reaches an account).
 */
export function ownDuplicateGroups<T extends DuplicateCandidate>(
  duplicates: MailboxDuplicates<T>,
  userId: string | null | undefined,
): DuplicateGroup<T>[] {
  if (userId == null) return [];
  return duplicates.groups.flatMap((group) => {
    const own = [group.winner, ...group.losers].filter((m) => m.ownerUserId === userId);
    if (new Set(own.map((m) => m.organizationId)).size < 2) return [];
    const [winner, ...losers] = own as [T, ...T[]];
    return [{ key: group.key, winner, losers }];
  });
}
