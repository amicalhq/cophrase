// SPDX-License-Identifier: AGPL-3.0-only

// "Select all N": the threads of a list, read page by page from the server up to a limit.
import type { ThreadSummary } from '@cophrase/contracts';
import type { MailApi, ThreadListSource } from './api.ts';

/** Most threads one selection holds (each is kept in memory with its summary). */
export const SELECT_ALL_LIMIT = 5000;

export interface SelectAllResult {
  /** Server rows, in list order. */
  threads: ThreadSummary[];
  /** The list has more threads than the limit; only the first `limit` were selected. */
  capped: boolean;
}

export async function selectAllThreads(
  mail: Pick<MailApi, 'threads'>,
  source: ThreadListSource,
  options: { limit?: number; onProgress?: (loaded: number) => void } = {},
): Promise<SelectAllResult> {
  const limit = options.limit ?? SELECT_ALL_LIMIT;
  const threads: ThreadSummary[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await mail.threads.list({
      ...source,
      ...(after ? { after } : {}),
      limit: Math.min(200, limit - threads.length + 1),
    });
    for (const thread of page.threads) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      threads.push(thread);
    }
    options.onProgress?.(Math.min(threads.length, limit));
    after = page.next ?? undefined;
    if (threads.length > limit) return { threads: threads.slice(0, limit), capped: true };
    if (!after || page.threads.length === 0) return { threads, capped: false };
  }
}
