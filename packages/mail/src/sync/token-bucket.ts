// SPDX-License-Identifier: AGPL-3.0-only

// A per-mailbox token bucket owned by the sync engine. Every adapter call takes tokens before it
// runs, so one mailbox stays inside its provider quota however many callers (sync job,
// write-back job, body and blob fetches, provider search) share it.
//
// Two lanes: `priority` (write-back and fetches a user is waiting on) and `background` (sync).
//
// - The bucket's rate is the mailbox's whole budget (kept under the provider's limit). The
//   background lane may use only `backgroundShare` of it (its own allowance, refilled at that
//   share), so a backfill paces itself well below the limit and the rest stays free for the
//   priority lane: a keypress never waits for a backfill's tokens, and a backfill does not
//   provoke the throttling that would hit the keypress too.
// - A call is charged its full cost. It may start once the bucket holds `min(cost, capacity)`,
//   and the rest becomes debt that later calls of its lane wait out, so a large listing page
//   paces the following ones instead of bursting past the budget. Background debt stays in the
//   background allowance (the shared pool never goes below zero for it), so the priority lane
//   never waits for a backfill page; while both lanes are saturated the total can briefly
//   exceed the budget by the background share, which the budgets leave room for.
// - Waiters take tokens in arrival order within a lane; a waiting priority caller goes before any
//   background one, and its arrival wakes the loop at once.
// - A provider `Retry-After` pauses the lane whose call was throttled (`pause(ms, lane)`); a
//   throttled priority call pauses both lanes, a throttled background call only its own.

export interface TokenBucketOptions {
  /** Burst size of the whole bucket. */
  capacity: number;
  /** The whole budget's rate. */
  refillPerSecond: number;
  /** Fraction of capacity and rate the background lane may use. Default 1 (no reservation). */
  backgroundShare?: number;
  /**
   * Adaptive pacing of the background lane (AIMD): its share is scaled by a factor that each
   * throttled call cuts (×0.5 for a background call, ×0.25 for a priority one, floor `min`) and
   * that grows by `step` every `everyMs` once no throttle was seen for `quietMs`. It starts at
   * `start`, so a backfill ramps up. Omitted: a fixed factor of 1.
   *
   * `ceiling` (a ratio, off when omitted) remembers where throttling began: a throttle episode
   * (throttles less than `quietMs` apart) caps the factor at `ceiling ×` the factor it found (or
   * lower, if an earlier cap still stands), and the cap rises by a quarter every `ceilingStepMs`
   * once `quietMs` passed without a throttle. Without it, growing back to the old rate within a
   * minute tripped a moving per-minute quota again and again.
   */
  adaptive?: {
    start?: number;
    min?: number;
    step?: number;
    everyMs?: number;
    quietMs?: number;
    ceiling?: number;
    ceilingStepMs?: number;
  };
  /**
   * While the user is acting (`userActed`), the background lane runs at this fraction of its
   * rate. Default 1 (no change).
   */
  calmFactor?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type BucketLane = 'priority' | 'background';

interface Waiter {
  need: number;
  signal: AbortSignal | undefined;
  resolve: () => void;
  reject: (error: unknown) => void;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)).unref?.());

