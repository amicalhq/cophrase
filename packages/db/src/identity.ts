// SPDX-License-Identifier: AGPL-3.0-only

// People and workspaces in the identity tables: the local identity of embedded (direct) mode and
// the personal workspace every account owns on a server with several workspaces.
import { newId, type Id } from '@cophrase/ids';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { Database, Executor } from './database.ts';
import { organizationScope, trustedScope } from './scoped.ts';
import { members, organizations, users } from './schema/identity.ts';
import { accountRemovals, personalWorkspaces } from './schema/platform.ts';

// Embedded mode has no sign-in: one synthetic local user and organization own all data, so the
// schema is the same as on a server with several people.
export const LOCAL_USER_EMAIL = 'local-user@cophrase.invalid';
export const LOCAL_USER_NAME = 'Local user';
export const LOCAL_ORGANIZATION_SLUG = 'cophrase-local';
export const LOCAL_ORGANIZATION_NAME = 'Local workspace';

export interface LocalIdentity {
  userId: Id<'usr'>;
  organizationId: Id<'org'>;
}

/** Creates the local user, organization and owner membership once; returns their IDs. */
export async function ensureLocalIdentity(db: Database): Promise<LocalIdentity> {
  return db.transaction(async (tx) => {
    // Serializes concurrent callers, so the user, organization and membership are created once.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended('cophrase.local-identity', 0))`,
    );
    const now = new Date();
    await tx
      .insert(users)
      .values({
        id: newId('usr'),
        name: LOCAL_USER_NAME,
        email: LOCAL_USER_EMAIL,
        emailVerified: true,
      })
      .onConflictDoNothing({ target: users.email });
    await tx
      .insert(organizations)
      .values({
        id: newId('org'),
        name: LOCAL_ORGANIZATION_NAME,
        slug: LOCAL_ORGANIZATION_SLUG,
        createdAt: now,
      })
      .onConflictDoNothing({ target: organizations.slug });
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, LOCAL_USER_EMAIL));
    const [organization] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.slug, LOCAL_ORGANIZATION_SLUG));
    if (!user || !organization) throw new Error('Local identity could not be created');
    const userId = user.id as Id<'usr'>;
    // The local identity's one workspace.
    const organizationId = trustedScope(organization.id as Id<'org'>);
    const [membership] = await tx
      .select({ id: members.id })
      .from(members)
      .where(organizationScope(organizationId).where(members, eq(members.userId, userId)));
    if (!membership) {
      await tx.insert(members).values(
        organizationScope(organizationId).values({
          id: newId('mem'),
          userId,
          role: 'owner',
          createdAt: now,
        }),
      );
    }
    return { userId, organizationId };
  });
}

/** The name a personal workspace gets (people see "Personal" in the switcher). */
const PERSONAL_WORKSPACE_NAME = 'Personal';

/** A URL-safe slug from a name, made unique by the organization id's random tail. */
function workspaceSlug(name: string, organizationId: string): string {
  const base = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const tail = organizationId.slice(-10);
  return `${base || 'workspace'}-${tail}`;
}

export interface CreatedWorkspace {
  organizationId: Id<'org'>;
  name: string;
  slug: string;
}

/** A new workspace (an organization) with `userId` as its owner and only member. */
export async function createWorkspace(
  tx: Executor,
  input: { userId: string; name: string; now?: Date },
): Promise<CreatedWorkspace> {
  const now = input.now ?? new Date();
  const organizationId = newId('org');
  const slug = workspaceSlug(input.name, organizationId);
  await tx.insert(organizations).values({
    id: organizationId,
    name: input.name,
    slug,
    createdAt: now,
  });
  await tx.insert(members).values(
    organizationScope(organizationId).values({
      id: newId('mem'),
      userId: input.userId,
      role: 'owner',
      createdAt: now,
    }),
  );
  return { organizationId, name: input.name, slug };
}

/**
 * Serializes what changes an account's set of workspaces as a whole: deleting the account,
 * joining a workspace, making its personal workspace. Taken before any workspace lock.
 */
export async function lockAccount(tx: Executor, userId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`cophrase.account:${userId}`}, 0))`,
  );
}

/** Whether the account is being deleted (a removal of theirs that ends it is unfinished). */
export async function accountEnding(db: Executor, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ organizationId: accountRemovals.organizationId })
    .from(accountRemovals)
    .where(
      and(
        eq(accountRemovals.userId, userId as Id<'usr'>),
        eq(accountRemovals.endsAccount, true),
        ne(accountRemovals.status, 'done'),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The account's personal workspace, made once: run inside a transaction (the one that creates
 * the account or confirms its address, or its own). Idempotent: a second call, a retried
 * account step or two requests at once return the same one (serialized per account). Answers
 * undefined, making nothing, while the account is being deleted (its personal workspace goes
 * with it).
 */
export async function ensurePersonalWorkspace(
  tx: Executor,
  userId: string,
): Promise<CreatedWorkspace | undefined> {
  await lockAccount(tx, userId);
  const [existing] = await tx
    .select({
      organizationId: personalWorkspaces.organizationId,
      name: organizations.name,
      slug: organizations.slug,
    })
    .from(personalWorkspaces)
    .leftJoin(organizations, eq(organizations.id, personalWorkspaces.organizationId))
    .where(eq(personalWorkspaces.userId, userId as Id<'usr'>));
  if (existing?.name != null && existing.slug != null) {
    return { organizationId: existing.organizationId, name: existing.name, slug: existing.slug };
  }
  if (await accountEnding(tx, userId)) return undefined;
  if (existing) {
    // A pointer left without its workspace: replaced below.
    await tx.delete(personalWorkspaces).where(eq(personalWorkspaces.userId, userId as Id<'usr'>));
  }
  const now = new Date();
  const created = await createWorkspace(tx, { userId, name: PERSONAL_WORKSPACE_NAME, now });
  await tx.insert(personalWorkspaces).values(
    organizationScope(created.organizationId).values({
      userId: userId as Id<'usr'>,
      createdAt: now,
    }),
  );
  return created;
}

/** The account's personal workspace id, if it has one. */
export async function personalWorkspaceOf(
  db: Executor,
  userId: string,
): Promise<Id<'org'> | undefined> {
  const [row] = await db
    .select({ organizationId: personalWorkspaces.organizationId })
    .from(personalWorkspaces)
    .where(eq(personalWorkspaces.userId, userId as Id<'usr'>));
  return row?.organizationId;
}
