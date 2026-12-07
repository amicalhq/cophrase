// SPDX-License-Identifier: AGPL-3.0-only

import { MAIL_ENTITIES, ThreadSummary, type Change, type ThreadState } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  createCollection,
  type ChangeMessageOrDeleteKeyMessage,
  type Collection,
  type SyncConfig,
} from '@tanstack/db';
import type { ApiClient } from '../api.ts';
import { isConnectionAware } from '../connection.ts';
import { isApiClientError } from '../errors.ts';
import { createMailApi, sourceKey, type ThreadListApi, type ThreadListSource } from './api.ts';
import { compareThreads, threadInView, type ViewContext } from './views.ts';

type ThreadId = Id<'thr'>;
type StateOf = Pick<ThreadState, 'heldSince' | 'snoozedUntil' | 'doneAt' | 'screen'>;

const EMPTY_STATE: StateOf = { heldSince: null, snoozedUntil: null, doneAt: null, screen: null };

/** Thread states with pending changes applied on read (`get`); iteration is the server's. */
class OverlayStates implements ReadonlyMap<string, StateOf> {
  readonly #base: ReadonlyMap<string, StateOf>;
  readonly #apply: (id: string, state: StateOf | undefined) => StateOf | undefined;
  constructor(
    base: ReadonlyMap<string, StateOf>,
    apply: (id: string, state: StateOf | undefined) => StateOf | undefined,
  ) {
    this.#base = base;
    this.#apply = apply;
  }
  get(id: string): StateOf | undefined {
    const state = this.#apply(id, this.#base.get(id));
    return state ? { ...EMPTY_STATE, ...state } : undefined;
  }
  has(id: string): boolean {
    return this.get(id) !== undefined;
  }
  get size(): number {
    return this.#base.size;
  }
  forEach(fn: (value: StateOf, key: string, map: ReadonlyMap<string, StateOf>) => void): void {
    for (const [key] of this.#base) {
      const value = this.get(key);
      if (value) fn(value, key, this);
    }
  }
  *entries(): MapIterator<[string, StateOf]> {
    for (const [key] of this.#base) {
      const value = this.get(key);
      if (value) yield [key, value];
    }
  }
  keys(): MapIterator<string> {
    return this.#base.keys();
  }
  *values(): MapIterator<StateOf> {
    for (const [, value] of this.entries()) yield value;
  }
  [Symbol.iterator](): MapIterator<[string, StateOf]> {
    return this.entries();
  }
}
type SyncParams = Parameters<SyncConfig<ThreadSummary, ThreadId>['sync']>[0];

export interface ThreadWindowsConfig {
  api: ApiClient;
  /** Defaults to `createMailApi(api)`; a merged list API (`createMergedThreadLists`) also fits. */
  mail?: ThreadListApi;
  /** Rows per window. Default 50. */
  windowSize?: number;
  /** Most window requests in flight. Default 4. */
  maxConcurrentLoads?: number;
  /**
   * Feed position to follow thread changes from. Windows read after this point are newer
   * than it, so replaying older changes is harmless (revision guard). The app passes the
   * position its eager mail collections reached.
   */
  initialCursor: () => Promise<string>;
  /** Labels and unified mailboxes, for deciding view membership of feed upserts. */
  viewContext: () => ViewContext | undefined;
  /** Pull the feed this often without events. Default 30000 ms; 0 disables. */
  pollIntervalMs?: number;
  /** Delay before a list re-reads its count and windows after feed changes. Default 400 ms. */
  reconcileDelayMs?: number;
  /** Feed rows remembered for threads that are not loaded. Default 2000. */
  recentLimit?: number;
  /** Pending local changes (the triage outbox) shown over server rows. */
  overlay?: ThreadOverlay;
}

/**
 * Optimistic changes over the rows the server sends. Every row is shown as `apply(row)`; lists
 * place it by that version, so a pending archive hides a thread however often the feed updates
 * it. Call `ThreadWindows.overlayChanged` when the overlay changes for some threads.
 */
export interface ThreadOverlay {
  apply(thread: ThreadSummary): ThreadSummary;
  /** Pending changes to a thread's state (done, snooze), for views that read it. */
  applyState?<S extends Pick<ThreadState, 'snoozedUntil' | 'doneAt'>>(
    threadId: ThreadId,
    state: S | undefined,
  ): S | undefined;
  /** Identifies unanswered commands; see `TriageOutbox.unsentKey`. */
  unsentKey?(): string;
  /** A command is in flight (the server may be applying it now). */
  sending?(): boolean;
  /** Overlaid threads the server has not applied yet; counts read now still include them. */
  unsent(): Iterable<{ base: ThreadSummary; effective: ThreadSummary }>;
}

export type ThreadListStatus = 'loading' | 'ready' | 'error';

export interface ThreadListSnapshot {
  /** Rows in the list, from the count endpoint and local accounting; undefined before the first count. */
  total: number | undefined;
  unread: number | undefined;
  status: ThreadListStatus;
  error: unknown;
  /** Bumps on every change to rows or windows; for `useSyncExternalStore`. */
  version: number;
}

