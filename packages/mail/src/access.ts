// SPDX-License-Identifier: AGPL-3.0-only

// Who may do what with which mailbox: mail's one access rule. A mailbox's owner holds every right
// on it; a loaded module may grant other members rights on a whole mailbox
// (`ServerModule.mailboxAccess`, a delegated mailbox) or on one thread (`threadAccess`). Without
// such a module nobody reaches anyone else's mail, so core needs no branch of its own for it.
//
// Callers say what they need. Without `right` only the caller's own mailboxes come back: a
// person's own features (calendar, AI labels, memories, mirrors) stay theirs on a mailbox they
// delegate. A path other members may use asks for the right it needs (`read`, `draft`, `send`,
// `administer`) and gets every mailbox granting it.
import { organizationScope } from '@cophrase/db';
import { MAILBOX_RIGHTS, type MailboxRight } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  moduleMailboxGrants,
  moduleThreadGrants,
  type AccessContext,
  type RequestContext,
  type ScopeGrant,
} from '@cophrase/server';
import { and, eq, inArray, ne, or, type SQL } from 'drizzle-orm';
import { ENTITY } from './mappers.ts';
import { mailboxes, mailboxPreferences, threads } from './schema.ts';

export interface AccessibleMailbox {
  id: Id<'mbx'>;
  status: (typeof mailboxes.$inferSelect)['status'];
  /** In the caller's unified inbox: their preference, else true for their own, false otherwise. */
  includeInUnified: boolean;
  /** The caller owns it (and so holds every right). */
  owned: boolean;
  rights: ReadonlySet<MailboxRight>;
}

export interface AccessOptions {
  /** Also mailboxes being removed (feed scopes, preferences). */
  includeRemoving?: boolean;
  /**
   * The right the caller needs. Omitted: only the caller's own mailboxes (owner-only features).
   */
  right?: MailboxRight;
}

type Ctx = Pick<RequestContext, 'userId' | 'organizationId'> & Partial<Pick<AccessContext, 'role'>>;

const ALL_RIGHTS: ReadonlySet<MailboxRight> = new Set(MAILBOX_RIGHTS);

/** Mailboxes the caller may use as `options.right` says, with their unified-inbox preference. */
export async function accessibleMailboxes(
  ctx: Ctx,
  db: Executor,
  options: AccessOptions = {},
): Promise<AccessibleMailbox[]> {
  const granted = new Map<Id<'mbx'>, Set<MailboxRight>>();
  if (options.right) {
    for (const grant of await moduleMailboxGrants(accessContext(ctx), db)) {
      if (grant.rights.length === 0) continue;
      const set = granted.get(grant.mailboxId) ?? new Set<MailboxRight>();
      for (const right of grant.rights) set.add(right);
      granted.set(grant.mailboxId, set);
    }
    for (const [id, rights] of granted) if (!rights.has(options.right)) granted.delete(id);
  }
  const own: SQL = and(eq(mailboxes.ownerType, 'user'), eq(mailboxes.ownerUserId, ctx.userId))!;
  const reach = granted.size > 0 ? or(own, inArray(mailboxes.id, [...granted.keys()])) : own;
  const rows = await db
    .select({
      id: mailboxes.id,
      status: mailboxes.status,
      ownerType: mailboxes.ownerType,
      ownerUserId: mailboxes.ownerUserId,
      includeInUnified: mailboxPreferences.includeInUnified,
    })
    .from(mailboxes)
    .leftJoin(
      mailboxPreferences,
      organizationScope(ctx.organizationId).where(
        mailboxPreferences,
        eq(mailboxPreferences.mailboxId, mailboxes.id),
        eq(mailboxPreferences.userId, ctx.userId),
      ),
    )
    .where(
      organizationScope(ctx.organizationId).where(
        mailboxes,
        reach,
        options.includeRemoving ? undefined : ne(mailboxes.status, 'removing'),
      ),
    )
    .orderBy(mailboxes.id);
  return rows.map((row) => {
    const owned = row.ownerType === 'user' && row.ownerUserId === ctx.userId;
    return {
      id: row.id,
      status: row.status,
      owned,
      rights: owned ? ALL_RIGHTS : (granted.get(row.id) ?? new Set()),
      includeInUnified: row.includeInUnified ?? owned,
    };
  });
}

