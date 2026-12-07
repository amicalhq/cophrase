// SPDX-License-Identifier: AGPL-3.0-only

// Callers of a request, as identity providers build them. The local identity
// (`localIdentityResolver`) serves every request as one user who owns one workspace; a provider
// that signs people in builds its caller with `memberContext`, which picks the workspace the
// request acts in, checked against the caller's memberships on every request, with the caller's
// role in it.
//
// The workspace (`X-CoPhrase-Workspace`, `workspace-request.ts`):
// - named by the header: the caller must be a member (`not_a_member` otherwise, never saying
//   whether the workspace exists);
// - on a URL-loaded `GET` route (`workspaceQuery`), `?workspace=<org id>` names it the same way;
// - `multi` mode without the header: a caller with `authMethod` `session` acts in the person's
//   home workspace (`personal_workspaces`); a `bearer` caller (a device) answers
//   `workspace_required`, unless its provider names the home for it (`personalOrganization`, on
//   routes marked `personalWorkspaceFallback`);
// - `single` mode without the header: the active workspace, else the oldest membership.
//
// The workspace policy's `suspended` state is checked after resolution, in the server's request
// hook (routes) and the command executor (commands), not here.
import {
  WORKSPACE_ROLES,
  roleAtLeast,
  type Deployment,
  type WorkspaceRole,
} from '@cophrase/contracts';
import {
  type Database,
  ensurePersonalWorkspace,
  type LocalIdentity,
  members,
  organizationScope,
  personalWorkspaceOf,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { asc, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { ServerError } from './errors.ts';
import type { AuthMethod, RequestContext } from './module.ts';
import { requestedWorkspace, workspaceResolutionError } from './workspace-request.ts';

/** Returns the caller's context, or null when the request is not authenticated. */
export type IdentityResolver = (request: FastifyRequest) => Promise<RequestContext | null>;

/**
 * One workspace per server (`single`, the built-in server's) or several (`multi`: a personal
 * workspace per person and other workspaces, every request naming its workspace).
 */
export type WorkspaceMode = 'single' | 'multi';

export function actorFor(userId: Id<'usr'>): string {
  return `user:${userId}`;
}

export function localIdentityResolver(
  deployment: Deployment,
  identity: LocalIdentity,
): IdentityResolver {
  const context: RequestContext = Object.freeze({
    deployment,
    userId: identity.userId,
    organizationId: identity.organizationId,
    actor: actorFor(identity.userId),
    authMethod: 'local',
    // The local identity owns its one organization.
    role: 'owner',
  });
  return (request) => {
    // The header is optional here; when sent it must name the one workspace.
    const named = requestedWorkspace(request);
    if (named !== undefined && named !== identity.organizationId) {
      return Promise.reject(workspaceResolutionError('not_a_member'));
    }
    return Promise.resolve(context);
  };
}

export function requestHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else headers.set(name, String(value));
  }
  return headers;
}

/** The bearer token of `Authorization: Bearer <token>`, if the request carries one. */
export function bearerToken(request: FastifyRequest): string | undefined {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(header.trim());
  return match?.[1];
}

/** True when the request names the `Bearer` scheme (whatever its token looks like). */
export function hasBearerScheme(request: FastifyRequest): boolean {
  const header = request.headers.authorization;
  return typeof header === 'string' && /^bearer(\s|$)/i.test(header.trim());
}

/** The caller's membership in one workspace, if any. */
async function membershipIn(db: Database, userId: Id<'usr'>, organizationId: string) {
  const [row] = await db
    .select({ organizationId: members.organizationId, role: members.role })
    .from(members)
    .where(organizationScope(organizationId).where(members, eq(members.userId, userId)))
    .limit(1);
  return row;
}

async function oldestMembership(db: Database, userId: Id<'usr'>) {
  const [row] = await db
    .select({ organizationId: members.organizationId, role: members.role })
    .from(members)
    .where(eq(members.userId, userId))
    .orderBy(asc(members.createdAt))
    .limit(1);
  return row;
}

/**
 * The account's personal workspace (multi mode), made now when it has none: an account made
 * before the server ran several workspaces, or whose making failed halfway, still has one to
 * act in. Never for an account being deleted.
 */
export async function personalOrganization(db: Database, userId: Id<'usr'>) {
  const personal = await personalWorkspaceOf(db, userId);
  if (personal) return personal;
  const created = await db.transaction((tx) => ensurePersonalWorkspace(tx, userId));
  return created?.organizationId;
}

/**
 * The context of a signed-in user in the workspace the request acts in (see the top of this
 * file), with their role there. `not_a_member` for a named workspace they don't belong to,
 * `workspace_required` for a multi-mode request that names none and has no session to fall
 * back on, `forbidden` without any membership.
 */
export async function memberContext(
  db: Database,
  input: {
    deployment: Deployment;
    userId: Id<'usr'>;
    activeOrganizationId: string | null;
    /** The workspace the request names (`X-CoPhrase-Workspace`). */
    requestedOrganizationId?: Id<'org'> | undefined;
    workspaceMode?: WorkspaceMode;
    authMethod: AuthMethod;
    sessionId?: string;
  },
): Promise<RequestContext> {
  const { deployment, userId } = input;
  const mode = input.workspaceMode ?? 'single';
  let membership: { organizationId: string; role: string | null } | undefined;
  // Multi mode: every account has its personal workspace, whatever the request names.
  if (mode === 'multi' && input.requestedOrganizationId !== undefined) {
    await personalOrganization(db, userId);
  }
  if (input.requestedOrganizationId !== undefined) {
    membership = await membershipIn(db, userId, input.requestedOrganizationId);
    if (!membership) throw workspaceResolutionError('not_a_member');
  } else if (mode === 'multi') {
    // A device names its workspace on every request; a browser session acts in the home.
    if (input.authMethod === 'bearer') throw workspaceResolutionError('workspace_required');
    const home = await personalOrganization(db, userId);
    membership = home ? await membershipIn(db, userId, home) : undefined;
    membership ??= await oldestMembership(db, userId);
  } else {
    const active = input.activeOrganizationId;
    membership = active ? await membershipIn(db, userId, active) : undefined;
    // No active organization, or a stale one (membership removed): the oldest one.
    membership ??= await oldestMembership(db, userId);
  }
  if (!membership) {
    throw new ServerError('forbidden', 'The signed-in user is not a member of any organization');
  }
  return {
    deployment,
    userId,
    organizationId: membership.organizationId as Id<'org'>,
    actor: actorFor(userId),
    authMethod: input.authMethod,
    role: memberRole(membership.role),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
  };
}

/**
 * A `members.role` value as a workspace role. An identity provider may store several roles
 * comma-separated; the highest known one counts, and a value with none falls to `member` (never
 * more access). Parts match exactly, never trimmed: a padded value (` owner`) is not a role.
 */
export function memberRole(raw: string | null | undefined): WorkspaceRole {
  const roles = (raw ?? '').split(',');
  for (const role of WORKSPACE_ROLES) {
    if (roles.includes(role)) return role;
  }
  return 'member';
}

/**
 * Refuses (`forbidden`) unless the caller's role is `min` or above. Every admin and owner action
 * checks through this one helper.
 */
export function requireRole(ctx: Pick<RequestContext, 'role'>, min: WorkspaceRole): void {
  if (!roleAtLeast(ctx.role, min)) {
    throw new ServerError('forbidden', `This needs the ${min} role or above`, { required: min });
  }
}
