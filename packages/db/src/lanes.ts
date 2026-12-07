// SPDX-License-Identifier: AGPL-3.0-only

// Priority lanes for the embedded database.
//
// PGlite has one connection, and every statement blocks the thread that hosts it. A queue in
// front of it decides who goes next: work in the `interactive` lane (requests from the UI)
// always goes before work in the `background` lane (sync, maintenance, backups). An operation
// is one statement or one whole transaction, so a UI read waits at most for the operation
// that is running when it arrives. Background writers keep that wait short by writing in
// small transactions (`writeBatch`, about 50 ms each).
//
// The lane is ambient (AsyncLocalStorage): code that serves a UI request runs inside
// `runInteractive`, everything else is background. On Postgres lanes change nothing.
//
// Priority is strict, with one guard against starvation: a background operation that has
// waited longer than `agingMs` (default 2 s) goes next even while UI reads keep arriving, so a
// steady stream of UI requests delays sync and maintenance but never stops them. Work that a
// request handler starts and does not await (fire-and-forget) inherits the interactive lane;
// wrap it in `runInBackground` so it does not compete with the UI.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Database, Transaction } from './database.ts';

export type Lane = 'interactive' | 'background';

interface LaneContext {
  lane: Lane;
  /** Names the next operation in timings (`writeBatch` labels). */
  label?: string;
  /** The operation that holds the connection in this async context, if any. */
  holding?: Operation;
}

const laneStorage = new AsyncLocalStorage<LaneContext>();

/** The lane of the calling code: `background` unless inside `runInteractive`. */
export function currentLane(): Lane {
  return laneStorage.getStore()?.lane ?? 'background';
}

/**
 * A lane context for `fn` that keeps the caller's `holding` operation, so a statement issued
 * on the database from inside a transaction still fails fast instead of waiting for the
 * connection its own transaction holds.
 */
function withLane<T>(lane: Lane, label: string | undefined, fn: () => T): T {
  const current = laneStorage.getStore();
  const context: LaneContext = { ...current, lane };
  if (label !== undefined) context.label = label;
  else delete context.label;
  return laneStorage.run(context, fn);
}

/** Runs `fn` (and everything it awaits) in the interactive lane: code serving the UI. */
export function runInteractive<T>(fn: () => T): T {
  return withLane('interactive', undefined, fn);
}

/** Runs `fn` in the background lane, also when called from interactive code. */
export function runInBackground<T>(fn: () => T): T {
  return withLane('background', undefined, fn);
}

/** One measured use of the connection. */
export interface OperationTiming {
  lane: Lane;
  /** `query`, `transaction`, or the label given to `writeBatch` and maintenance work. */
  label: string;
  /** Time spent queued before the operation got the connection. */
  waitMs: number;
  /** Time the operation held the connection. */
  holdMs: number;
}

export interface LaneStats {
  operations: number;
  /** Operations that held the connection longer than `slowMs`. */
  slow: number;
  waitP50Ms: number;
  waitP95Ms: number;
  waitMaxMs: number;
  holdP50Ms: number;
  holdP95Ms: number;
  holdMaxMs: number;
}

export interface SchedulerStats {
  interactive: LaneStats;
  background: LaneStats;
  /** Operations waiting right now. */
  queued: { interactive: number; background: number };
  /** `Date.now()` of the last interactive operation or `activity()` hint. */
  lastActivityAt: number;
}

export interface SchedulerOptions {
  /** Operations holding the connection longer than this are reported. Default 50 ms. */
  slowMs?: number;
  /** Called for every slow operation (dev logging). */
  onSlow?: (timing: OperationTiming) => void;
  /** A background operation waiting this long goes before queued UI work. Default 2000 ms. */
  agingMs?: number;
  /** Samples kept per lane for the percentiles in `stats()`. Default 2000. */
  sampleSize?: number;
  now?: () => number;
}

interface Operation {
  lane: Lane;
  label: string;
  queuedAt: number;
  start: () => void;
  active: boolean;
}