/** Whether the caller holds `right` on `mailboxId` (owner or granted). */
export async function hasMailboxRight(
  ctx: Ctx,
  db: Executor,
  mailboxId: Id<'mbx'>,
  right: MailboxRight,
  options: Pick<AccessOptions, 'includeRemoving'> = {},
): Promise<boolean> {
  const rows = await accessibleMailboxes(ctx, db, { ...options, right });
  return rows.some((row) => row.id === mailboxId);
}

/**
 * Threads granted one by one (`threadAccess`) with `right`. A grant counts only when the
 * thread is in the named mailbox of the caller's workspace.
 */
export async function accessibleThreads(
  ctx: Ctx,
  db: Executor,
  right: MailboxRight,
): Promise<{ mailboxId: Id<'mbx'>; threadId: Id<'thr'> }[]> {
  const grants = (await moduleThreadGrants(accessContext(ctx), db)).filter((grant) =>
    grant.rights.includes(right),
  );
  if (grants.length === 0) return [];
  const rows = await db
    .select({ id: threads.id, mailboxId: threads.mailboxId })
    .from(threads)
    .where(
      organizationScope(ctx.organizationId).where(
        threads,
        inArray(
          threads.id,
          grants.map((grant) => grant.threadId),
        ),
      ),
    );
  const mailboxOf = new Map(rows.map((row) => [row.id, row.mailboxId]));
  const seen = new Set<Id<'thr'>>();
  return grants
    .filter((grant) => mailboxOf.get(grant.threadId) === grant.mailboxId)
    .filter((grant) => !seen.has(grant.threadId) && seen.add(grant.threadId))
    .map(({ mailboxId, threadId }) => ({ mailboxId, threadId }));
}

/**
 * Entities a mailbox's scope serves to someone who reads it but doesn't own it: its mail. The
 * owner's own data written in the same scope (calendars, events, invites) never reaches them, nor
 * does any entity added later until it is listed here.
 */
export const DELEGATED_MAILBOX_ENTITIES: readonly string[] = [
  ENTITY.mailbox,
  ENTITY.label,
  ENTITY.thread,
  ENTITY.sendAsAlias,
  // Only a delegated mailbox's own drafts are written or served there (`draftMirrors`).
  ENTITY.draft,
];

/** What a `thread` scope (one thread granted to the caller) serves. */
export const THREAD_GRANT_ENTITIES: readonly string[] = [ENTITY.thread, ENTITY.draft];

/**
 * The module's scopeAccess: one `mailbox` scope per readable mailbox (removing ones too), every
 * entity for the owner and only its mail for others, and one `thread` scope per thread granted
 * to the caller.
 */
export async function mailboxScopes(ctx: RequestContext, db: Executor): Promise<ScopeGrant[]> {
  const rows = await accessibleMailboxes(ctx, db, { includeRemoving: true, right: 'read' });
  const granted = await accessibleThreads(ctx, db, 'read');
  return [
    ...rows.map((row): ScopeGrant =>
      row.owned
        ? { type: 'mailbox', id: row.id }
        : { type: 'mailbox', id: row.id, entities: DELEGATED_MAILBOX_ENTITIES },
    ),
    ...granted.map((grant): ScopeGrant => ({
      type: 'thread',
      id: grant.threadId,
      entities: THREAD_GRANT_ENTITIES,
    })),
  ];
}

function accessContext(ctx: Ctx): AccessContext {
  return { userId: ctx.userId, organizationId: ctx.organizationId, role: ctx.role ?? 'member' };
}