export class TokenBucket {
  readonly capacity: number;
  readonly refillPerSecond: number;
  readonly backgroundShare: number;
  /** The background lane's current pacing factor (adaptive). */
  #factor: number;
  readonly #adaptive: Required<NonNullable<TokenBucketOptions['adaptive']>> | null;
  #lastThrottleAt = Number.NEGATIVE_INFINITY;
  #recoverAt = 0;
  #tokens: number;
  /** The background lane's own allowance (its share of the budget). */
  #background: number;
  #updatedAt: number;
  readonly #pausedUntil: Record<BucketLane, number> = { priority: 0, background: 0 };
  /** The factor's cap since the last throttle episode (1: none). */
  #ceiling = 1;
  /** Until when sync is held for throttled writes (released early once they landed). */
  #holdUntil = 0;
  #holdStartedAt = Number.NEGATIVE_INFINITY;
  /** The latest a running hold may be extended to. */
  #holdCapAt = 0;
  /** Until when sync yields to a write the user just made (released early once it is sent). */
  #yieldUntil = 0;
  #yieldStartedAt = Number.NEGATIVE_INFINITY;
  /** Until when the background lane runs calmer (the user is acting). */
  #calmUntil = 0;
  readonly #calmFactor: number;
  /** Background holds started (for logs and tests). */
  holds = 0;
  /** Yields to a user's write started (for logs and tests). */
  yields = 0;
  readonly #lanes: Record<BucketLane, Waiter[]> = { priority: [], background: [] };
  /** Whether the loop that hands out tokens is running (at most one at a time). */
  #pumping = false;
  /** Ends the loop's current sleep early (a priority arrival, a pause change). */
  #wake: (() => void) | null = null;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: TokenBucketOptions) {
    this.capacity = Math.max(1, options.capacity);
    this.refillPerSecond = Math.max(0.001, options.refillPerSecond);
    this.backgroundShare = Math.min(1, Math.max(0.01, options.backgroundShare ?? 1));
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#adaptive = options.adaptive
      ? {
          start: 0.5,
          min: 0.05,
          step: 0.05,
          everyMs: 2000,
          quietMs: 15_000,
          ceiling: 0,
          ceilingStepMs: 30_000,
          ...options.adaptive,
        }
      : null;
    this.#calmFactor = Math.min(1, Math.max(0.01, options.calmFactor ?? 1));
    this.#factor = this.#adaptive?.start ?? 1;
    this.#recoverAt = this.#now() + (this.#adaptive?.everyMs ?? 0);
    this.#tokens = this.capacity;
    this.#background = this.#backgroundCapacity;
    this.#updatedAt = this.#now();
  }

  /** The background lane's factor in effect: the adaptive one, calmer while the user acts. */
  get #effective(): number {
    return this.#factor * (this.#now() < this.#calmUntil ? this.#calmFactor : 1);
  }

  get #backgroundCapacity(): number {
    return Math.max(1, this.capacity * this.backgroundShare * this.#effective);
  }

  /** The background lane's rate now, tokens per second (logged as the sync rate). */
  get syncRate(): number {
    this.#recover();
    return this.refillPerSecond * this.backgroundShare * this.#effective;
  }

  /** The adaptive factor's cap now: the episode's ceiling, risen since the last throttle. */
  #cap(now: number): number {
    const adaptive = this.#adaptive;
    if (!adaptive || this.#ceiling >= 1) return 1;
    const quietFor = now - this.#lastThrottleAt - adaptive.quietMs;
    const steps = quietFor < 0 ? 0 : Math.floor(quietFor / adaptive.ceilingStepMs);
    return Math.min(1, this.#ceiling * 1.25 ** steps);
  }

  /** Additive increase: after a quiet period, the factor grows a step per interval. */
  #recover(): void {
    const adaptive = this.#adaptive;
    if (!adaptive) return;
    const now = this.#now();
    if (now < this.#recoverAt) return;
    const steps = Math.floor((now - this.#recoverAt) / adaptive.everyMs) + 1;
    this.#recoverAt += steps * adaptive.everyMs;
    // Steps that fell inside the quiet period after the last throttle do not count.
    const quietFrom = this.#lastThrottleAt + adaptive.quietMs;
    const counted =
      now < quietFrom ? 0 : Math.min(steps, Math.floor((now - quietFrom) / adaptive.everyMs) + 1);
    if (counted > 0) {
      this.#factor = Math.max(
        this.#factor,
        Math.min(this.#cap(now), this.#factor + counted * adaptive.step),
      );
    }
  }

  /**
   * A call was throttled (429). Multiplicative decrease of the background factor: halved for a
   * background call, quartered for a priority one (a throttled write needs headroom at once).
   */
  throttled(lane: BucketLane): void {
    const adaptive = this.#adaptive;
    if (!adaptive) return;
    this.#recover();
    const now = this.#now();
    // Concurrent reads throttled together are one signal: background cuts at most once a second.
    const repeated = lane === 'background' && now - this.#lastThrottleAt < 1000;
    if (adaptive.ceiling > 0 && now - this.#lastThrottleAt >= adaptive.quietMs) {
      // A new episode: remember (below) the rate that provoked it.
      this.#ceiling = Math.max(
        adaptive.min,
        Math.min(this.#cap(now), this.#factor * adaptive.ceiling),
      );
    }
    if (!repeated) {
      this.#factor = Math.max(adaptive.min, this.#factor * (lane === 'priority' ? 0.25 : 0.5));
    }
    this.#lastThrottleAt = now;
    this.#background = Math.min(this.#background, this.#backgroundCapacity);
  }

  #refill(): void {
    this.#recover();
    const now = this.#now();
    const elapsed = Math.max(0, now - this.#updatedAt) / 1000;
    this.#tokens = Math.min(this.capacity, this.#tokens + elapsed * this.refillPerSecond);
    this.#background = Math.min(
      this.#backgroundCapacity,
      this.#background + elapsed * this.refillPerSecond * this.backgroundShare * this.#effective,
    );
    this.#updatedAt = now;
  }

  /** Tokens available now (for tests and diagnostics). */
  get available(): number {
    this.#refill();
    return this.#tokens;
  }

  /** Waiters per lane (for tests and diagnostics). */
  waiting(lane: BucketLane): number {
    return this.#lanes[lane].length;
  }

  /**
   * Waits until the lane may spend `cost` tokens and takes them (all of them: what exceeds the
   * capacity becomes debt). Priority callers are served before background ones still waiting.
   */
  take(cost = 1, signal?: AbortSignal, lane: BucketLane = 'background'): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const need = Math.max(0, cost);
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        need,
        signal,
        resolve: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject,
      };
      // An aborted caller leaves at once and never blocks the ones behind it.
      const onAbort = () => {
        const queue = this.#lanes[lane];
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        reject(abortError(signal!));
        this.#wake?.();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#lanes[lane].push(waiter);
      if (lane === 'priority') this.#wake?.();
      this.#startPump();
    });
  }

  #startPump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    void this.#run().finally(() => {
      this.#pumping = false;
      // A waiter may have arrived after the loop saw empty lanes.
      if (this.#lanes.priority.length + this.#lanes.background.length > 0) this.#startPump();
    });
  }

  /**
   * Serves whoever can go now; returns how long to wait otherwise (null: nobody waits).
   * Priority first; background only when no priority caller waits.
   */
  #serve(): number | null {
    this.#refill();
    const now = this.#now();
    const priority = this.#lanes.priority[0];
    if (priority) {
      const paused = this.#pausedUntil.priority - now;
      if (paused > 0) return paused;
      const threshold = Math.min(priority.need, this.capacity);
      if (this.#tokens >= threshold) {
        this.#tokens -= priority.need;
        this.#lanes.priority.shift();
        priority.resolve();
        return 0;
      }
      return ((threshold - this.#tokens) / this.refillPerSecond) * 1000;
    }
    const background = this.#lanes.background[0];
    if (!background) return null;
    const paused = Math.max(this.pausedUntil('background'), this.#pausedUntil.priority) - now;
    if (paused > 0) return paused;
    const threshold = Math.min(background.need, this.#backgroundCapacity);
    if (this.#tokens >= threshold && this.#background >= threshold) {
      // Sync's debt is its own: it never takes the shared pool below zero, or the next
      // keypress would wait for a backfill page to be paid off.
      this.#tokens -= Math.min(background.need, this.#tokens);
      this.#background -= background.need;
      this.#lanes.background.shift();
      background.resolve();
      return 0;
    }
    const missing = Math.max(threshold - this.#tokens, 0) / this.refillPerSecond;
    const missingShare =
      Math.max(threshold - this.#background, 0) /
      (this.refillPerSecond * this.backgroundShare * this.#effective);
    return Math.max(missing, missingShare) * 1000;
  }

  async #run(): Promise<void> {
    for (;;) {
      const wait = this.#serve();
      if (wait === null) return;
      if (wait <= 0) continue;
      await Promise.race([
        this.#sleep(wait),
        new Promise<void>((resolve) => {
          this.#wake = resolve;
        }),
      ]);
      this.#wake = null;
    }
  }

  /**
   * Holds the background lane for `ms` (a throttled write needs the provider's quota window to
   * refill), unless a hold started less than `everyMs` ago. A running hold is extended instead
   * (to `ms` from now, at most `maxMs` after it started). Returns whether one started.
   */
  hold(ms: number, everyMs: number, maxMs = ms): boolean {
    const now = this.#now();
    if (now < this.#holdUntil) {
      this.#holdUntil = Math.min(this.#holdCapAt, Math.max(this.#holdUntil, now + ms));
      return false;
    }
    if (now - this.#holdStartedAt < everyMs) return false;
    this.#holdStartedAt = now;
    this.#holdCapAt = now + Math.max(ms, maxMs);
    this.#holdUntil = now + ms;
    this.holds += 1;
    this.#background = Math.min(this.#background, 0);
    this.#wake?.();
    return true;
  }

  /**
   * The user just queued a write: the background lane pauses for `ms` (until the write was sent,
   * see `writesSent`), unless a yield started less than `everyMs` ago, and runs at `calmFactor`
   * of its rate for `calmMs`. Sync's reads in flight and in the moving quota window are what a
   * keypress's first attempt competes with. Returns whether a yield started.
   */
  userActed(ms: number, everyMs: number, calmMs: number): boolean {
    const now = this.#now();
    this.#calmUntil = Math.max(this.#calmUntil, now + calmMs);
    this.#background = Math.min(this.#background, this.#backgroundCapacity);
    if (now < this.#yieldUntil || now - this.#yieldStartedAt < everyMs) return false;
    this.#yieldStartedAt = now;
    this.#yieldUntil = now + ms;
    this.yields += 1;
    this.#wake?.();
    return true;
  }

  /**
   * The user's writes were sent: a yield ends now, and so does a hold once no write waits out a
   * rate refusal (`throttledPending` false), so the backfill does not wait longer than needed.
   */
  writesSent(throttledPending: boolean): void {
    const now = this.#now();
    this.#yieldUntil = Math.min(this.#yieldUntil, now);
    if (!throttledPending) this.#holdUntil = Math.min(this.#holdUntil, now);
    this.#wake?.();
  }

  /** Until when `lane` is paused (epoch ms; in the past when it is not), holds included. */
  pausedUntil(lane: BucketLane): number {
    if (lane === 'priority') return this.#pausedUntil.priority;
    return Math.max(this.#pausedUntil.background, this.#holdUntil, this.#yieldUntil);
  }

  /**
   * The provider asked to back off for `ms`. A throttled background call pauses only the
   * background lane; a throttled priority call (or no lane given) pauses both.
   */
  pause(ms: number, lane?: BucketLane): void {
    const until = this.#now() + Math.max(0, ms);
    this.#pausedUntil.background = Math.max(this.#pausedUntil.background, until);
    if (lane !== 'background') {
      this.#pausedUntil.priority = Math.max(this.#pausedUntil.priority, until);
      this.#tokens = Math.min(this.#tokens, 0);
    }
    this.#background = Math.min(this.#background, 0);
    this.#wake?.();
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}
