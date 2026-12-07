// SPDX-License-Identifier: AGPL-3.0-only

// Thread windows over merged lists follow one change feed. Each workspace has its own feed and
// cursor, so a merged list's windows need a feed that reads every workspace's and hands them on
// as one: `createMergedFeed`. `invalidateOnWorkspaceChange` resets windows when the set of
// workspaces (and so a merged list's legs) changes.
import type { ChangesResponse } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { ApiClientError, isApiClientError } from '../errors.ts';

/** A workspace whose feed is merged: its id and the client acting in it (`workspaceApi`). */
export interface FeedWorkspace {
  organizationId: Id<'org'>;
  api: Pick<ApiClient, 'changes'>;
}

export interface MergedFeedConfig {
  /** The shared client: its event stream (every workspace's `changes`) wakes the feed. */
  api: ApiClient;
  /** The workspaces whose feeds are merged, read on every pull (`set.entries()`). */
  workspaces(): readonly FeedWorkspace[];
  /**
   * Where a workspace's feed starts: the position its eager stores reached. Asked at the start
   * and for a workspace that joins later.
   */
  initialCursor(organizationId: Id<'org'>): Promise<string>;
}

export interface MergedFeed {
  /**
   * For `createThreadWindows({ api })`: `changes.read` reads every workspace's feed from a
   * combined cursor and returns their changes together; everything else is the shared client.
   */
  api: ApiClient;
  /** The combined start position, for `createThreadWindows({ initialCursor })`. */
  initialCursor(): Promise<string>;
}

interface Combined {
  v: 1;
  at: Record<string, string>;
}

const encode = (at: Record<string, string>) =>
  btoa(JSON.stringify({ v: 1, at } satisfies Combined))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

function decode(cursor: string | undefined): Record<string, string> | undefined {
  if (cursor === undefined) return undefined;
  try {
    const json = JSON.parse(atob(cursor.replaceAll('-', '+').replaceAll('_', '/'))) as Combined;
    if (json && json.v === 1 && typeof json.at === 'object') return json.at;
  } catch {
    // Not a combined cursor.
  }
  return undefined;
}

/**
 * One change feed over every workspace's, so thread windows over merged lists see live
 * changes from every leg's workspace:
 *
 * ```ts
 * const feed = createMergedFeed({ api, workspaces: () => set.entries(), initialCursor });
 * createThreadWindows({ api: feed.api, initialCursor: feed.initialCursor, mail: merged, ... });
 * ```
 *
 * A workspace that joins later starts at its `initialCursor`; one that left is dropped from the
 * cursor; one that refuses (`forbidden`) is skipped and keeps its position. An expired cursor in
 * any workspace throws `cursor_expired`, so the windows start over from `initialCursor()`.
 */
export function createMergedFeed(config: MergedFeedConfig): MergedFeed {
  async function initialCursor(): Promise<string> {
    const workspaces = config.workspaces();
    const cursors = await Promise.all(
      workspaces.map((ws) => config.initialCursor(ws.organizationId)),
    );
    return encode(Object.fromEntries(workspaces.map((ws, i) => [ws.organizationId, cursors[i]!])));
  }

  const read: ApiClient['changes']['read'] = async (query = {}) => {
    const { cursor, ...rest } = query;
    const at = decode(cursor);
    if (cursor !== undefined && at === undefined)
      throw new ApiClientError({
        status: 410,
        code: 'cursor_expired',
        message: 'Not a merged feed cursor',
      });
    const workspaces = config.workspaces();
    const pages = await Promise.all(
      workspaces.map(async (ws): Promise<[string, ChangesResponse | undefined]> => {
        const from = at?.[ws.organizationId] ?? (await config.initialCursor(ws.organizationId));
        try {
          return [from, await ws.api.changes.read({ ...rest, cursor: from })];
        } catch (error) {
          if (isApiClientError(error, 'forbidden')) return [from, undefined];
          throw error;
        }
      }),
    );
    const next: Record<string, string> = {};
    const changes: ChangesResponse['changes'] = [];
    let hasMore = false;
    workspaces.forEach((ws, i) => {
      const [from, page] = pages[i]!;
      next[ws.organizationId] = page?.cursor ?? from;
      if (!page) return;
      changes.push(...page.changes);
      hasMore ||= page.hasMore;
    });
    return { changes, cursor: encode(next), hasMore };
  };

  return { api: { ...config.api, changes: { read } }, initialCursor };
}

/**
 * Calls `target.invalidate()` whenever the set's workspaces change (one opened or closed), so
 * thread windows over merged lists re-read with the new legs. Returns a stop function.
 */
export function invalidateOnWorkspaceChange(
  set: {
    entries(): readonly { organizationId: string }[];
    subscribe(listener: () => void): () => void;
  },
  target: { invalidate(): void },
): () => void {
  const keyOf = () =>
    set
      .entries()
      .map((e) => e.organizationId)
      .join(',');
  let key = keyOf();
  return set.subscribe(() => {
    const next = keyOf();
    if (next === key) return;
    key = next;
    target.invalidate();
  });
}
