// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/mail/search`: local full-text search, coverage per the two-windows rule, and the
// provider fallback when coverage is partial.
//
// Coverage per mailbox (mailbox-level sync state): a query with full-text terms is covered
// back to `bodies_since`; a header-only query (from:, to:, subject:, label:, is:, ...) back to
// `metadata_since`. The query is `complete` for a mailbox when its window is marked complete
// or its `after:` bound is inside the window; otherwise it is `partial`, and on the first page
// the `providerSearch` hook runs for that mailbox. Its results are stored (outside the window)
// and merged into the page.
import { organizationScope } from '@cophrase/db';
import type { SearchResponse, ViewQueryShape } from '@cophrase/contracts';
import type { Database, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError, type RequestContext } from '@cophrase/server';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { accessibleMailboxes } from '../access.ts';
import { decodeSearchCursor, encodeSearchCursor, type SortKey } from '../cursor.ts';
import { toThreadSummary, type ThreadRow } from '../mappers.ts';
import type { ProviderSearchFn } from '../options.ts';
import { chunk, upsertMessages } from '../repository.ts';
import { messages, syncStates, threads } from '../schema.ts';
import { inlineThreadFilter } from '../views.ts';
import { searchLocal, type SearchPlanOptions } from './execute.ts';
import { lowerBound, needsBodies, parseSearchQuery, type ParsedQuery } from './parser.ts';

export interface SearchInput {
  q: string;
  mailboxId?: Id<'mbx'> | undefined;
  /** Several mailboxes: those of them the caller reads here (other workspaces' ids are ignored). */
  mailboxIds?: readonly Id<'mbx'>[] | undefined;
  /** An inline view query ANDed with `q` (thread-level, as the view lists). */
  query?: ViewQueryShape | undefined;
  after?: string | undefined;
  limit: number;
}

export interface SearchDependencies {
  db: Database;
  providerSearch?: ProviderSearchFn;
  plan?: SearchPlanOptions;
  log?: { warn: (object: unknown, message: string) => void };
}

