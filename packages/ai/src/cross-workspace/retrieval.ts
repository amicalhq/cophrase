// SPDX-License-Identifier: AGPL-3.0-only

// Retrieval across the user's workspaces for an ask across their mail (ask.ts), and the one place
// that reads more than one workspace for it (on the workspace scoping check's reviewed list).
//
// - The workspaces come from the user's memberships, read here, never from a caller: every
//   workspace the user is a member of now that the server's workspace policy does not report
//   suspended, with the role the user holds there. A token caller never fans out: it
//   reaches its own workspace only.
// - Each workspace is searched as the user there (their role, their readable mailboxes): keyword
//   search always; semantic search where the user's embedding model there runs on their own key,
//   or on the source row that answers the ask, in its own workspace (a workspace's own provider
//   never serves an ask across workspaces, and no other workspace's source row embeds the query).
//   Inside a workspace keyword and semantic lists are fused as `search_mail` does; the
//   workspaces' ranked lists are then fused by reciprocal rank (k = 60).
// - A keyword leg that fails fails the search (never a silently partial answer); a semantic leg
//   that fails leaves that workspace's keyword results.
// - Tools that name mail run in the mail's workspace (`workspaceOfThreads`, `workspaceOfMessage`);
//   `list_labels` lists each workspace's labels (`labelsAcrossWorkspaces`).
import { organizationScope, trustedScope, type Database, type Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes, parseSearchQuery, searchLocal } from '@cophrase/mail';
import { labels, messages, threads } from '@cophrase/mail/schema';
import {
  assertWorkspaceUsable,
  homeOf,
  memberRole,
  workspaceAccess,
  type RequestContext,
} from '@cophrase/server';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { activeModel } from '../embeddings/job.ts';
import { reciprocalRankFusion, semanticThreads, type SemanticHit } from '../embeddings/search.ts';
import { rowsOf } from '../embeddings/store.ts';
import { sourceProviderId } from '../provider-sources.ts';
import { aiProviders } from '../schema.ts';

export type ThreadRow = typeof threads.$inferSelect;

/** A thread found by a search across workspaces, with the workspace it lives in. */
export interface CrossThreadHit {
  ctx: RequestContext;
  thread: ThreadRow;
}

/**
 * The context an ask across workspaces runs in: the person's home, whatever workspace the request
 * named (the run, its history and the home's own key belong there; that key is tried after any
 * provider source, ask.ts). `ctx` itself when it is the home, when the person has none (single
 * mode), or for a token caller (it reaches its own workspace only). A suspended home refuses the
 * ask.
 */
export async function crossAskHome(db: Database, ctx: RequestContext): Promise<RequestContext> {
  if (ctx.authMethod === 'token') return ctx;
  const home = await homeOf(db, ctx.userId);
  if (!home || home === ctx.organizationId) return ctx;
  const [membership] = rowsOf<{ role: string }>(
    await db.execute(sql`
      select role from public.members
      where user_id = ${ctx.userId} and organization_id = ${home}
      limit 1`),
  );
  if (!membership) return ctx;
  await assertWorkspaceUsable(db, home);
  // Reviewed: the server's record of the person's home and their own membership row there.
  return { ...ctx, organizationId: home, role: memberRole(membership.role) };
}

/**
 * The request contexts of an ask across workspaces: `home` (the request's, already resolved and
 * checked by the server) first, then each other workspace the user is a member of now that is not
 * suspended, with their role there. A token caller gets `home` only.
 */
export async function reachableWorkspaces(
  db: Database,
  home: RequestContext,
): Promise<RequestContext[]> {
  if (home.authMethod === 'token') return [home];
  const memberships = rowsOf<{ organization_id: Id<'org'>; role: string }>(
    await db.execute(sql`
      select organization_id, role from public.members
      where user_id = ${home.userId} and organization_id <> ${home.organizationId}
      order by created_at, organization_id`),
  );
  const out: RequestContext[] = [home];
  for (const membership of memberships) {
    const access = await workspaceAccess(db, membership.organization_id);
    if (access.state === 'suspended') continue;
    out.push({
      ...home,
      // Reviewed: read from the user's own membership row just above, never from a caller.
      organizationId: trustedScope(membership.organization_id),
      role: memberRole(membership.role),
    });
  }
  return out;
}

/** The provider source row that answers an ask across workspaces (null: the user's own key). */
export interface AskSource {
  sourceId: string;
  organizationId: Id<'org'>;
}

/**
 * Whether the user's embedding model in `ctx`'s workspace may embed a cross-workspace query: on
 * their own key, or on the source row that answers the ask, in its own workspace.
 */
async function semanticAllowed(
  db: Database,
  ctx: RequestContext,
  askSource: AskSource | null,
): Promise<boolean> {
  const model = await activeModel(db, { organizationId: ctx.organizationId, userId: ctx.userId });
  if (!model?.providerId) return false;
  const [provider] = await db
    .select({ ownerType: aiProviders.ownerType })
    .from(aiProviders)
    .where(organizationScope(ctx).where(aiProviders, eq(aiProviders.id, model.providerId)));
  if (!provider) return false;
  if (provider.ownerType === 'user') return true;
  return (
    provider.ownerType === 'source' &&
    askSource !== null &&
    ctx.organizationId === askSource.organizationId &&
    model.providerId === sourceProviderId(askSource.sourceId, askSource.organizationId)
  );
}

