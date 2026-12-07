// SPDX-License-Identifier: AGPL-3.0-only

// The client's ordered outbox for triage commands and the optimistic overlay built from it.
//
// Commands leave first in, first out, one in flight; a transport failure retries with the same
// command id (the server answers repeats from its stored result). Each pending command is an
// overlay over thread summaries: list reads pass every row through `apply`, so feed changes are
// never held back; the overlay re-applies on top of whatever the feed delivers. An entry drops
// once the thread feed has read up to the command's response `seq` (the confirmed rows then show
// the same thing), on rejection, or on a write failure notification. Threads the server skipped
// leave the entry at once, which reverts them.
import {
  HTTP_STATUS,
  MAIL_COMMANDS,
  TriageResult,
  type ApiError,
  type ThreadSummary,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { ApiClientError, isApiClientError } from '../errors.ts';

type ThreadId = Id<'thr'>;

export type OutboxPayload = { threadIds?: readonly ThreadId[] } & Record<string, unknown>;

export interface OutboxCommand {
  /** Generated when omitted. */
  id?: Id<'cmd'>;
  type: string;
  payload: OutboxPayload;
  /** Threads the overlay changes, as they were when the command was created. */
  targets: readonly ThreadSummary[];
  /** The thread as it will be once the command applies. */
  patch: (thread: ThreadSummary) => ThreadSummary;
  /** The thread's state (done, snooze) once it applies; omitted when untouched. */
  statePatch?: (threadId: ThreadId, state: OverlayThreadState) => OverlayThreadState;
}

/** The per-user thread state fields the overlay can change. */
export interface OverlayThreadState {
  snoozedUntil: string | null;
  doneAt: string | null;
}

export type OutboxEntryState = 'queued' | 'sending' | 'applied';

export interface OutboxEntry {
  readonly id: Id<'cmd'>;
  readonly type: string;
  readonly payload: OutboxPayload;
  readonly state: OutboxEntryState;
  /** Threads still overlaid (skipped ones leave). */
  readonly threadIds: ReadonlySet<ThreadId>;
  /** Every target as it was when queued. */
  readonly targets: ReadonlyMap<ThreadId, ThreadSummary>;
}

export type OutboxOutcome =
  | { status: 'applied'; result: TriageResult }
  | { status: 'rejected'; error: ApiError }
  | { status: 'failed' };

export interface FeedProgress {
  /** The thread feed's position (a change-log seq), once it has one. */
  cursor(): string | undefined;
  /** Called whenever the position advances. */
  subscribe(listener: () => void): () => void;
  /** Read the feed now. */
  pull(): Promise<void>;
}

export interface TriageOutboxConfig {
  api: ApiClient;
  feed: FeedProgress;
  /**
   * The overlay is about to change for these threads (as known when queued): call `change` to
   * apply it, so the caller can compare how each thread was shown before and after.
   */
  onOverlayChange?: (threads: readonly ThreadSummary[], change: () => void) => void;
  /** The server skipped some targets; they were reverted. */
  onSkipped?: (entry: OutboxEntry, skipped: TriageResult['skipped']) => void;
  /** The server rejected the command; its overlay was dropped. */
  onRejected?: (entry: OutboxEntry, error: ApiError) => void;
  /**
   * The thread-state feed (done, snooze): entries that change state also wait for it to reach
   * their seq.
   */
  stateFeed?: FeedProgress;
  /**
   * After this long, drop an applied entry at the next successful feed read even if the feed has
   * not reached its seq. Default 10 s.
   */
  confirmTimeoutMs?: number;
  /** First transport retry delay; doubles up to `retryMaxMs`. Defaults 500 ms and 10 s. */
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface TriageOutbox {
  /** Queue a command; resolves once it is confirmed, rejected or failed. */
  enqueue(command: OutboxCommand): { id: Id<'cmd'>; settled: Promise<OutboxOutcome> };
  /** A thread with every pending command applied. */
  apply(thread: ThreadSummary): ThreadSummary;
  /** A thread's state with every pending command applied (`state` as the server last sent it). */
  applyState<S extends OverlayThreadState>(threadId: ThreadId, state: S | undefined): S | undefined;
  /** Whether a pending command changes this thread. */
  overlays(threadId: ThreadId): boolean;
  /**
   * Overlaid threads whose command the server may not have applied yet (queued or in flight),
   * as known when queued and as shown; counts read from the server still include them.
   */
  unsent(): Iterable<{ base: ThreadSummary; effective: ThreadSummary }>;
  entries(): readonly OutboxEntry[];
  /** Bumps on every change, for `useSyncExternalStore`. */
  version(): number;
  /** A write-back failure was reported for this command: drop its overlay. */
  fail(commandId: string): boolean;
  /** Resolves when nothing is pending. */
  idle(): Promise<void>;
  /** Resolves once no command is waiting to be sent or in flight (all reached the server). */
  sent(): Promise<void>;
  /** Whether a command is in flight (sent, not yet answered). */
  sending(): boolean;
  /**
   * Identifies the commands not yet answered (ids and states); equal keys around a read mean no
   * command reached the server meanwhile.
   */
  unsentKey(): string;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

interface Entry {
  id: Id<'cmd'>;
  type: string;
  payload: OutboxPayload;
  state: OutboxEntryState;
  threadIds: Set<ThreadId>;
  base: Map<ThreadId, ThreadSummary>;
  patch: (thread: ThreadSummary) => ThreadSummary;
  statePatch: ((threadId: ThreadId, state: OverlayThreadState) => OverlayThreadState) | undefined;
  seq?: bigint;
  /** The confirm timeout passed; drop after the next successful feed read. */
  timedOut?: boolean;
  resolve: (outcome: OutboxOutcome) => void;
  outcome?: OutboxOutcome;
  timer?: ReturnType<typeof setTimeout>;
}

const DIGITS = /^\d+$/;
const seqValue = (value: string | undefined) =>
  value !== undefined && DIGITS.test(value) ? BigInt(value) : undefined;

export function createTriageOutbox(config: TriageOutboxConfig): TriageOutbox {
  const { api, feed } = config;
  const confirmTimeoutMs = config.confirmTimeoutMs ?? 10_000;
  const retryBaseMs = config.retryBaseMs ?? 500;
  const retryMaxMs = config.retryMaxMs ?? 10_000;

  /** Every pending entry, oldest first. */
  let entries: Entry[] = [];
  /** Pending entries per thread, oldest first. */
  const byThread = new Map<ThreadId, Entry[]>();
  const listeners = new Set<() => void>();
  let idleWaiters: (() => void)[] = [];
  let pumping = false;
  let disposed = false;

  let version = 0;
  const notify = () => {
    version++;
    for (const listener of listeners) listener();
    if (entries.length === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  };

  const view = (entry: Entry): OutboxEntry => ({
    id: entry.id,
    type: entry.type,
    payload: entry.payload,
    state: entry.state,
    threadIds: entry.threadIds,
    targets: entry.base,
  });

  /** Runs `mutate`, an overlay change for these threads, through `onOverlayChange`. */
  function changing(entry: Entry, ids: readonly ThreadId[], mutate: () => void) {
    const threads: ThreadSummary[] = [];
    for (const id of ids) {
      const thread = entry.base.get(id);
      if (thread) threads.push(thread);
    }
    if (threads.length === 0 || !config.onOverlayChange) mutate();
    else config.onOverlayChange(threads, mutate);
  }

  function detach(entry: Entry, ids: Iterable<ThreadId>) {
    for (const id of ids) {
      entry.threadIds.delete(id);
      const list = byThread.get(id);
      if (!list) continue;
      const rest = list.filter((e) => e !== entry);
      if (rest.length === 0) byThread.delete(id);
      else byThread.set(id, rest);
    }
  }

  function drop(entry: Entry, outcome: OutboxOutcome) {
    if (!entries.includes(entry)) return;
    if (entry.timer) clearTimeout(entry.timer);
    entries = entries.filter((e) => e !== entry);
    const ids = [...entry.threadIds];
    changing(entry, ids, () => detach(entry, ids));
    entry.resolve(outcome);
    notify();
  }

  // ---- Confirmation by feed position -------------------------------------------------------

  /** Whether the feeds an entry's overlay covers have read up to its seq. */
  function confirmed(entry: Entry): boolean {
    if (entry.seq === undefined) return false;
    const at = seqValue(feed.cursor());
    if (at === undefined || at < entry.seq) return false;
    if (entry.statePatch && config.stateFeed) {
      const states = seqValue(config.stateFeed.cursor());
      if (states === undefined || states < entry.seq) return false;
    }
    return true;
  }

  /**
   * After a feed read: drop confirmed entries, and entries whose confirm timeout passed (a feed
   * that read successfully but never reached the seq). While the feed fails (offline) nothing
   * drops on time alone, so pending changes stay on screen.
   */
  function checkConfirmed() {
    for (const entry of [...entries]) {
      if (entry.state === 'applied' && (confirmed(entry) || entry.timedOut))
        drop(entry, entry.outcome!);
    }
  }
  // Subscribed on first use, so the feeds (the thread windows) may be created after the outbox.
  let unsubscribeFeed: (() => void) | undefined;

  function pullFeeds(entry: Entry) {
    void feed.pull().catch(() => {});
    if (entry.statePatch) void config.stateFeed?.pull().catch(() => {});
  }

  function awaitConfirmation(entry: Entry, seq: string | undefined) {
    if (!unsubscribeFeed) {
      const offs = [feed.subscribe(checkConfirmed)];
      if (config.stateFeed) offs.push(config.stateFeed.subscribe(checkConfirmed));
      unsubscribeFeed = () => offs.forEach((off) => off());
    }
    const value = seqValue(seq);
    if (value === undefined) {
      // Nothing was written (every target skipped or already so): the next feed read settles it.
      void feed.pull().finally(() => drop(entry, entry.outcome!));
      return;
    }
    entry.seq = value;
    entry.timer = setTimeout(() => {
      entry.timedOut = true;
      pullFeeds(entry);
    }, confirmTimeoutMs);
    if (confirmed(entry)) drop(entry, entry.outcome!);
    else pullFeeds(entry);
  }

  // ---- Sending -------------------------------------------------------------------------------

  async function send(entry: Entry) {
    for (let attempt = 0; ; attempt++) {
      if (disposed) return;
      try {
        const response = await api.commands.send({
          id: entry.id,
          type: entry.type,
          payload: entry.payload,
        });
        if (response.status === 'rejected') {
          config.onRejected?.(view(entry), response.error);
          drop(entry, { status: 'rejected', error: response.error });
          return;
        }
        const parsed = TriageResult.safeParse(response.result);
        const result: TriageResult = parsed.success
          ? parsed.data
          : { affected: entry.threadIds.size, skipped: [] };
        entry.outcome = { status: 'applied', result };
        entry.state = 'applied';
        const skipped = result.skipped.filter((s) => entry.threadIds.has(s.id as ThreadId));
        if (skipped.length > 0) {
          const ids = skipped.map((s) => s.id as ThreadId);
          changing(entry, ids, () => detach(entry, ids));
          config.onSkipped?.(view(entry), skipped);
        }
        notify();
        awaitConfirmation(entry, response.seq);
        return;
      } catch (error) {
        // The id makes a retry safe; only the transport failed. Anything else is final.
        if (isApiClientError(error, 'network') || serverUnavailable(error)) {
          await delay(Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(attempt, 10)));
          continue;
        }
        const apiError: ApiError =
          error instanceof ApiClientError && isErrorCode(error.code)
            ? { code: error.code, message: error.message }
            : { code: 'internal', message: 'The command could not be sent' };
        config.onRejected?.(view(entry), apiError);
        drop(entry, { status: 'rejected', error: apiError });
        return;
      }
    }
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (;;) {
        const next = entries.find((e) => e.state === 'queued');
        if (!next || disposed) return;
        next.state = 'sending';
        notify();
        await send(next);
      }
    } finally {
      pumping = false;
    }
  }

  // ---- Overlay -------------------------------------------------------------------------------

  function apply(thread: ThreadSummary): ThreadSummary {
    const list = byThread.get(thread.id);
    if (!list) return thread;
    let out = thread;
    for (const entry of list) out = entry.patch(out);
    return out;
  }

  return {
    enqueue(command) {
      const id = command.id ?? newId('cmd');
      let resolve!: (outcome: OutboxOutcome) => void;
      const settled = new Promise<OutboxOutcome>((r) => (resolve = r));
      const base = new Map(command.targets.map((t) => [t.id, t]));
      const entry: Entry = {
        id,
        type: command.type,
        payload: command.payload,
        state: 'queued',
        threadIds: new Set(base.keys()),
        base,
        patch: command.patch,
        statePatch: command.statePatch,
        resolve,
      };
      changing(entry, [...entry.threadIds], () => {
        entries.push(entry);
        for (const threadId of entry.threadIds) {
          const list = byThread.get(threadId);
          if (list) list.push(entry);
          else byThread.set(threadId, [entry]);
        }
      });
      notify();
      void pump();
      return { id, settled };
    },
    apply,
    applyState(threadId, state) {
      const list = byThread.get(threadId);
      if (!list?.some((e) => e.statePatch)) return state;
      let out: OverlayThreadState = state ?? { snoozedUntil: null, doneAt: null };
      for (const entry of list) if (entry.statePatch) out = entry.statePatch(threadId, out);
      return { ...state, ...out } as typeof state;
    },
    overlays: (threadId) => byThread.has(threadId),
    *unsent() {
      for (const entry of entries) {
        if (entry.state === 'applied') continue;
        for (const id of entry.threadIds) {
          const base = entry.base.get(id);
          if (base) yield { base, effective: apply(base) };
        }
      }
    },
    entries: () => entries.map(view),
    version: () => version,
    fail(commandId) {
      const entry = entries.find((e) => e.id === commandId);
      if (!entry) return false;
      drop(entry, { status: 'failed' });
      return true;
    },
    idle() {
      if (entries.length === 0) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    sending: () => entries.some((e) => e.state === 'sending'),
    sent() {
      return new Promise((resolve) => {
        const check = () => {
          if (entries.some((e) => e.state !== 'applied')) return false;
          resolve();
          return true;
        };
        if (check()) return;
        const listener = () => {
          if (check()) listeners.delete(listener);
        };
        listeners.add(listener);
      });
    },
    unsentKey: () =>
      entries
        .filter((e) => e.state !== 'applied')
        .map((e) => `${e.id}:${e.state}`)
        .join(','),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      unsubscribeFeed?.();
      for (const entry of entries) if (entry.timer) clearTimeout(entry.timer);
    },
  };
}

function serverUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.status === 503 || error.status === 504 || error.code === 'rate_limited')
  );
}

function isErrorCode(code: string): code is ApiError['code'] {
  return code in HTTP_STATUS;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Commands whose overlay hides threads from Inbox (auto-advance applies after them). */
export const REMOVING_COMMANDS: ReadonlySet<string> = new Set([
  MAIL_COMMANDS.archive,
  MAIL_COMMANDS.trash,
  MAIL_COMMANDS.move,
  MAIL_COMMANDS.snooze,
]);
