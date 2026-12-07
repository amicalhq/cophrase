// SPDX-License-Identifier: AGPL-3.0-only

// Link rules for one account (one link per account):
//   - a person links an account once across all their workspaces;
//   - a workspace holds an account once across its members.
// Different people in different workspaces may each link the same account: those rows are never
// read here, so a refusal can't tell anyone who else uses an address.
//
// An account is matched by its provider account id where both sides know it, and by its
// lower-cased address either way (a row without the id has only the address).
import { type Executor, organizations } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError } from '@cophrase/server';
import { and, eq, ne, or, sql, type SQL } from 'drizzle-orm';
import { mailboxes } from '../schema.ts';

/** `details.reason` of a refused link. */
export type LinkUniquenessRefusal = 'mailbox_linked_elsewhere' | 'mailbox_linked_by_member';

export interface LinkUniquenessError extends ServerError {
  readonly details: {
    reason: LinkUniquenessRefusal;
    address: string;
    /** `mailbox_linked_elsewhere` only: the caller's other workspace that holds it. */
    organizationId?: Id<'org'>;
    workspaceName?: string;
  };
}

export interface LinkCandidate {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  provider: (typeof mailboxes.$inferSelect)['provider'];
  address: string;
  providerAccountId?: string | null | undefined;
}

function sameAccount(candidate: LinkCandidate): SQL {
  const byAddress = sql`lower(${mailboxes.address}) = lower(${candidate.address})`;
  return candidate.providerAccountId
    ? or(eq(mailboxes.providerAccountId, candidate.providerAccountId), byAddress)!
    : byAddress;
}

/**
 * Throws when linking `candidate` would break a link rule. The caller's own row for the account
 * in this workspace is a re-link, never a refusal (the caller handles it first).
 */
export async function assertAccountLinkable(db: Executor, candidate: LinkCandidate): Promise<void> {
  const account = and(
    eq(mailboxes.provider, candidate.provider),
    ne(mailboxes.status, 'removing'),
    sameAccount(candidate),
  );
  // The caller's own links in their other workspaces. Their own rows only: other people's
  // links elsewhere are never looked at.
  const [elsewhere] = await db
    .select({ organizationId: mailboxes.organizationId, name: organizations.name })
    .from(mailboxes)
    .leftJoin(organizations, eq(organizations.id, mailboxes.organizationId))
    .where(
      and(
        account,
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, candidate.userId),
        ne(mailboxes.organizationId, candidate.organizationId),
      ),
    )
    .orderBy(mailboxes.createdAt)
    .limit(1);
  if (elsewhere) {
    const workspaceName = elsewhere.name ?? 'another workspace';
    throw new ServerError(
      'conflict',
      `This account is already connected in ${workspaceName}; unlink it there first`,
      {
        reason: 'mailbox_linked_elsewhere',
        address: candidate.address,
        organizationId: elsewhere.organizationId,
        workspaceName,
      },
    );
  }
  // Anyone's link in this workspace (another member's, or a workspace-owned mailbox).
  const [member] = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(
      and(
        account,
        eq(mailboxes.organizationId, candidate.organizationId),
        or(ne(mailboxes.ownerType, 'user'), ne(mailboxes.ownerUserId, candidate.userId)),
      ),
    )
    .limit(1);
  if (member) {
    throw new ServerError('conflict', 'This account is already connected in this workspace', {
      reason: 'mailbox_linked_by_member',
      address: candidate.address,
    });
  }
}

/** Whether `error` is a link-rule refusal. */
export function isLinkUniquenessError(error: unknown): error is LinkUniquenessError {
  if (!(error instanceof ServerError)) return false;
  const reason = error.details?.reason;
  return reason === 'mailbox_linked_elsewhere' || reason === 'mailbox_linked_by_member';
}