/** A consumer's interest in a range of rows. Rows outside every lease are evicted. */
export interface ThreadListLease {
  /** Rows `[start, end)` are wanted (the visible range plus overscan). */
  setRange(start: number, end: number): void;
  release(): void;
}

export interface ThreadWindowInfo {
  start: number;
  length: number;
  status: 'loading' | 'ready' | 'error';
  leases: number;
}

export interface ThreadList {
  readonly source: ThreadListSource;
  getSnapshot(): ThreadListSnapshot;
  subscribe(listener: () => void): () => void;
  /** The row at `index`, if its window is loaded. */
  rowAt(index: number): ThreadSummary | undefined;
  /** Index of a loaded thread, or undefined when it is not in a loaded window. */
  indexOf(threadId: ThreadId): number | undefined;
  lease(): ThreadListLease;
  /** Index of any thread in the list, asking the server when it is not loaded. */
  locate(threadId: ThreadId): Promise<number | null>;
  /** Re-read the count and every mounted window. */
  refresh(): Promise<void>;
  windows(): ThreadWindowInfo[];
}

export interface ThreadWindowsStats {
  windowLoads: number;
  anchorLookups: number;
  evictedRows: number;
  feedReads: number;
  appliedChanges: number;
  insertedAtTop: number;
  reconciles: number;
}

export interface ThreadWindows {
  /** Every loaded thread summary (rows of mounted windows and retained threads). */
  readonly collection: Collection<ThreadSummary, ThreadId>;
  list(source: ThreadListSource): ThreadList;
  /** Keep a thread's row loaded and live (e.g. while it is open in the reader). */
  retain(thread: ThreadSummary): () => void;
  /** A loaded row, as shown (pending changes applied). */
  get(threadId: ThreadId): ThreadSummary | undefined;
  /** The server's version of a loaded or recently fed row (no pending changes applied). */
  base(threadId: ThreadId): ThreadSummary | undefined;
  /** Labels or unified mailboxes changed: rebuild every list. */
  invalidate(): void;
  /**
   * Something besides thread rows changed membership (thread states, the check-in hold):
   * every mounted list re-reads its count and windows soon (debounced).
   */
  reconcile(): void;
  /** Pull thread changes from the feed now. */
  pull(): Promise<void>;
  /**
   * The overlay changes for these threads when `change` runs (rows as the caller knows them;
   * newer loaded or fed rows win). Lists move the threads from how they were shown before to
   * how they are shown after.
   */
  overlayChanged(threads: readonly ThreadSummary[], change: () => void): void;
  /** The view context lists judge membership by, with pending thread-state changes applied. */
  viewContext(): ViewContext | undefined;
  /** How far the thread feed has been read (a change-log seq), once known. */
  feedCursor(): string | undefined;
  /** Called after each feed page is applied. */
  subscribeFeed(listener: () => void): () => void;
  stats(): ThreadWindowsStats & { loadedRows: number };
  dispose(): void;
}

interface StoredRow {
  /** As shown: `base` with the overlay applied. */
  row: ThreadSummary;
  /** As the server sent it. */
  base: ThreadSummary;
  revision: number;
  refs: number;
}

interface Win {
  uid: number;
  start: number;
  /** Requested size while loading; `ids.length` once ready. */
  size: number;
  ids: ThreadId[];
  next: string | null;
  status: 'loading' | 'ready' | 'error';
  leases: Set<LeaseImpl>;
  /** Bumped whenever a load result for this window must be ignored. */
  gen: number;
  /** Keep the current ids on screen while a refetch is in flight. */
  refetching: boolean;
  failedAt: number;
}

interface LeaseImpl extends ThreadListLease {
  range: [number, number] | undefined;
}

const RETRY_AFTER_ERROR_MS = 2000;

/**
 * Thread lists as on-demand sort-key windows over `GET /v1/mail/threads`.
 *
 * Each list (view + mailbox) holds windows of consecutive rows. Consumers lease a row
 * range; windows outside every lease are dropped and their rows evicted from the
 * collection once nothing references them (adapter-owned eviction, reference-counted per
 * window). A window starts at row 0, right after a loaded neighbour (its `next` cursor), or
 * at an anchor cursor looked up for its index; never at an offset.
 *
 * Feed `thread` upserts update loaded rows, leave or enter loaded windows, and insert at
 * the top when they sort before the first loaded row. Anything the client cannot place
 * exactly schedules a reconcile: a fresh count and a refetch of the mounted windows.
 */