export interface CrossSearchInput {
  query: string;
  limit: number;
  runId: Id<'run'>;
  signal?: AbortSignal;
  /** The source row that answers the ask (null: the user's own key). */
  askSource: AskSource | null;
}

/** One workspace's ranked threads (keyword, fused with semantic where allowed). */
async function searchWorkspace(
  deps: AiDeps,
  db: Database,
  ctx: RequestContext,
  input: CrossSearchInput,
): Promise<ThreadRow[]> {
  const mailboxIds = (await accessibleMailboxes(ctx, db, { right: 'read' })).map((m) => m.id);
  if (mailboxIds.length === 0) return [];
  const parsed = parseSearchQuery(input.query);
  const keyword = await searchLocal(
    db,
    parsed,
    { organizationId: ctx.organizationId, mailboxIds },
    undefined,
    input.limit,
  );
  const rows = keyword.threads.slice(0, input.limit);
  // Plain words only: operators and exclusions are exact intents and stay keyword-only.
  const words = parsed.clauses.every((clause) => clause.kind === 'text' && !clause.negated)
    ? parsed.clauses.map((clause) => clause.value as string).join(' ')
    : '';
  let semantic: SemanticHit[] | null = null;
  if (words && (await semanticAllowed(db, ctx, input.askSource))) {
    try {
      semantic = await semanticThreads(
        deps,
        db,
        {
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          deployment: ctx.deployment,
          runId: input.runId,
          ...(input.signal ? { signal: input.signal } : {}),
        },
        words,
        mailboxIds,
      );
    } catch (error) {
      if (input.signal?.aborted) throw error;
      semantic = null;
    }
  }
  if (!semantic || semantic.length === 0) return rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const merged = reciprocalRankFusion([
    rows.map((row) => row.id),
    semantic.map((hit) => hit.threadId),
  ]).slice(0, input.limit);
  const missing = merged.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    const extra = await db
      .select()
      .from(threads)
      .where(
        organizationScope(ctx).where(
          threads,
          and(inArray(threads.id, missing), inArray(threads.mailboxId, mailboxIds)),
        ),
      );
    for (const row of extra) byId.set(row.id, row);
  }
  return merged.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
}

/**
 * Threads matching `query` in every workspace of `contexts` (from `reachableWorkspaces`), fused
 * by reciprocal rank across workspaces, best first, at most `limit`.
 */
export async function searchAcrossWorkspaces(
  deps: AiDeps,
  db: Database,
  contexts: readonly RequestContext[],
  input: CrossSearchInput,
): Promise<CrossThreadHit[]> {
  const legs = await Promise.all(contexts.map((ctx) => searchWorkspace(deps, db, ctx, input)));
  const byKey = new Map<string, CrossThreadHit>();
  const lists = legs.map((rows, index) =>
    rows.map((thread) => {
      const ctx = contexts[index]!;
      const key = `${ctx.organizationId}:${thread.id}`;
      byKey.set(key, { ctx, thread });
      return key;
    }),
  );
  return reciprocalRankFusion(lists)
    .slice(0, input.limit)
    .map((key) => byKey.get(key)!);
}

/**
 * The workspace holding every one of `threadIds` (ids are unique across workspaces), or null when
 * they are in none of `contexts` or in more than one.
 */
export async function workspaceOfThreads(
  db: Executor,
  contexts: readonly RequestContext[],
  threadIds: readonly Id<'thr'>[],
): Promise<RequestContext | null> {
  if (threadIds.length === 0) return null;
  const ids = [...new Set(threadIds)];
  for (const ctx of contexts) {
    const found = await db
      .select({ id: threads.id })
      .from(threads)
      .where(organizationScope(ctx).where(threads, inArray(threads.id, ids)));
    if (found.length === 0) continue;
    return found.length === ids.length ? ctx : null;
  }
  return null;
}

/** The workspace of a message among `contexts`, or null. */
export async function workspaceOfMessage(
  db: Executor,
  contexts: readonly RequestContext[],
  messageId: Id<'msg'>,
): Promise<RequestContext | null> {
  for (const ctx of contexts) {
    const [found] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(organizationScope(ctx).where(messages, eq(messages.id, messageId)));
    if (found) return ctx;
  }
  return null;
}

/**
 * The app labels the user may apply in each workspace of `contexts` (their own and the
 * workspace's; never a provider's), for `list_labels` in an ask across workspaces.
 */
export async function labelsAcrossWorkspaces(
  db: Executor,
  contexts: readonly RequestContext[],
): Promise<{ ctx: RequestContext; labels: { id: Id<'lbl'>; name: string }[] }[]> {
  const out: { ctx: RequestContext; labels: { id: Id<'lbl'>; name: string }[] }[] = [];
  for (const ctx of contexts) {
    const found = await db
      .select({ id: labels.id, name: labels.name })
      .from(labels)
      .where(
        organizationScope(ctx).where(
          labels,
          and(
            eq(labels.source, 'app'),
            isNull(labels.systemId),
            or(
              and(eq(labels.ownerType, 'user'), eq(labels.ownerId, ctx.userId)),
              and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, ctx.organizationId)),
            ),
          ),
        ),
      )
      .orderBy(asc(labels.name))
      .limit(500);
    out.push({ ctx, labels: found });
  }
  return out;
}
