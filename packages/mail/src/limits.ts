// SPDX-License-Identifier: AGPL-3.0-only

// Workspace limits at mail's edges (`WorkspaceLimitSource` from @cophrase/server): linking a
// mailbox past the per-member count is refused, a new mailbox is indexed back as far as the
// window allows, and when a member has more mailboxes than the count allows (the host lowered it)
// the newest extra mailboxes stop syncing; the oldest-linked ones keep going. Data is never removed here.
import {
  organizationScope,
  type Executor,
  type Transaction,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  NO_WORKSPACE_LIMITS,
  LIMIT_REACHED_REASON,
  ServerError,
  assertPolicyAllows,
  type WorkspaceLimits,
  type WorkspaceLimitSource,
  type WorkspacePolicy,
} from '@cophrase/server';
import { asc, eq, ne, sql } from 'drizzle-orm';
import { mailboxes } from './schema.ts';

const DAY_MS = 86_400_000;

/** The start of "full history": a window with no limit lists everything the provider holds. */
export const FULL_HISTORY_SINCE = new Date(Date.UTC(1970, 0, 1));

/**
 * Refuses a new mailbox the host's workspace policy doesn't allow (`capability_unavailable`, the
 * policy's reason). Without a policy every link is allowed.
 */
export async function assertMayLinkMailbox(
  policy: Pick<WorkspacePolicy, 'canLinkMailbox'> | undefined,
  db: Executor,
  organizationId: Id<'org'>,
): Promise<void> {
  if (!policy) return;
  assertPolicyAllows(
    await policy.canLinkMailbox(db, organizationId),
    'This workspace can’t link another mailbox now',
  );
}

/** The limits for `organizationId`, or none without a source. */
export async function limitsOf(
  source: WorkspaceLimitSource | undefined,
  db: Executor,
  organizationId: ScopeOrganizationId,
): Promise<WorkspaceLimits> {
  return source ? source.limits(db, organizationId) : NO_WORKSPACE_LIMITS;
}

/** The member's linked mailboxes (not being removed), oldest-linked first. */
export async function ownMailboxesInOrder(
  db: Executor,
  scope: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<Id<'mbx'>[]> {
  const rows = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(
      organizationScope(scope.organizationId).where(
        mailboxes,
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, scope.userId),
        ne(mailboxes.status, 'removing'),
      ),
    )
    .orderBy(asc(mailboxes.createdAt), asc(mailboxes.id));
  return rows.map((row) => row.id);
}

/**
 * Serializes a member's new links for the rest of the transaction, so the count and the insert
 * of two links at once can't both pass the limit. Two-key form: its own lock space, apart
 * from the change log's per-organization lock (taken later in the same transaction).
 */
export async function lockMemberLinks(
  tx: Transaction,
  scope: { organizationId: Id<'org'>; userId: Id<'usr'> },
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext('mail.link'), hashtext(${`${scope.organizationId}:${scope.userId}`}))`,
  );
}

/** The refusal of a link past the workspace's mailbox count. */
export function mailboxLimitError(max: number): ServerError {
  return new ServerError(
    'capability_unavailable',
    `This workspace allows ${max} linked ${max === 1 ? 'mailbox' : 'mailboxes'} per person`,
    { reason: LIMIT_REACHED_REASON, limit: 'mailboxes', max },
  );
}

/**
 * Whether the member may link one more mailbox: null when they may, else the workspace's count. In
 * the linking transaction, take `lockMemberLinks` first; elsewhere it is only an early answer.
 */
export async function mailboxLimitReached(
  source: WorkspaceLimitSource | undefined,
  db: Executor,
  scope: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<number | null> {
  if (!source) return null;
  const { mailboxesPerUser } = await source.limits(db, scope.organizationId);
  if (mailboxesPerUser === null) return null;
  const linked = await ownMailboxesInOrder(db, scope);
  return linked.length >= mailboxesPerUser ? mailboxesPerUser : null;
}

/** Where a new mailbox's indexing starts: the workspace's window back from now, or full history. */
export async function syncTargetFor(
  source: WorkspaceLimitSource | undefined,
  db: Executor,
  organizationId: ScopeOrganizationId,
  now: number,
): Promise<Date | undefined> {
  // Without a source the mailbox keeps the table's default (a year back).
  if (!source) return undefined;
  const { searchWindowDays } = await source.limits(db, organizationId);
  return searchWindowDays === null ? FULL_HISTORY_SINCE : new Date(now - searchWindowDays * DAY_MS);
}

/**
 * Whether the limits pause this mailbox's sync: its owner has more linked mailboxes than the
 * workspace allows, and it is not among the oldest-linked ones the count covers.
 */
export async function pausedByLimit(
  source: WorkspaceLimitSource | undefined,
  db: Executor,
  mailbox: {
    id: Id<'mbx'>;
    organizationId: ScopeOrganizationId;
    ownerType: string;
    ownerUserId: Id<'usr'> | null;
  },
): Promise<boolean> {
  if (!source || mailbox.ownerType !== 'user' || !mailbox.ownerUserId) return false;
  const { mailboxesPerUser } = await source.limits(db, mailbox.organizationId);
  if (mailboxesPerUser === null) return false;
  const linked = await ownMailboxesInOrder(db, {
    organizationId: mailbox.organizationId,
    userId: mailbox.ownerUserId,
  });
  const position = linked.indexOf(mailbox.id);
  return position >= mailboxesPerUser;
}