class Samples {
  private readonly waits: number[] = [];
  private readonly holds: number[] = [];
  private next = 0;
  operations = 0;
  slow = 0;
  waitMax = 0;
  holdMax = 0;
  private readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  add(waitMs: number, holdMs: number, slow: boolean) {
    this.operations += 1;
    if (slow) this.slow += 1;
    this.waitMax = Math.max(this.waitMax, waitMs);
    this.holdMax = Math.max(this.holdMax, holdMs);
    if (this.waits.length < this.size) {
      this.waits.push(waitMs);
      this.holds.push(holdMs);
    } else {
      this.waits[this.next] = waitMs;
      this.holds[this.next] = holdMs;
      this.next = (this.next + 1) % this.size;
    }
  }

  stats(): LaneStats {
    return {
      operations: this.operations,
      slow: this.slow,
      waitP50Ms: percentile(this.waits, 0.5),
      waitP95Ms: percentile(this.waits, 0.95),
      waitMaxMs: this.waitMax,
      holdP50Ms: percentile(this.holds, 0.5),
      holdP95Ms: percentile(this.holds, 0.95),
      holdMaxMs: this.holdMax,
    };
  }
}

/** Nearest-rank percentile; 0 for no samples. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[rank]!;
}

/** A strict-priority queue in front of a single connection. */
export class LaneScheduler {
  private readonly queues: Record<Lane, Operation[]> = { interactive: [], background: [] };
  private busy = false;
  /** Set when `close()` starts: new operations are refused, queued ones still run. */
  private closed = false;
  private readonly agingMs: number;
  private readonly samples: Record<Lane, Samples>;
  private readonly slowMs: number;
  private readonly now: () => number;
  private readonly options: SchedulerOptions;
  lastActivityAt: number;

  constructor(options: SchedulerOptions = {}) {
    this.options = options;
    const size = options.sampleSize ?? 2000;
    this.samples = { interactive: new Samples(size), background: new Samples(size) };
    this.slowMs = options.slowMs ?? 50;
    this.agingMs = options.agingMs ?? 2000;
    this.now = options.now ?? (() => performance.now());
    this.lastActivityAt = Date.now();
  }

  /** Marks the UI as active (the server calls this for every request). */
  activity() {
    this.lastActivityAt = Date.now();
  }

  /** Milliseconds since the last interactive operation or `activity()` hint. */
  idleMs(): number {
    if (this.queues.interactive.length > 0) return 0;
    return Math.max(0, Date.now() - this.lastActivityAt);
  }

  /** Whether interactive work is waiting for the connection. */
  get interactiveWaiting(): boolean {
    return this.queues.interactive.length > 0;
  }

  /**
   * Runs `fn` with exclusive use of the connection, after every queued interactive operation
   * when `lane` is background. Calls from inside an operation that holds the connection would
   * wait for themselves; they fail at once instead.
   */
  async run<T>(lane: Lane, label: string, fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('The database is closed');
    return this.acquire(lane, label, fn, true);
  }

  private async acquire<T>(
    lane: Lane,
    label: string,
    fn: () => Promise<T>,
    refuseWhenClosed: boolean,
  ): Promise<T> {
    const context = laneStorage.getStore();
    if (context?.holding?.active) {
      throw new Error(
        `A ${label} was issued on the database while a ${context.holding.label} holds its only connection; use the transaction's \`tx\` inside a transaction`,
      );
    }
    if (lane === 'interactive') this.activity();
    // PGlite resolves its promises without returning to the event loop, so a loop of
    // background batches would run as one long microtask chain and requests arriving as
    // messages or timers could not even be queued. Background work yields once first.
    else await new Promise<void>((resolve) => setImmediate(resolve));
    if (refuseWhenClosed && this.closed) throw new Error('The database is closed');
    let operation!: Operation;
    const started = new Promise<void>((resolve) => {
      operation = { lane, label, queuedAt: this.now(), start: resolve, active: false };
    });
    this.queues[lane].push(operation);
    this.dispatch();
    await started;
    const acquiredAt = this.now();
    try {
      return await laneStorage.run({ ...context, lane, holding: operation }, fn);
    } finally {
      operation.active = false;
      const holdMs = this.now() - acquiredAt;
      const waitMs = acquiredAt - operation.queuedAt;
      const slow = holdMs > this.slowMs;
      this.samples[lane].add(waitMs, holdMs, slow);
      if (slow) this.options.onSlow?.({ lane, label, waitMs, holdMs });
      if (lane === 'interactive') this.activity();
      this.busy = false;
      this.dispatch();
    }
  }