export function createThreadWindows(config: ThreadWindowsConfig): ThreadWindows {
  const { api } = config;
  const mail: ThreadListApi = config.mail ?? createMailApi(api);
  const W = config.windowSize ?? 50;
  const maxLoads = config.maxConcurrentLoads ?? 4;
  const pollIntervalMs = config.pollIntervalMs ?? 30_000;
  const reconcileDelayMs = config.reconcileDelayMs ?? 400;
  const recentLimit = config.recentLimit ?? 2000;
  const overlay = config.overlay;
  const shown = (row: ThreadSummary) => (overlay ? overlay.apply(row) : row);
  /** The view context with pending thread-state changes applied (`frozen` pins some ids). */
  const shownContext = (
    frozen?: ReadonlyMap<string, StateOf | undefined>,
  ): ViewContext | undefined => {
    const context = config.viewContext();
    if (!context?.hold || !overlay?.applyState) return context;
    return {
      ...context,
      hold: {
        ...context.hold,
        states: new OverlayStates(context.hold.states, (id, state) =>
          frozen?.has(id) ? frozen.get(id) : overlay.applyState!(id as ThreadId, state),
        ),
      },
    };
  };

  const counters: ThreadWindowsStats = {
    windowLoads: 0,
    anchorLookups: 0,
    evictedRows: 0,
    feedReads: 0,
    appliedChanges: 0,
    insertedAtTop: 0,
    reconciles: 0,
  };

  // ---- Row store and the TanStack DB collection ---------------------------------------

  let sync: SyncParams | undefined;
  let flushScheduled = false;
  const pending: ChangeMessageOrDeleteKeyMessage<ThreadSummary, ThreadId>[] = [];
  const collection = createCollection<ThreadSummary, ThreadId>({
    id: 'mail-threads',
    getKey: (thread) => thread.id,
    // Rows are evicted by the adapter; the collection itself must never be collected.
    gcTime: 0,
    startSync: true,
    sync: {
      rowUpdateMode: 'full',
      sync: (params) => {
        sync = params;
        params.markReady();
        flushWrites();
        return () => {
          sync = undefined;
        };
      },
    },
  });

  const rows = new Map<ThreadId, StoredRow>();
  /** Latest known version of threads that are not loaded (feed upserts, evicted rows). */
  const recent = new Map<ThreadId, { row: ThreadSummary; revision: number }>();

  function remember(row: ThreadSummary) {
    recent.delete(row.id);
    recent.set(row.id, { row, revision: row.revision });
    if (recent.size > recentLimit) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  }

  function flushWrites() {
    flushScheduled = false;
    if (!sync || pending.length === 0) return;
    const batch = pending.splice(0);
    sync.begin();
    for (const message of batch) sync.write(message);
    void sync.commit();
  }
  function queueWrite(message: ChangeMessageOrDeleteKeyMessage<ThreadSummary, ThreadId>) {
    pending.push(message);
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flushWrites);
    }
  }

  /** Store a fetched or fed row (newer revisions only). Returns the current row. */
  function upsertRow(row: ThreadSummary): ThreadSummary {
    const stored = rows.get(row.id);
    if (stored) {
      if (row.revision > stored.revision) {
        stored.base = row;
        stored.row = shown(row);
        stored.revision = row.revision;
        queueWrite({ type: 'update', value: stored.row });
      }
      return stored.row;
    }
    const known = recent.get(row.id);
    const latest = known && known.revision > row.revision ? known.row : row;
    const effective = shown(latest);
    rows.set(row.id, { row: effective, base: latest, revision: latest.revision, refs: 0 });
    queueWrite({ type: 'insert', value: effective });
    return effective;
  }

  function ref(id: ThreadId) {
    const stored = rows.get(id);
    if (stored) stored.refs++;
  }

  function unref(id: ThreadId) {
    const stored = rows.get(id);
    if (!stored) return;
    stored.refs--;
    if (stored.refs <= 0) {
      rows.delete(id);
      remember(stored.base);
      counters.evictedRows++;
      queueWrite({ type: 'delete', key: id });
    }
  }

  // ---- Lists and windows ---------------------------------------------------------------

  const lists = new Map<string, ListImpl>();
  let uid = 0;
  let activeLoads = 0;
  const loadQueue: (() => Promise<void>)[] = [];

  function runLoad(task: () => Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      loadQueue.push(() => task().finally(resolve));
      pumpLoads();
    });
  }
  function pumpLoads() {
    while (activeLoads < maxLoads && loadQueue.length > 0) {
      const task = loadQueue.shift()!;
      activeLoads++;
      void task().finally(() => {
        activeLoads--;
        pumpLoads();
      });
    }
  }

  class ListImpl implements ThreadList {
    readonly source: ThreadListSource;
    readonly #key: string;
    #windows: Win[] = [];
    readonly #leases = new Set<LeaseImpl>();
    readonly #listeners = new Set<() => void>();
    #snapshot: ThreadListSnapshot = {
      total: undefined,
      unread: undefined,
      status: 'loading',
      error: undefined,
      version: 0,
    };
    #countGen = 0;
    #countLoaded = false;
    #notifyScheduled = false;
    /** Known `after` cursors by row index (0 → start of list). Cleared on any shift. */
    #cursors = new Map<number, string | null>();
    #reconcileTimer: ReturnType<typeof setTimeout> | undefined;
    #disposed = false;

    constructor(source: ThreadListSource) {
      this.source = source;
      this.#key = sourceKey(source);
    }

    get active(): boolean {
      return this.#leases.size > 0 || this.#windows.length > 0;
    }

    getSnapshot = (): ThreadListSnapshot => this.#snapshot;

    subscribe = (listener: () => void): (() => void) => {
      this.#listeners.add(listener);
      return () => this.#listeners.delete(listener);
    };

    #set(patch: Partial<ThreadListSnapshot>) {
      this.#snapshot = { ...this.#snapshot, ...patch, version: this.#snapshot.version + 1 };
      this.#scheduleNotify();
    }

    touch() {
      this.#set({});
    }

    #scheduleNotify() {
      if (this.#notifyScheduled) return;
      this.#notifyScheduled = true;
      queueMicrotask(() => {
        this.#notifyScheduled = false;
        for (const listener of this.#listeners) listener();
      });
    }

    #updateStatus() {
      const first = this.#windows[0];
      const total = this.#snapshot.total;
      let status: ThreadListStatus = 'ready';
      let error: unknown = undefined;
      if (!this.#countLoaded) {
        status = this.#snapshot.status === 'error' ? 'error' : 'loading';
        // A failed count keeps its error, so the list can say why.
        if (status === 'error') error = this.#snapshot.error;
      } else if (total !== undefined && total > 0 && first?.start === 0) {
        if (first.status === 'loading' && !first.refetching) status = 'loading';
        if (first.status === 'error') {
          status = 'error';
          error = this.#snapshot.error;
        }
      }
      if (status !== this.#snapshot.status || error !== this.#snapshot.error)
        this.#set({ status, error });
      else this.#set({});
    }

    // -- lookup

    #windowAt(index: number): Win | undefined {
      const windows = this.#windows;
      let lo = 0;
      let hi = windows.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const w = windows[mid]!;
        const end = w.start + this.#span(w);
        if (index < w.start) hi = mid - 1;
        else if (index >= end) lo = mid + 1;
        else return w;
      }
      return undefined;
    }

    #span(w: Win): number {
      return w.status === 'ready' || w.refetching ? w.ids.length : w.size;
    }

    rowAt(index: number): ThreadSummary | undefined {
      const w = this.#windowAt(index);
      if (!w) return undefined;
      const id = w.ids[index - w.start];
      return id === undefined ? undefined : rows.get(id)?.row;
    }

    indexOf(threadId: ThreadId): number | undefined {
      for (const w of this.#windows) {
        const i = w.ids.indexOf(threadId);
        if (i >= 0) return w.start + i;
      }
      return undefined;
    }

    windows(): ThreadWindowInfo[] {
      return this.#windows.map((w) => ({
        start: w.start,
        length: this.#span(w),
        status: w.status,
        leases: w.leases.size,
      }));
    }

    async locate(threadId: ThreadId): Promise<number | null> {
      const local = this.indexOf(threadId);
      if (local !== undefined) return local;
      return mail.threads.position(this.source, threadId);
    }

    // -- leases

    lease(): ThreadListLease {
      const lease: LeaseImpl = {
        range: undefined,
        setRange: (start, end) => {
          const a = Math.max(0, Math.floor(start / W) * W);
          const b = Math.max(a, Math.ceil(end / W) * W);
          if (lease.range && lease.range[0] === a && lease.range[1] === b) return;
          lease.range = [a, b];
          this.#reconcileWindows();
        },
        release: () => {
          if (!this.#leases.delete(lease)) return;
          lease.range = undefined;
          this.#reconcileWindows();
          // An inactive list ignores the feed, so its count goes stale: the next lease
          // re-reads it (the old total stays on screen until then).
          if (this.#leases.size === 0) {
            this.#countGen++;
            this.#countLoaded = false;
            this.#cursors.clear();
          }
        },
      };
      this.#leases.add(lease);
      if (!this.#countLoaded) void this.#loadCount();
      return lease;
    }

    /** Hold windows that intersect a lease, drop the others, create windows for gaps. */
    #reconcileWindows() {
      if (this.#disposed) return;
      const total = this.#snapshot.total;
      const ranges: [number, number, LeaseImpl][] = [];
      for (const lease of this.#leases) {
        if (!lease.range) continue;
        const a = lease.range[0];
        const b = total !== undefined ? Math.min(lease.range[1], total) : lease.range[1];
        if (b > a) ranges.push([a, b, lease]);
      }

      const kept: Win[] = [];
      for (const w of this.#windows) {
        w.leases.clear();
        const end = w.start + Math.max(this.#span(w), 1);
        for (const [a, b, lease] of ranges) if (w.start < b && end > a) w.leases.add(lease);
        if (w.leases.size > 0) kept.push(w);
        else this.#drop(w);
      }
      this.#windows = kept;

      // Before the first count the length is unknown; windows load anyway so the first
      // paint does not wait for the count, and a short window marks the end.
      for (const [a, b, lease] of ranges) this.#fill(a, b, lease);
      this.#updateStatus();
    }

    #fill(a: number, b: number, lease: LeaseImpl) {
      let cursor = a;
      while (cursor < b) {
        const existing = this.#windowAt(cursor);
        if (existing) {
          existing.leases.add(lease);
          if (existing.status === 'error' && Date.now() - existing.failedAt > RETRY_AFTER_ERROR_MS)
            void this.#load(existing);
          cursor = existing.start + Math.max(this.#span(existing), 1);
          continue;
        }
        const nextStart = this.#windows.find((w) => w.start > cursor)?.start ?? Infinity;
        const size = Math.min(W - (cursor % W), nextStart - cursor, b - cursor);
        const w: Win = {
          uid: ++uid,
          start: cursor,
          size: Math.max(1, size),
          ids: [],
          next: null,
          status: 'loading',
          leases: new Set([lease]),
          gen: 0,
          refetching: false,
          failedAt: 0,
        };
        this.#insertWindow(w);
        void this.#load(w);
        cursor += w.size;
      }
    }

    #insertWindow(w: Win) {
      const i = this.#windows.findIndex((x) => x.start > w.start);
      if (i < 0) this.#windows.push(w);
      else this.#windows.splice(i, 0, w);
    }

    #drop(w: Win) {
      w.gen++;
      for (const id of w.ids) unref(id);
      w.ids = [];
    }

    // -- loading

    async #cursorFor(w: Win, gen: number): Promise<string | null | undefined> {
      if (w.start === 0) return undefined;
      const prev = this.#windows.find(
        (x) => x.status === 'ready' && !x.refetching && x.start + x.ids.length === w.start,
      );
      if (prev && prev.next !== null) return prev.next;
      const cached = this.#cursors.get(w.start);
      if (cached !== undefined) return cached;
      counters.anchorLookups++;
      const anchored = await mail.threads.anchor(this.source, w.start, {
        cancelled: () => w.gen !== gen || this.#disposed,
      });
      return anchored;
    }

    #load(w: Win): Promise<void> {
      const gen = ++w.gen;
      if (!w.refetching) w.status = 'loading';
      return runLoad(async () => {
        if (w.gen !== gen || this.#disposed) return;
        try {
          const cursor = await this.#cursorFor(w, gen);
          if (w.gen !== gen) return;
          if (cursor === null) {
            // The anchor lies beyond the end of the list.
            this.#applyWindow(w, [], null);
            return;
          }
          counters.windowLoads++;
          const page = await mail.threads.list({
            ...this.source,
            ...(cursor !== undefined ? { after: cursor } : {}),
            limit: w.size,
          });
          if (w.gen !== gen) return;
          this.#applyWindow(w, page.threads, page.next);
        } catch (error) {
          if (w.gen !== gen) return;
          w.status = 'error';
          w.refetching = false;
          w.failedAt = Date.now();
          this.#snapshot = { ...this.#snapshot, error };
          this.#updateStatus();
        }
      });
    }

    #applyWindow(w: Win, threads: readonly ThreadSummary[], next: string | null) {
      // Boundary ties may repeat rows of the previous window; keep the first occurrence.
      const prev = this.#windows.find((x) => x !== w && x.start + x.ids.length === w.start);
      const seen = new Set(prev?.ids.slice(-W) ?? []);
      const ids: ThreadId[] = [];
      const context = overlay ? shownContext() : undefined;
      for (const thread of threads) {
        if (seen.has(thread.id)) continue;
        seen.add(thread.id);
        // A pending change the server has not applied yet may take the thread out of this list.
        if (context && threadInView(shown(thread), this.source, context) === false) continue;
        upsertRow(thread);
        ref(thread.id);
        ids.push(thread.id);
      }
      for (const id of w.ids) unref(id);
      w.ids = ids;
      w.next = next;
      w.status = 'ready';
      w.refetching = false;
      this.#cursors.set(w.start + ids.length, next);

      const total = this.#snapshot.total;
      if (ids.length < w.size && next === null) {
        // The list ends here.
        const end = w.start + ids.length;
        if (total === undefined || total !== end)
          this.#snapshot = { ...this.#snapshot, total: end };
        for (const later of this.#windows.filter((x) => x.start >= end && x !== w)) {
          this.#drop(later);
        }
        this.#windows = this.#windows.filter((x) => x.start < end || x === w);
      }
      this.#updateStatus();
      // A lease may now reach rows that no window covers (gaps after short windows).
      if ([...w.leases].some((l) => l.range && l.range[1] > w.start + ids.length))
        queueMicrotask(() => this.#reconcileWindows());
    }

    async #loadCount() {
      const gen = ++this.#countGen;
      try {
        // A command that reaches the server during the read may or may not be in the count, so
        // re-read until no command was in flight around it (a few tries).
        let key = overlay?.unsentKey?.();
        let count = await mail.threads.count(this.source);
        for (let attempt = 0; overlay?.unsentKey && attempt < 3; attempt++) {
          if (overlay.unsentKey() === key && !overlay.sending?.()) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
          if (gen !== this.#countGen || this.#disposed) return;
          key = overlay.unsentKey();
          count = await mail.threads.count(this.source);
        }
        if (gen !== this.#countGen || this.#disposed) return;
        const delta = this.#unsentDelta();
        const wasLoaded = this.#countLoaded;
        this.#countLoaded = true;
        this.#snapshot = {
          ...this.#snapshot,
          total: Math.max(0, count.total - delta.total),
          unread: Math.max(0, count.unread - delta.unread),
          ...(this.#snapshot.status === 'error' ? { status: 'loading' as const } : {}),
        };
        if (!wasLoaded) this.#reconcileWindows();
        else this.#updateStatus();
      } catch (error) {
        if (gen !== this.#countGen) return;
        if (!this.#countLoaded) {
          this.#set({ status: 'error', error });
          setTimeout(() => {
            if (this.#leases.size > 0 && !this.#countLoaded) void this.#loadCount();
          }, RETRY_AFTER_ERROR_MS);
        }
      }
    }

    /** Rows the server still counts in this list but the overlay hides (minus ones it adds). */
    #unsentDelta(): { total: number; unread: number } {
      const delta = { total: 0, unread: 0 };
      if (!overlay) return delta;
      const raw = config.viewContext();
      const context = shownContext();
      if (!raw || !context) return delta;
      const seen = new Set<ThreadId>();
      for (const { base, effective } of overlay.unsent()) {
        if (seen.has(base.id)) continue;
        seen.add(base.id);
        const before = threadInView(base, this.source, raw);
        const after = threadInView(effective, this.source, context);
        if (before === undefined || after === undefined) continue;
        delta.total += Number(before) - Number(after);
        delta.unread +=
          Number(before && base.unreadCount > 0) - Number(after && effective.unreadCount > 0);
      }
      return delta;
    }

    // -- refresh and reconcile

    scheduleReconcile() {
      if (!this.active || this.#reconcileTimer) return;
      this.#reconcileTimer = setTimeout(() => {
        this.#reconcileTimer = undefined;
        void this.refresh();
      }, reconcileDelayMs);
    }

    async refresh(): Promise<void> {
      counters.reconciles++;
      this.#cursors.clear();
      await this.#loadCount();
      // Refetch in order so each window can start from its fresh neighbour's cursor.
      const windows = [...this.#windows].sort((a, b) => a.start - b.start);
      for (const w of windows) {
        if (!this.#windows.includes(w)) continue;
        w.refetching = w.status === 'ready';
        if (w.refetching) w.size = Math.max(1, w.ids.length);
        await this.#load(w);
      }
      // Windows keep their starts; leased rows they no longer cover (after a shift) refill.
      this.#reconcileWindows();
    }

    /** Throw everything away (labels or unified mailboxes changed) and reload on demand. */
    reset() {
      for (const w of this.#windows) this.#drop(w);
      this.#windows = [];
      this.#cursors.clear();
      this.#countLoaded = false;
      this.#snapshot = { ...this.#snapshot, total: undefined, unread: undefined };
      this.#set({ status: 'loading' });
      if (this.#leases.size > 0) void this.#loadCount();
    }

    // -- feed

    #shift(fromIndex: number, delta: number, except?: Win) {
      this.#cursors.clear();
      for (const w of this.#windows) if (w !== except && w.start >= fromIndex) w.start += delta;
    }

    #removeAt(w: Win, i: number) {
      const [id] = w.ids.splice(i, 1);
      if (id !== undefined) unref(id);
      this.#shift(w.start + i + 1, -1, w);
      if (this.#snapshot.total !== undefined)
        this.#snapshot = { ...this.#snapshot, total: Math.max(0, this.#snapshot.total - 1) };
    }

    /**
     * Insert a thread into a loaded window by sort order, if the position is known.
     * Returns the list index it was inserted at.
     */
    #place(row: ThreadSummary, isNew: boolean): number | undefined {
      const first = this.#windows[0];
      let target: { w: Win; i: number } | undefined;
      if (first && first.start === 0 && first.status === 'ready') {
        const top = first.ids[0] !== undefined ? rows.get(first.ids[0])?.row : undefined;
        if (!top || compareThreads(row, top) <= 0) target = { w: first, i: 0 };
      }
      if (!target && !first && this.#countLoaded && this.#snapshot.total === 0) {
        // The list was empty: the thread is its only row.
        const w: Win = {
          uid: ++uid,
          start: 0,
          size: W,
          ids: [],
          next: null,
          status: 'ready',
          leases: new Set([...this.#leases].filter((l) => l.range && l.range[0] === 0)),
          gen: 0,
          refetching: false,
          failedAt: 0,
        };
        this.#windows = [w];
        target = { w, i: 0 };
      }
      if (!target) {
        for (const w of this.#windows) {
          if (w.status !== 'ready' || w.ids.length < 2) continue;
          const firstRow = rows.get(w.ids[0]!)?.row;
          const lastRow = rows.get(w.ids.at(-1)!)?.row;
          if (!firstRow || !lastRow) continue;
          if (compareThreads(row, firstRow) > 0 && compareThreads(row, lastRow) < 0) {
            let i = 1;
            while (i < w.ids.length && compareThreads(row, rows.get(w.ids[i]!)!.row) > 0) i++;
            target = { w, i };
            break;
          }
        }
      }
      if (!target) return undefined;
      const { w, i } = target;
      upsertRow(row);
      ref(row.id);
      w.ids.splice(i, 0, row.id);
      this.#shift(w.start + i, 1, w);
      if (isNew && this.#snapshot.total !== undefined)
        this.#snapshot = { ...this.#snapshot, total: this.#snapshot.total + 1 };
      if (w.start === 0 && i === 0) counters.insertedAtTop++;
      return w.start + i;
    }

    /** The list's unread count follows an overlay change (feed changes re-read it). */
    adjustUnread(
      previous: ThreadSummary,
      row: ThreadSummary,
      previousContext: ViewContext | undefined,
      context: ViewContext | undefined,
    ) {
      if (!this.active || this.#snapshot.unread === undefined || !context || !previousContext)
        return;
      const was = threadInView(previous, this.source, previousContext);
      const is = threadInView(row, this.source, context);
      if (was === undefined || is === undefined) return;
      const delta = Number(is && row.unreadCount > 0) - Number(was && previous.unreadCount > 0);
      if (delta !== 0) this.#set({ unread: Math.max(0, this.#snapshot.unread + delta) });
    }

    /** Apply one thread upsert or delete to this list. */
    applyChange(
      id: ThreadId,
      row: ThreadSummary | undefined,
      previous: ThreadSummary | undefined,
      context: ViewContext | undefined,
      /** The context `previous` was shown in, when the change also moved thread state. */
      previousContext: ViewContext | undefined = context,
    ) {
      if (!this.active) return;
      // Without labels and mailboxes the client cannot judge membership: ask the server.
      if (row && !context) {
        this.scheduleReconcile();
        return;
      }
      let w: Win | undefined;
      let i = -1;
      for (const candidate of this.#windows) {
        i = candidate.ids.indexOf(id);
        if (i >= 0) {
          w = candidate;
          break;
        }
      }
      const inView = row && context ? threadInView(row, this.source, context) : false;
      if (row && inView === undefined) {
        this.scheduleReconcile();
        return;
      }
      const wasIn =
        w !== undefined
          ? true
          : previous && context
            ? threadInView(previous, this.source, previousContext ?? context)
            : undefined;

      if (w && !inView) {
        this.#removeAt(w, i);
        this.touch();
        return;
      }
      if (w && row && inView) {
        const index = w.start + i;
        const before = index > 0 ? this.rowAt(index - 1) : undefined;
        const after = this.rowAt(index + 1);
        // Without a loaded row above, only an unchanged sort key proves the position.
        const ordered =
          (before
            ? compareThreads(before, row) < 0
            : index === 0 || previous?.sortAt === row.sortAt) &&
          (!after || compareThreads(row, after) < 0);
        if (ordered) {
          this.touch();
          return;
        }
        // Moved (a new message): take it out and put it where it now sorts.
        this.#removeAt(w, i);
        if (this.#place(row, true) === undefined) {
          if (this.#snapshot.total !== undefined)
            this.#snapshot = { ...this.#snapshot, total: this.#snapshot.total + 1 };
          this.scheduleReconcile();
        }
        this.touch();
        return;
      }
      if (!w && row && inView) {
        const isNew = wasIn !== true;
        const at = this.#place(row, isNew);
        const placed = at !== undefined;
        if (!placed && isNew && this.#snapshot.total !== undefined)
          this.#snapshot = { ...this.#snapshot, total: this.#snapshot.total + 1 };
        // A move from a row outside the loaded windows: windows after the insertion were
        // shifted by one, but the old row's removal (somewhere unloaded) is not accounted for.
        const movedFromGap = wasIn === true && placed && this.#windows.some((x) => x.start > at);
        // Without the previous version we cannot tell a move from an arrival.
        if (wasIn === undefined || (!placed && isNew) || movedFromGap) this.scheduleReconcile();
        this.touch();
        return;
      }
      if (!w && !row) {
        // A delete for a thread outside the loaded windows may still shift indices.
        this.scheduleReconcile();
      }
      if (!w && row && !inView && wasIn !== false) this.scheduleReconcile();
    }

    dispose() {
      this.#disposed = true;
      if (this.#reconcileTimer) clearTimeout(this.#reconcileTimer);
      for (const w of this.#windows) this.#drop(w);
      this.#windows = [];
      lists.delete(this.#key);
    }
  }

  // ---- Feed follower ----------------------------------------------------------------------

  let cursor: string | undefined;
  let stopped = false;
  let busy: Promise<void> | undefined;
  let again = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const feedListeners = new Set<() => void>();

  function applyChanges(changes: readonly Change[]) {
    const context = shownContext();
    for (const change of changes) {
      if (change.entity !== MAIL_ENTITIES.thread) continue;
      const id = change.entityId as ThreadId;
      const stored = rows.get(id);
      const known = stored?.revision ?? recent.get(id)?.revision;
      if (known !== undefined && change.revision <= known && change.op === 'upsert') continue;
      const known2 = recent.get(id)?.row;
      const previous = stored?.row ?? (known2 ? shown(known2) : undefined);
      counters.appliedChanges++;
      if (change.op === 'delete') {
        recent.delete(id);
        for (const list of lists.values()) list.applyChange(id, undefined, previous, context);
        continue;
      }
      const parsed = ThreadSummary.safeParse(change.data);
      if (!parsed.success) continue;
      const row = parsed.data;
      if (stored) upsertRow(row);
      else remember(row);
      const effective = stored ? stored.row : shown(row);
      for (const list of lists.values()) list.applyChange(id, effective, previous, context);
    }
  }

  function overlayChanged(threads: readonly ThreadSummary[], change: () => void) {
    const latest = (thread: ThreadSummary) => {
      const stored = rows.get(thread.id);
      if (stored) return stored.base;
      const known = recent.get(thread.id)?.row;
      return known && known.revision >= thread.revision ? known : thread;
    };
    const before = threads.map((thread) => shown(latest(thread)));
    const raw = config.viewContext()?.hold?.states;
    const statesBefore = new Map<string, StateOf | undefined>();
    if (raw && overlay?.applyState)
      for (const thread of threads)
        statesBefore.set(thread.id, overlay.applyState(thread.id, raw.get(thread.id)));
    const previousContext = shownContext(statesBefore);
    change();
    const context = shownContext();
    let removedMany = 0;
    for (const [i, thread] of threads.entries()) {
      const id = thread.id;
      const stored = rows.get(id);
      const base = latest(thread);
      const previous = stored?.row ?? before[i]!;
      const effective = shown(base);
      if (stored) {
        stored.row = effective;
        queueWrite({ type: 'update', value: effective });
      }
      for (const list of lists.values()) {
        const before = list.indexOf(id);
        list.adjustUnread(previous, effective, previousContext, context);
        list.applyChange(id, effective, previous, context, previousContext);
        if (before !== undefined && list.indexOf(id) === undefined) removedMany++;
      }
    }
    // Many rows left loaded windows at once: re-read so the gaps refill from the server.
    if (removedMany > 1) for (const list of lists.values()) list.scheduleReconcile();
  }

  async function pullOnce() {
    if (cursor === undefined) cursor = await config.initialCursor();
    for (;;) {
      if (stopped) return;
      let page;
      try {
        page = await api.changes.read({ cursor, entity: MAIL_ENTITIES.thread, limit: 500 });
      } catch (error) {
        if (isApiClientError(error, 'cursor_expired')) {
          // Changes were missed: start from the present and re-read every mounted window.
          cursor = await config.initialCursor();
          mail.invalidate?.();
          for (const list of lists.values()) if (list.active) void list.refresh();
          continue;
        }
        throw error;
      }
      counters.feedReads++;
      // Rows read ahead (merged lists) may predate these changes.
      if (page.changes.length > 0) mail.invalidate?.();
      applyChanges(page.changes);
      cursor = page.cursor;
      for (const listener of feedListeners) listener();
      if (!page.hasMore) return;
    }
  }

  function pull(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (busy) {
      again = true;
      return busy;
    }
    busy = (async () => {
      try {
        do {
          again = false;
          await pullOnce();
        } while (again && !stopped);
      } catch {
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void pull();
        }, RETRY_AFTER_ERROR_MS);
      }
    })().finally(() => {
      busy = undefined;
    });
    return busy;
  }

  const unsubscribe = api.transport.subscribe((event) => {
    if (event.type === 'changes') void pull();
    else if (event.type === 'scopes_revoked' || event.type === 'scopes_granted') {
      mail.invalidate?.();
      for (const list of lists.values()) list.reset();
    }
  });
  const transport = api.transport;
  const unsubscribeConnection = isConnectionAware(transport)
    ? transport.onConnection((state) => {
        if (state === 'open') void pull();
      })
    : () => {};
  const poll = pollIntervalMs > 0 ? setInterval(() => void pull(), pollIntervalMs) : undefined;
  void pull();

  return {
    collection,
    list(source) {
      const key = sourceKey(source);
      let list = lists.get(key);
      if (!list) {
        list = new ListImpl(source);
        lists.set(key, list);
      }
      return list;
    },
    retain(thread) {
      upsertRow(thread);
      ref(thread.id);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        unref(thread.id);
      };
    },
    get(threadId) {
      return rows.get(threadId)?.row;
    },
    base(threadId) {
      return rows.get(threadId)?.base ?? recent.get(threadId)?.row;
    },
    invalidate() {
      mail.invalidate?.();
      for (const list of lists.values()) list.reset();
    },
    reconcile() {
      mail.invalidate?.();
      for (const list of lists.values()) if (list.active) list.scheduleReconcile();
    },
    pull,
    overlayChanged,
    viewContext: () => shownContext(),
    feedCursor: () => cursor,
    subscribeFeed(listener) {
      feedListeners.add(listener);
      return () => feedListeners.delete(listener);
    },
    stats() {
      return { ...counters, loadedRows: rows.size };
    },
    dispose() {
      stopped = true;
      unsubscribe();
      unsubscribeConnection();
      if (poll) clearInterval(poll);
      if (retryTimer) clearTimeout(retryTimer);
      for (const list of [...lists.values()]) list.dispose();
    },
  };
}
