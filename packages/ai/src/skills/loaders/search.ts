// SPDX-License-Identifier: AGPL-3.0-only

// `search` (and `messageSet { query }`): threads matching a keyword search of the caller's
// readable mailboxes, as untrusted summaries.
import {
  accessibleMailboxes,
  parseSearchQuery,
  searchLocal,
  toThreadSummary,
} from '@cophrase/mail';
import type { ContextBuilder, ContextLoader, LoadContextInput } from './builder.ts';

/** Threads a keyword search (`search`, `messageSet { query }`) adds. */
export const SEARCH_THREAD_LIMIT = 20;

export async function loadSearch(
  input: LoadContextInput,
  builder: ContextBuilder,
  query: string,
): Promise<void> {
  const { db, ctx } = input;
  const mailboxIds = (await accessibleMailboxes(ctx, db, { right: 'read' })).map(
    (mailbox) => mailbox.id,
  );
  const result = await searchLocal(
    db,
    parseSearchQuery(query),
    { organizationId: ctx.organizationId, mailboxIds },
    undefined,
    SEARCH_THREAD_LIMIT,
  );
  const summaries = result.threads.slice(0, SEARCH_THREAD_LIMIT).map(toThreadSummary);
  builder.addThreads(summaries, `Threads matching the search "${query}" (newest first):`);
  if (summaries.length === 0) builder.blocks.push(`No threads match the search "${query}".`);
}

export const searchLoader: ContextLoader<'search'> = (spec, input, builder) =>
  loadSearch(input, builder, spec.query);