/** Mailboxes whose local coverage does not span the query. */
export async function partialMailboxes(
  db: Database,
  organizationId: ScopeOrganizationId,
  query: ParsedQuery,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<Id<'mbx'>[]> {
  if (mailboxIds.length === 0) return [];
  const states = await db
    .select()
    .from(syncStates)
    .where(
      organizationScope(organizationId).where(
        syncStates,
        inArray(syncStates.mailboxId, [...mailboxIds]),
        eq(syncStates.resource, 'mail'),
        isNull(syncStates.folderId),
      ),
    );
  const byMailbox = new Map(states.map((state) => [state.mailboxId, state]));
  const bodies = needsBodies(query);
  const bound = lowerBound(query);
  return mailboxIds.filter((id) => {
    const state = byMailbox.get(id);
    if (!state) return true;
    const complete = bodies ? state.bodiesComplete : state.metadataComplete;
    if (complete) return false;
    const edge = bodies ? state.bodiesSince : state.metadataSince;
    return !(edge && bound && bound.getTime() >= edge.getTime());
  });
}

const keyOf = (row: ThreadRow): SortKey => ({ at: row.sortAt.getTime(), id: row.id });
const keyRow = (key: SortKey) => ({ sortAt: new Date(key.at), id: key.id });

/** Negative when `a` sorts before `b` (newer, or same time and greater id). */
interface Keyed {
  sortAt: Date;
  id: string;
}

function compareDesc(a: Keyed, b: Keyed): number {
  return b.sortAt.getTime() - a.sortAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

export async function searchThreads(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  deps: SearchDependencies,
  input: SearchInput,
): Promise<SearchResponse> {
  const { db } = deps;
  if (input.mailboxId && input.mailboxIds) {
    throw new ServerError('bad_request', 'Send mailboxId or mailboxIds, not both');
  }
  const readable = await accessibleMailboxes(ctx, db, { right: 'read' });
  if (input.mailboxId && !readable.some((mailbox) => mailbox.id === input.mailboxId)) {
    throw new ServerError('not_found', 'Mailbox not found');
  }
  let mailboxIds = input.mailboxId ? [input.mailboxId] : readable.map((mailbox) => mailbox.id);
  if (input.mailboxIds) {
    const named = new Set<string>(input.mailboxIds);
    mailboxIds = mailboxIds.filter((id) => named.has(id));
  }
  const cursor = decodeSearchCursor(input.after);
  const after = cursor?.key;
  const query = parseSearchQuery(input.q);
  if (mailboxIds.length === 0) {
    return { threads: [], next: null, coverage: 'complete', providerFallback: false };
  }
  const filter =
    input.query && input.query.clauses.length > 0
      ? await inlineThreadFilter(ctx, db, input.query.clauses, mailboxIds)
      : undefined;
  const partial = await partialMailboxes(db, ctx.organizationId, query, mailboxIds);

  let providerFallback = false;
  const providerThreadIds = new Set<Id<'thr'>>();
  if (!after && partial.length > 0 && deps.providerSearch && query.clauses.length > 0) {
    for (const mailboxId of partial) {
      try {
        const found = await deps.providerSearch({
          mailboxId,
          organizationId: ctx.organizationId,
          query: input.q,
          limit: input.limit,
        });
        providerFallback = true;
        const mailbox = { id: mailboxId, organizationId: ctx.organizationId };
        for (const batch of chunk(found)) {
          const result = await db.transaction((tx) =>
            upsertMessages(tx, mailbox, batch, { outsideWindow: true, attachments: 'keep' }),
          );
          const ids = [...result.messageIds.values()];
          if (ids.length === 0) continue;
          const rows = await db
            .selectDistinct({ threadId: messages.threadId })
            .from(messages)
            .where(organizationScope(ctx).where(messages, inArray(messages.id, ids)));
          for (const row of rows) if (row.threadId) providerThreadIds.add(row.threadId);
        }
      } catch (error) {
        deps.log?.warn(
          { mailboxId, code: (error as { code?: unknown }).code ?? 'provider' },
          'provider search failed',
        );
      }
    }
  }

  // Fallback threads: found now (first page) or deferred by an earlier page's cursor. Only
  // those that sort inside this page's key range are served; the rest ride on the cursor, so
  // they appear once, in order.
  for (const id of cursor?.deferred ?? []) providerThreadIds.add(id as Id<'thr'>);
  const extras =
    providerThreadIds.size === 0
      ? []
      : (
          await db
            .select()
            .from(threads)
            .where(
              organizationScope(ctx).where(
                threads,
                and(
                  inArray(threads.id, [...providerThreadIds]),
                  inArray(threads.mailboxId, mailboxIds),
                  filter?.where,
                ),
              ),
            )
        ).filter((row) => !after || compareDesc(row, keyRow(after)) > 0);

  const local = await searchLocal(
    db,
    query,
    { organizationId: ctx.organizationId, mailboxIds },
    after,
    input.limit,
    deps.plan,
    filter,
  );
  const seen = new Set<string>();
  let candidates = [...local.threads, ...extras]
    .filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)))
    .sort(compareDesc);
  // Local results continue after `local.next`: nothing beyond it may be served yet.
  if (local.next) {
    const boundary = keyRow(local.next);
    candidates = candidates.filter((row) => compareDesc(row, boundary) <= 0);
  }
  const page = candidates.slice(0, input.limit);
  const served = new Set(page.map((row) => row.id));
  const deferred = extras.filter((row) => !served.has(row.id)).sort(compareDesc);
  const cut = candidates.length > input.limit;
  const last = page.at(-1);
  const nextKey = cut
    ? keyOf(last!)
    : (local.next ?? (deferred.length > 0 ? (last ? keyOf(last) : after) : undefined));
  return {
    threads: page.map(toThreadSummary),
    next: nextKey
      ? encodeSearchCursor({ key: nextKey, deferred: deferred.map((row) => row.id) })
      : null,
    coverage: partial.length > 0 ? 'partial' : 'complete',
    providerFallback,
  };
}