  private dispatch() {
    if (this.busy) return;
    const oldest = this.queues.background[0];
    const aged = oldest !== undefined && this.now() - oldest.queuedAt >= this.agingMs;
    const next = aged
      ? this.queues.background.shift()
      : (this.queues.interactive.shift() ?? this.queues.background.shift());
    if (!next) return;
    this.busy = true;
    next.active = true;
    next.start();
  }

  /** Waits for the running and queued operations, then refuses new ones. */
  async close(): Promise<void> {
    if (this.closed) return;
    // Refuse new work first, then wait for what is already queued or running.
    this.closed = true;
    await this.acquire('background', 'close', () => Promise.resolve(), false);
  }

  stats(): SchedulerStats {
    return {
      interactive: this.samples.interactive.stats(),
      background: this.samples.background.stats(),
      queued: {
        interactive: this.queues.interactive.length,
        background: this.queues.background.length,
      },
      lastActivityAt: this.lastActivityAt,
    };
  }
}

/** Raw access to the embedded connection, for statements that cannot run through Drizzle. */
export interface EmbeddedConnection {
  /** Runs SQL (one or more statements, no parameters) through the scheduler in `lane`. */
  exec: (sql: string, options?: { lane?: Lane; label?: string }) => Promise<void>;
  /** Runs one parameterized query through the scheduler in `lane`. */
  query: <T>(
    sql: string,
    params?: unknown[],
    options?: { lane?: Lane; label?: string },
  ) => Promise<T[]>;
  /** The data directory as an uncompressed tarball, after a checkpoint (test templates). */
  dumpDataDir: () => Promise<Uint8Array>;
}

/** The embedded (PGlite) runtime of a database: its scheduler and raw connection. */
export interface EmbeddedRuntime {
  scheduler: LaneScheduler;
  connection: EmbeddedConnection;
  dataDir: string | undefined;
}

const runtimes = new WeakMap<object, EmbeddedRuntime>();

/** @internal Registers the runtime of a PGlite database (see `createDatabase`). */
export function registerEmbeddedRuntime(db: Database, runtime: EmbeddedRuntime) {
  runtimes.set(db, runtime);
}

/** The embedded runtime of `db`, or undefined on Postgres. */
export function embeddedRuntime(db: Database): EmbeddedRuntime | undefined {
  return runtimes.get(db);
}

/**
 * Marks the UI as active. The embedded server calls it for every request, so maintenance
 * waits until the UI has been idle for a while. No-op on Postgres.
 */
export function activity(db: Database): void {
  runtimes.get(db)?.scheduler.activity();
}

/** Target duration of one background write transaction, so a waiting read is never held long. */
export const WRITE_BATCH_TARGET_MS = 50;

export interface WriteBatchOptions {
  /** Names the batch in slow-transaction reports, e.g. `mail.sync.bodies`. */
  label?: string;
}

/**
 * Runs one small background write transaction. Background writers (sync, imports, purges)
 * split their work into batches that each take about 50 ms (for example one provider page of
 * metadata, or about ten message bodies) and call this once per batch, so a UI read waits for
 * at most one batch. Batches over the target are reported through `onSlow`. On Postgres this
 * is a plain transaction.
 */
export function writeBatch<T>(
  db: Database,
  fn: (tx: Transaction) => Promise<T>,
  options: WriteBatchOptions = {},
): Promise<T> {
  if (!runtimes.has(db)) return db.transaction(fn);
  return withLane('background', options.label ?? 'writeBatch', () => db.transaction(fn));
}

/** @internal The label for the next operation in this context (see `writeBatch`). */
export function currentLabel(fallback: string): string {
  return laneStorage.getStore()?.label ?? fallback;
}
