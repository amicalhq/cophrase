// SPDX-License-Identifier: AGPL-3.0-only

// Thread lists and search across workspaces. Each workspace is asked on its own (a "leg"), and
// the client merges the answers: lists by sort key, search by reciprocal rank or date. Web and
// the desktop renderer use the same merge; with one leg most calls go straight to that leg.
import {
  MAX_LIST_MAILBOXES,
  threadSortKey,
  type SearchResponse,
  type ServerEvent,
  type ThreadListResponse,
  type ThreadSummary,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { isApiClientError, type ApiClientError } from '../errors.ts';
import {
  sourceKey,
  type AnchorOptions,
  type MailApi,
  type SearchParams,
  type ThreadListApi,
  type ThreadListSource,
} from './api.ts';
import { compareThreads } from './views.ts';

/** What a leg needs from a workspace's mail API (`createMailApi` on a `workspaceApi`). */
export interface MergeLegApi {
  threads: Pick<MailApi['threads'], 'list' | 'count' | 'rank' | 'position' | 'anchor' | 'get'>;
  search: MailApi['search'];
}

/** One workspace's part of a merged list. */
export interface MergeLeg {
  /** Unique among the legs of one list (a workspace, or one chunk of its mailboxes). */
  key: string;
  organizationId: Id<'org'>;
  mail: MergeLegApi;
  /** The list as this workspace serves it (its mailboxes, an inline query, its label id). */
  source: ThreadListSource;
}

export interface LegInput {
  organizationId: Id<'org'>;
  mail: MergeLegApi;
  /** The leg's list; `mailboxIds` is set from `mailboxIds` below. */
  source: Omit<ThreadListSource, 'mailboxIds' | 'mailboxId'>;
  /** The workspace's mailboxes this list covers. None: the workspace gets no leg. */
  mailboxIds: readonly Id<'mbx'>[];
}

/**
 * Mailboxes one leg names. Requests may name up to `MAX_LIST_MAILBOXES`; half of that keeps a
 * leg's URL (about 30 bytes an id) well inside what proxies accept.
 */
export const LEG_MAILBOXES = Math.min(100, MAX_LIST_MAILBOXES);

/**
 * Legs for a list across workspaces: workspaces without included mailboxes are skipped, and a
 * workspace with more mailboxes than one leg names (`LEG_MAILBOXES`) is split into several legs.
 */
export function buildLegs(inputs: readonly LegInput[]): MergeLeg[] {
  const legs: MergeLeg[] = [];
  for (const input of inputs) {
    if (input.mailboxIds.length === 0) continue;
    for (let at = 0, part = 0; at < input.mailboxIds.length; at += LEG_MAILBOXES, part++) {
      legs.push({
        key: part === 0 ? input.organizationId : `${input.organizationId}#${part}`,
        organizationId: input.organizationId,
        mail: input.mail,
        source: {
          ...input.source,
          mailboxIds: input.mailboxIds.slice(at, at + LEG_MAILBOXES),
        },
      });
    }
  }
  return legs;
}

// ---------------------------------------------------------------------------------------------
// Sort keys

interface SortKey {
  ms: number;
  id: string;
}

/** Reads a `threadSortKey`; undefined for anything else. */
export function decodeSortKey(key: string): SortKey | undefined {
  try {
    const json = JSON.parse(atob(key.replaceAll('-', '+').replaceAll('_', '/'))) as unknown;
    if (Array.isArray(json) && typeof json[0] === 'number' && typeof json[1] === 'string')
      return { ms: json[0], id: json[1] };
  } catch {
    // Not a sort key.
  }
  return undefined;
}

/** List order on sort keys: negative when `a` comes first (`sortAt` desc, then id desc). */
function compareKeys(a: SortKey, b: SortKey): number {
  if (a.ms !== b.ms) return a.ms > b.ms ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

const keyOf = (thread: Pick<ThreadSummary, 'id' | 'sortAt'>): SortKey => ({
  ms: Date.parse(thread.sortAt),
  id: thread.id,
});

/** Merges lists that are each in list order into one, dropping repeated threads. */
export function mergeByDate(lists: readonly (readonly ThreadSummary[])[]): ThreadSummary[] {
  const heads = lists.map(() => 0);
  const seen = new Set<string>();
  const out: ThreadSummary[] = [];
  for (;;) {
    let best = -1;
    for (let i = 0; i < lists.length; i++) {
      const row = lists[i]![heads[i]!];
      if (row === undefined) continue;
      if (best < 0 || compareThreads(row, lists[best]![heads[best]!]!) < 0) best = i;
    }
    if (best < 0) return out;
    const row = lists[best]![heads[best]!++]!;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
}

// ---------------------------------------------------------------------------------------------
// Leg failures

/**
 * A leg's workspace refused it: suspended (`forbidden` with the policy's reason), or the caller
 * is no longer a member. Such legs are dropped from merged answers; other errors reject.
 */
export function isLegRefusal(error: unknown): error is ApiClientError {
  return isApiClientError(error, 'forbidden');
}

/** A workspace whose legs were dropped, and why. */
export interface FailedLeg {
  organizationId: Id<'org'>;
  error: ApiClientError;
}

export interface LegFailureConfig {
  /**
   * A workspace refused a leg (it is dropped). Wire it to `WorkspaceSet.refresh()` so a
   * suspended or left workspace leaves the set.
   */
  onLegFailure?(failure: FailedLeg): void;
  /**
   * Failures are remembered (those workspaces are not asked again) until this value changes.
   * Pass `() => set.version()`. Without it, every call asks every leg again.
   */
  generation?(): unknown;
}

const REFUSED = Symbol('refused');

function legFailures(config: LegFailureConfig) {
  const failed = new Map<Id<'org'>, FailedLeg>();
  let generation: unknown = config.generation?.();
  const sync = () => {
    if (!config.generation) {
      failed.clear();
      return;
    }
    const now = config.generation();
    if (now !== generation) {
      generation = now;
      failed.clear();
    }
  };
  return {
    /** The legs still asked (call once per merged call). */
    live<L extends { organizationId: Id<'org'> }>(legs: readonly L[]): L[] {
      sync();
      return legs.filter((leg) => !failed.has(leg.organizationId));
    },
    /** Runs a leg's request; a refusal records the workspace and resolves `REFUSED`. */
    async guard<T>(
      leg: { organizationId: Id<'org'> },
      run: () => Promise<T>,
    ): Promise<T | typeof REFUSED> {
      try {
        return await run();
      } catch (error) {
        if (!isLegRefusal(error)) throw error;
        if (!failed.has(leg.organizationId)) {
          const failure = { organizationId: leg.organizationId, error };
          failed.set(leg.organizationId, failure);
          config.onLegFailure?.(failure);
        }
        return REFUSED;
      }
    },
    list(): readonly FailedLeg[] {
      return [...failed.values()];
    },
  };
}

/** Thrown when a merged walk (an anchor) is cancelled by every caller waiting on it. */
export class MergeCancelledError extends Error {
  override readonly name = 'MergeCancelledError';
  constructor() {
    super('Cancelled');
  }
}

// ---------------------------------------------------------------------------------------------
// Lists

/** The most rows one list request may ask for (`ThreadListQuery.limit`). */
const LIST_PAGE_MAX = 200;
/** Rows a merged anchor walks per step. */
const WALK_PAGE = LIST_PAGE_MAX - 1;
/** Pages one leg may follow through rows tied with a cursor before it is judged stuck. */
const MAX_TIE_PAGES = 1000;
/** Legs' read-ahead pages kept (`MergedThreadListsConfig.bufferLimit`). */
const BUFFER_LIMIT = 64;
/** Anchors remembered per merged list (indexes walked past), for later anchors to start from. */
const CHECKPOINT_LIMIT = 256;

interface LegPage {
  rows: ThreadSummary[];
  /** The leg has rows after `rows`. */
  more: boolean;
}

/** A leg's rows read ahead: every row after `start` up to `rows`' end (`more`: rows follow). */
interface Buffered {
  start: SortKey | undefined;
  rows: ThreadSummary[];
  more: boolean;
}

/** A leg's list cursor did not move forward (the server repeats a tie group without end). */
export class LegStuckError extends Error {
  override readonly name = 'LegStuckError';
  readonly legKey: string;
  constructor(legKey: string) {
    super(`List of leg ${legKey} made no progress past rows tied on one time`);
    this.legKey = legKey;
  }
}

export interface MergedThreadListsConfig extends LegFailureConfig {
  /** The legs of a list (see `buildLegs`). Called on every request, so it follows changes. */
  legs(source: ThreadListSource): readonly MergeLeg[];
  /** A thread as loaded locally, for `position` (otherwise each leg is asked for it). */
  lookup?(threadId: Id<'thr'>): ThreadSummary | undefined;
  /**
   * The shared event stream: read-ahead rows and anchors are dropped on `changes`. Thread
   * windows also call `invalidate()` when their feed brings changes.
   */
  subscribe?(onEvent: (event: ServerEvent) => void): () => void;
  /** Legs' read-ahead pages kept, least recently used dropped first. Default 64; 0 disables. */
  bufferLimit?: number;
}

/** A merged list API: what thread windows read, plus failed legs and cache control. */
export interface MergedThreadLists extends ThreadListApi {
  invalidate(): void;
  /** Workspaces whose legs were dropped (refused) since the last `generation` change. */
  failedLegs(): readonly FailedLeg[];
  /** Stops following `subscribe`. */
  dispose(): void;
}

/** A leg with a scope the server's index and anchor routes may not narrow by. */
const scoped = (source: ThreadListSource) =>
  source.mailboxIds !== undefined || source.query !== undefined;

const legKeyOf = (leg: MergeLeg) => `${leg.key}\u0001${sourceKey(leg.source)}`;

/**
 * Thread lists merged across workspaces, with the API `createThreadWindows` reads:
 *
 * - `list`: a k-way merge of the legs by sort key. The cursor is a `threadSortKey` that every
 *   leg continues from, so it also serves lists of one leg. Rows a leg returned beyond a page
 *   are kept (per leg and source) for the next page, until `changes` or `invalidate()`.
 * - `count`: the legs' counts summed.
 * - `rank`: the legs' ranks summed. `position`: the rank of the thread's sort key, once a leg
 *   that may hold the thread confirms it is in the list.
 * - `anchor`: walks the legs with `after=<sortKey>` from the nearest anchor found before;
 *   concurrent calls for one index share a walk, cancelled when every caller cancels.
 * - A leg its workspace refuses (`isLegRefusal`) is dropped: `onLegFailure` runs and
 *   `failedLegs()` lists it. Other errors reject; callers retry.
 *
 * With one leg, `list`, `count` and `rank` go to that leg as it is. Its `position` and `anchor`
 * do too unless the leg names `mailboxIds` or a `query`, which those routes may not narrow by
 * yet: then they take the merged path (`rank`, `after=<sortKey>`). With no legs, lists are empty.
 */
export function createMergedThreadLists(config: MergedThreadListsConfig): MergedThreadLists {
  const failures = legFailures(config);
  const bufferLimit = config.bufferLimit ?? BUFFER_LIMIT;
  const buffers = new Map<string, Buffered>();
  const checkpoints = new Map<string, Map<number, string>>();
  const walks = new Map<string, { promise: Promise<string | null>; waiters: Set<() => boolean> }>();

  function invalidate() {
    buffers.clear();
    checkpoints.clear();
  }
  const unsubscribe = config.subscribe?.((event) => {
    if (
      event.type === 'changes' ||
      event.type === 'scopes_revoked' ||
      event.type === 'scopes_granted'
    )
      invalidate();
  });

  const legsOf = (source: ThreadListSource) => {
    const legs = failures.live(config.legs(source));
    return { legs, one: legs.length === 1 ? legs[0] : undefined };
  };

  function remember(key: string, entry: Buffered) {
    if (bufferLimit <= 0) return;
    buffers.delete(key);
    buffers.set(key, entry);
    while (buffers.size > bufferLimit) buffers.delete(buffers.keys().next().value!);
  }

  /** Rows after `bound` from a leg's read-ahead, when it holds enough of them. */
  function fromBuffer(key: string, bound: SortKey | undefined, limit: number): LegPage | undefined {
    const entry = buffers.get(key);
    if (!entry) return undefined;
    // The buffer must start at or before `bound` and reach past it.
    if (entry.start !== undefined && (bound === undefined || compareKeys(entry.start, bound) > 0))
      return undefined;
    const last = entry.rows.at(-1);
    if (bound !== undefined && entry.more && (!last || compareKeys(bound, keyOf(last)) > 0))
      return undefined;
    const rows =
      bound === undefined
        ? entry.rows
        : entry.rows.filter((row) => compareKeys(keyOf(row), bound) > 0);
    if (rows.length < limit && entry.more) return undefined;
    buffers.delete(key);
    buffers.set(key, entry);
    return { rows: rows.slice(0, limit), more: rows.length > limit || entry.more };
  }

  /**
   * Up to `limit` of a leg's rows strictly after `after`. A server may repeat boundary ties, so
   * the leg is asked for a row more, and for more again while a page holds nothing but ties,
   * following its cursor through a tie group of any size. A cursor that stops moving throws
   * (`LegStuckError`) rather than reporting the leg exhausted.
   */
  async function legPage(
    leg: MergeLeg,
    after: string | undefined,
    limit: number,
  ): Promise<LegPage> {
    const bound = after !== undefined ? decodeSortKey(after) : undefined;
    // A cursor that is not a sort key (a leg's own) is passed on as it is, without read-ahead.
    const key = after === undefined || bound !== undefined ? legKeyOf(leg) : undefined;
    if (key !== undefined) {
      const hit = fromBuffer(key, bound, limit);
      if (hit) return hit;
    }
    let cursor = after;
    let ask = Math.min(LIST_PAGE_MAX, bound ? limit + 1 : limit);
    for (let pages = 0; pages < MAX_TIE_PAGES; pages++) {
      const page: ThreadListResponse = await leg.mail.threads.list({
        ...leg.source,
        ...(cursor !== undefined ? { after: cursor } : {}),
        limit: ask,
      });
      const rows = page.threads.filter(
        (row) => bound === undefined || compareKeys(keyOf(row), bound) > 0,
      );
      if (rows.length > 0 || page.next === null || page.threads.length === 0) {
        const more = page.next !== null && page.threads.length > 0;
        if (key !== undefined) remember(key, { start: bound, rows, more });
        return { rows: rows.slice(0, limit), more: more || rows.length > limit };
      }
      // Only ties: ask for more rows at once, then follow the server's cursor.
      if (ask < LIST_PAGE_MAX) {
        ask = Math.min(LIST_PAGE_MAX, ask * 4);
        continue;
      }
      const from = cursor !== undefined ? decodeSortKey(cursor) : undefined;
      const to = decodeSortKey(page.next);
      if (page.next === cursor || (from && to && compareKeys(to, from) <= 0))
        throw new LegStuckError(leg.key);
      cursor = page.next;
    }
    throw new LegStuckError(leg.key);
  }

  /**
   * One merged page: each leg's rows after `after`, merged by sort key. Every leg is asked for
   * `limit` rows, so the first `limit` merged rows are final. `next` is the sort key of the page's
   * last row: each leg goes on from it.
   */
  async function mergedPage(
    legs: readonly MergeLeg[],
    after: string | undefined,
    limit: number,
  ): Promise<ThreadListResponse> {
    const answers = await Promise.all(
      legs.map((leg) => failures.guard(leg, () => legPage(leg, after, limit))),
    );
    const pages = answers.map((a): LegPage => (a === REFUSED ? { rows: [], more: false } : a));
    const merged = mergeByDate(pages.map((p) => p.rows));
    // A leg that has more rows bounds the merge at its last row (rows past it may be missing).
    let cutoff: ThreadSummary | undefined;
    for (const page of pages) {
      const last = page.rows.at(-1);
      if (page.more && last && (!cutoff || compareThreads(last, cutoff) < 0)) cutoff = last;
    }
    const threads: ThreadSummary[] = [];
    for (const row of merged) {
      if (threads.length >= limit) break;
      if (cutoff && compareThreads(row, cutoff) > 0) break;
      threads.push(row);
    }
    const last = threads.at(-1);
    const more = threads.length < merged.length || pages.some((p) => p.more);
    return { threads, next: more && last ? threadSortKey(last) : null };
  }

  async function find(legs: readonly MergeLeg[], threadId: Id<'thr'>) {
    const known = config.lookup?.(threadId);
    if (known) return known;
    const asked = new Set<string>();
    for (const leg of legs) {
      if (asked.has(leg.organizationId)) continue;
      asked.add(leg.organizationId);
      try {
        return (await leg.mail.threads.get(threadId)).thread;
      } catch (error) {
        if (isApiClientError(error, 'not_found') || isApiClientError(error, 'forbidden')) continue;
        throw error;
      }
    }
    return undefined;
  }

  /** Whether `leg`'s list holds `thread` (read around its sort key, through any tie group). */
  async function holds(leg: MergeLeg, thread: ThreadSummary): Promise<boolean> {
    const at = keyOf(thread);
    // Start just before the thread's millisecond so ties at that time are read too.
    let cursor: string = threadSortKey({
      id: thread.id,
      sortAt: new Date(at.ms + 1).toISOString(),
    });
    for (let pages = 0; pages < MAX_TIE_PAGES; pages++) {
      const page: ThreadListResponse = await leg.mail.threads.list({
        ...leg.source,
        after: cursor,
        limit: LIST_PAGE_MAX,
      });
      for (const row of page.threads) {
        if (row.id === thread.id) return true;
        if (Date.parse(row.sortAt) < at.ms) return false;
      }
      if (page.next === null || page.threads.length === 0) return false;
      if (page.next === cursor) throw new LegStuckError(leg.key);
      cursor = page.next;
    }
    throw new LegStuckError(leg.key);
  }

  async function rank(legs: readonly MergeLeg[], sortKey: string): Promise<number> {
    const ranks = await Promise.all(
      legs.map((leg) => failures.guard(leg, () => leg.mail.threads.rank(leg.source, sortKey))),
    );
    return ranks.reduce<number>((a, b) => a + (b === REFUSED ? 0 : b), 0);
  }

  async function position(legs: readonly MergeLeg[], threadId: Id<'thr'>) {
    if (legs.length === 0) return null;
    const thread = await find(legs, threadId);
    if (!thread) return null;
    const owners = legs.filter(
      (leg) =>
        leg.source.mailboxIds === undefined || leg.source.mailboxIds.includes(thread.mailboxId),
    );
    const held = await Promise.all(
      owners.map((leg) => failures.guard(leg, () => holds(leg, thread))),
    );
    if (!held.some((h) => h === true)) return null;
    return rank(legs, threadSortKey(thread));
  }

  /** Walks the merged list to row `index` from the nearest anchor already found. */
  async function walk(
    legs: readonly MergeLeg[],
    listKey: string,
    index: number,
    cancelled: () => boolean,
  ): Promise<string | null> {
    let known = checkpoints.get(listKey);
    if (!known) {
      known = new Map();
      checkpoints.set(listKey, known);
    }
    let at = 0;
    let cursor: string | undefined;
    for (const [i, c] of known) {
      if (i <= index && i > at) {
        at = i;
        cursor = c;
      }
    }
    while (at < index) {
      if (cancelled()) throw new MergeCancelledError();
      const page = await mergedPage(legs, cursor, Math.min(WALK_PAGE, index - at));
      const last = page.threads.at(-1);
      if (!last) return null;
      at += page.threads.length;
      cursor = threadSortKey(last);
      if (known.size >= CHECKPOINT_LIMIT) known.delete(known.keys().next().value!);
      known.set(at, cursor);
      if (at < index && page.next === null) return null;
    }
    return cursor ?? null;
  }

  function anchor(
    legs: readonly MergeLeg[],
    index: number,
    options: AnchorOptions | undefined,
  ): Promise<string | null> {
    const listKey = legs.map(legKeyOf).join('\u0002');
    const walkKey = `${listKey}\u0003${index}`;
    const cancelled = options?.cancelled ?? (() => false);
    let shared = walks.get(walkKey);
    if (shared) shared.waiters.add(cancelled);
    else {
      const waiters = new Set([cancelled]);
      const promise = walk(legs, listKey, index, () => [...waiters].every((w) => w())).finally(() =>
        walks.delete(walkKey),
      );
      shared = { promise, waiters };
      walks.set(walkKey, shared);
    }
    return shared.promise.then((cursor) => {
      if (cancelled()) throw new MergeCancelledError();
      return cursor;
    });
  }

  return {
    threads: {
      list({ after, limit, ...source }) {
        const { legs, one } = legsOf(source);
        if (one)
          return one.mail.threads.list({
            ...one.source,
            ...(after !== undefined ? { after } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
        if (legs.length === 0) return Promise.resolve({ threads: [], next: null });
        return mergedPage(legs, after, limit ?? 50);
      },
      async count(source) {
        const { legs, one } = legsOf(source);
        if (one) return one.mail.threads.count(one.source);
        const counts = await Promise.all(
          legs.map((leg) => failures.guard(leg, () => leg.mail.threads.count(leg.source))),
        );
        let total = 0;
        let unread = 0;
        for (const count of counts) {
          if (count === REFUSED) continue;
          total += count.total;
          unread += count.unread;
        }
        return { total, unread };
      },
      rank(source, sortKey) {
        const { legs, one } = legsOf(source);
        if (one) return one.mail.threads.rank(one.source, sortKey);
        return rank(legs, sortKey);
      },
      position(source, threadId) {
        const { legs, one } = legsOf(source);
        if (one && !scoped(one.source)) return one.mail.threads.position(one.source, threadId);
        return position(legs, threadId);
      },
      anchor(source, index, options) {
        const { legs, one } = legsOf(source);
        if (one && !scoped(one.source)) return one.mail.threads.anchor(one.source, index, options);
        if (legs.length === 0) return Promise.resolve(null);
        return anchor(legs, index, options);
      },
    },
    invalidate,
    failedLegs: () => failures.list(),
    dispose() {
      unsubscribe?.();
      invalidate();
    },
  };
}

/**
 * The merged order of several legs, read to the end (tests and small lists). Not for long
 * lists: thread windows read merged lists a window at a time.
 */
export async function readMergedList(
  lists: ThreadListApi,
  source: ThreadListSource,
  pageSize = 50,
): Promise<ThreadSummary[]> {
  const out: ThreadSummary[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await lists.threads.list({
      ...source,
      ...(after !== undefined ? { after } : {}),
      limit: pageSize,
    });
    out.push(...page.threads);
    if (page.next === null || page.threads.length === 0) return out;
    after = page.next;
  }
}

// ---------------------------------------------------------------------------------------------
// Search

/** The most rows one search request may ask for (`SearchQuery.limit`). */
const SEARCH_PAGE_MAX = 100;

/** Reciprocal rank fusion's `k`. */
export const RRF_K = 60;

/** One workspace's part of a merged search. */
export interface SearchLeg {
  key: string;
  organizationId: Id<'org'>;
  mail: Pick<MergeLegApi, 'search'>;
  /** The leg's scope (`mailboxIds`, an inline `query`); `q`, `after` and `limit` come per call. */
  scope: Omit<SearchParams, 'q' | 'after' | 'limit'>;
}

/**
 * Search order: `date` (the server's own order: newest first; legs merged by date) or
 * `relevance` (first pages fused by reciprocal rank, then by date).
 */
export type MergedSearchOrder = 'relevance' | 'date';

export interface MergedSearchParams extends Pick<SearchParams, 'q' | 'after' | 'limit'> {
  /** Default `date`, the order each workspace's search returns. */
  order?: MergedSearchOrder;
}

export interface MergedSearchConfig extends LegFailureConfig {
  /** The legs of a search (workspaces with mailboxes to search). */
  legs(params: MergedSearchParams): readonly SearchLeg[];
}

/** A merged search cursor that no longer fits the search (its order or its legs changed). */
export class SearchCursorError extends Error {
  override readonly name = 'SearchCursorError';
  constructor(message = 'The search cursor does not match this search; start it again') {
    super(message);
  }
}

/**
 * Per leg: still in the fused first page (`fuse`, `skip` rows already served), at a page by date
 * (`skip` rows into the page at `after`), or done.
 */
type LegCursor = { fuse: true; skip: number } | { after: string | null; skip: number } | 'done';
interface SearchCursor {
  v: 2;
  order: MergedSearchOrder;
  /** Rows each leg's fused first page holds (the first call's limit). */
  size: number;
  legs: Record<string, LegCursor>;
}

function encodeCursor(cursor: SearchCursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** A merged cursor, or undefined for anything else (a leg's own cursor). */
function decodeCursor(text: string): SearchCursor | undefined {
  try {
    const json = JSON.parse(atob(text.replaceAll('-', '+').replaceAll('_', '/'))) as SearchCursor;
    if (json && !Array.isArray(json) && json.v === 2 && typeof json.legs === 'object') return json;
  } catch {
    // Not ours.
  }
  return undefined;
}

/**
 * Reciprocal rank fusion of ranked lists: each row scores `1 / (k + rank)` (rank from 1) in
 * every list it appears in, summed; higher first, ties by date.
 */
export function reciprocalRankFusion(
  lists: readonly (readonly ThreadSummary[])[],
  k = RRF_K,
): ThreadSummary[] {
  const scores = new Map<string, { row: ThreadSummary; score: number }>();
  for (const list of lists) {
    list.forEach((row, index) => {
      const entry = scores.get(row.id);
      const score = 1 / (k + index + 1);
      if (entry) entry.score += score;
      else scores.set(row.id, { row, score });
    });
  }
  return [...scores.values()]
    .sort((a, b) => b.score - a.score || compareThreads(a.row, b.row))
    .map((entry) => entry.row);
}

/**
 * Search across workspaces.
 *
 * - `date` (default; each workspace searches newest first): a merge by date across pages, each
 *   leg resuming where its rows were last taken.
 * - `relevance`: each leg's first page fused by reciprocal rank (k = 60), served `limit` rows at
 *   a time (the rest rides on the cursor); then each leg's later pages, merged by date.
 * - A leg its workspace refuses is dropped and the answer's coverage is `partial`.
 * - A cursor that is not this search's (another order, other legs, unreadable) throws
 *   `SearchCursorError` instead of starting again at the first page.
 *
 * With one leg and no merged cursor, the search goes to it as it is.
 */
export function createMergedSearch(config: MergedSearchConfig) {
  const failures = legFailures(config);

  async function search(params: MergedSearchParams): Promise<SearchResponse> {
    const legs = failures.live(config.legs(params));
    const order = params.order ?? 'date';
    const limit = Math.min(SEARCH_PAGE_MAX, Math.max(1, params.limit ?? 50));
    const cursor = params.after !== undefined ? decodeCursor(params.after) : undefined;
    const refused = failures.list().length > 0;

    if (legs.length === 1 && cursor === undefined) {
      const leg = legs[0]!;
      const answer = await failures.guard(leg, () =>
        leg.mail.search({
          ...leg.scope,
          q: params.q,
          ...(params.after !== undefined ? { after: params.after } : {}),
          limit,
        }),
      );
      if (answer === REFUSED)
        return { threads: [], next: null, coverage: 'partial', providerFallback: false };
      return refused ? { ...answer, coverage: 'partial' } : answer;
    }
    if (legs.length === 0)
      return {
        threads: [],
        next: null,
        coverage: refused ? 'partial' : 'complete',
        providerFallback: false,
      };

    let size = limit;
    let state: (leg: SearchLeg) => LegCursor;
    if (params.after === undefined) {
      state = () => (order === 'relevance' ? { fuse: true, skip: 0 } : { after: null, skip: 0 });
    } else {
      if (cursor === undefined || cursor.order !== order) throw new SearchCursorError();
      if (!legs.some((leg) => leg.key in cursor.legs)) throw new SearchCursorError();
      size = cursor.size;
      // Legs the cursor doesn't know (a workspace added since) join the next search.
      state = (leg) => cursor.legs[leg.key] ?? 'done';
    }

    const next: Record<string, LegCursor> = {};
    for (const leg of legs) next[leg.key] = state(leg);
    const fusing = legs.filter((leg) => {
      const at = state(leg);
      return at !== 'done' && 'fuse' in at;
    });
    const dated = legs.filter((leg) => {
      const at = state(leg);
      return at !== 'done' && !('fuse' in at);
    });
    // While any leg is in its fused first page, a page serves only fused rows.
    const asked = fusing.length > 0 ? fusing : dated;
    const answers = await Promise.all(
      asked.map((leg) => {
        const at = state(leg) as Exclude<LegCursor, 'done'>;
        const after = 'fuse' in at ? null : at.after;
        return failures.guard(leg, () =>
          leg.mail.search({
            ...leg.scope,
            q: params.q,
            ...(after !== null ? { after } : {}),
            // The leg's page is read again from its start, so the rows already taken count too.
            limit: 'fuse' in at ? size : Math.min(SEARCH_PAGE_MAX, limit + at.skip),
          }),
        );
      }),
    );
    let partial = refused;
    const live: { leg: SearchLeg; at: Exclude<LegCursor, 'done'>; response: SearchResponse }[] = [];
    asked.forEach((leg, i) => {
      const response = answers[i]!;
      if (response === REFUSED) {
        partial = true;
        next[leg.key] = 'done';
      } else live.push({ leg, at: state(leg) as Exclude<LegCursor, 'done'>, response });
    });

    let threads: ThreadSummary[] = [];
    if (fusing.length > 0) {
      const served = new Set<string>();
      for (const { at, response } of live)
        for (const row of response.threads.slice(0, at.skip)) served.add(row.id);
      threads = reciprocalRankFusion(live.map((l) => l.response.threads))
        .filter((row) => !served.has(row.id))
        .slice(0, limit);
      const taken = new Set(threads.map((t) => t.id));
      for (const { leg, at, response } of live) {
        const skip =
          at.skip + response.threads.slice(at.skip).filter((r) => taken.has(r.id)).length;
        next[leg.key] =
          skip < response.threads.length
            ? { fuse: true, skip }
            : response.next === null
              ? 'done'
              : { after: response.next, skip: 0 };
      }
    } else {
      const pages = live.map(({ at, response }) => response.threads.slice(at.skip));
      const merged = mergeByDate(pages);
      let cutoff: ThreadSummary | undefined;
      pages.forEach((page, i) => {
        const last = page.at(-1);
        if (
          live[i]!.response.next !== null &&
          last &&
          (!cutoff || compareThreads(last, cutoff) < 0)
        )
          cutoff = last;
      });
      for (const row of merged) {
        if (threads.length >= limit) break;
        if (cutoff && compareThreads(row, cutoff) > 0) break;
        threads.push(row);
      }
      const taken = new Set(threads.map((t) => t.id));
      live.forEach(({ leg, at, response }, i) => {
        if ('fuse' in at) return;
        const page = pages[i]!;
        const used = page.filter((row) => taken.has(row.id)).length;
        if (used < page.length) next[leg.key] = { after: at.after, skip: at.skip + used };
        else next[leg.key] = response.next === null ? 'done' : { after: response.next, skip: 0 };
      });
    }
    const more = Object.values(next).some((c) => c !== 'done');
    return {
      threads,
      next: more ? encodeCursor({ v: 2, order, size, legs: next }) : null,
      coverage:
        partial || live.some((l) => l.response.coverage === 'partial') ? 'partial' : 'complete',
      providerFallback: live.some((l) => l.response.providerFallback),
    };
  }
  return { search, failedLegs: () => failures.list() };
}

export type MergedSearch = ReturnType<typeof createMergedSearch>;
