// SPDX-License-Identifier: AGPL-3.0-only

// A person's workspaces: their memberships, the list with each workspace's access, and the
// checks commands naming a workspace in their payload share (the caller's membership and role
// there, read again in the transaction; a signed-in app, never a token).
import {
  WORKSPACE_ACCESS_OK,
  type WorkspaceAccess,
  type WorkspaceSummary,
} from '@cophrase/contracts';
import {
  personalWorkspaces,
  type Executor,
  organizationScope,
  members,
  organizations,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, asc, count, eq, inArray } from 'drizzle-orm';
import { memberRole } from '../context.ts';
import { ServerError } from '../errors.ts';
import type { RequestContext } from '../module.ts';
import { workspaceResolutionError } from '../workspace-request.ts';
import { workspaceAccess, type WorkspaceAccessAnswer } from '../workspace-policy.ts';

/** Every membership of `userId`, by workspace id (account deletion leaves them all). */
export function membershipsOf(db: Executor, userId: Id<'usr'>) {
  return db
    .select({ id: members.id, organizationId: members.organizationId, role: members.role })
    .from(members)
    .where(eq(members.userId, userId))
    .orderBy(asc(members.organizationId));
}

/** A policy's access answer as the contracts carry it (`reason` empty when `ok`). */
export function toWorkspaceAccess(answer: WorkspaceAccessAnswer): WorkspaceAccess {
  if (answer.state === 'ok' && answer.until === undefined) return WORKSPACE_ACCESS_OK;
  return {
    state: answer.state,
    reason: answer.state === 'ok' ? '' : answer.reason.slice(0, 64),
    until: answer.until?.toISOString() ?? null,
  };
}

/** The workspaces of `userId`, each with its access: the home first, then by name. */
export async function listWorkspaces(
  db: Executor,
  userId: Id<'usr'>,
  only?: readonly Id<'org'>[],
): Promise<WorkspaceSummary[]> {
  const rows = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      logo: organizations.logo,
      role: members.role,
      personalOf: personalWorkspaces.userId,
    })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.organizationId))
    .leftJoin(personalWorkspaces, eq(personalWorkspaces.organizationId, organizations.id))
    .where(
      and(
        eq(members.userId, userId),
        only && only.length > 0 ? inArray(members.organizationId, [...only]) : undefined,
      ),
    )
    .orderBy(asc(organizations.name), asc(organizations.id));
  if (rows.length === 0) return [];
  const counts = await db
    .select({ organizationId: members.organizationId, value: count() })
    .from(members)
    .where(
      inArray(
        members.organizationId,
        rows.map((row) => row.id),
      ),
    )
    .groupBy(members.organizationId);
  const countOf = new Map(counts.map((row) => [row.organizationId, row.value]));
  const summaries: WorkspaceSummary[] = [];
  for (const row of rows) {
    // Only the account's own personal workspace is its home.
    const home = row.personalOf === userId;
    summaries.push({
      organization: { id: row.id as Id<'org'>, name: row.name, slug: row.slug, logo: row.logo },
      home,
      access: toWorkspaceAccess(await workspaceAccess(db, row.id as Id<'org'>)),
      role: memberRole(row.role),
      memberCount: countOf.get(row.id) ?? 0,
    });
  }
  return [
    ...summaries.filter((summary) => summary.home),
    ...summaries.filter((summary) => !summary.home),
  ];
}

/** One workspace of `userId` as the list carries it; `not_a_member` for any other. */
export async function workspaceSummaryOf(
  db: Executor,
  userId: Id<'usr'>,
  organizationId: Id<'org'>,
): Promise<WorkspaceSummary> {
  const [summary] = await listWorkspaces(db, userId, [organizationId]);
  // Never says whether the workspace exists.
  if (!summary) throw workspaceResolutionError('not_a_member');
  return summary;
}

/** The person's role in `organizationId` (read again in the transaction), or `not_a_member`. */
export async function workspaceRoleIn(tx: Executor, userId: Id<'usr'>, organizationId: Id<'org'>) {
  const [row] = await tx
    .select({ id: members.id, role: members.role })
    .from(members)
    .where(organizationScope(organizationId).where(members, eq(members.userId, userId)));
  if (!row) throw workspaceResolutionError('not_a_member');
  return { memberId: row.id, role: memberRole(row.role) };
}

/** Commands only a person (a browser or client session) runs: never a token. */
export function requireSignedInApp(ctx: RequestContext): string {
  if ((ctx.authMethod !== 'session' && ctx.authMethod !== 'bearer') || !ctx.sessionId) {
    throw new ServerError('forbidden', 'Workspaces are managed from a signed-in app');
  }
  return ctx.sessionId;
}
