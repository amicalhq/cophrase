// SPDX-License-Identifier: AGPL-3.0-only

// A ledger of the quota units one mailbox spent at its provider over a moving window (Gmail: its
// per-user per-minute query cost, `totalQueryCostPerMinutePerUser`). Every request records its
// units; sync (the background lane) may only spend while the window stays under its limit, which
// keeps a fixed reserve for writes, drafts and sends. Writes and sends are never held here: they
// record their units and go (the token bucket and the request gate pace them).
//
// The per-minute quota is an estimate. Live accounts allowed a fraction of Gmail's documented
// 15,000 units (other clients of the same user and OAuth project share it), so it starts low and
// is learned: a refusal of that limit sets it to what the window held (never above the value
// Gmail names, never below the floor) and freezes it for a while; while sync keeps the window
// near its limit without a refusal, it grows by a quarter per minute up to the cap.

export interface QuotaWindowOptions {
  /** Units per window assumed at first. */
  perMinute: number;
  /** Bounds of the estimate. */
  minPerMinute: number;
  maxPerMinute: number;
  /** Sync may fill the window to this share of the estimate… */
  syncShare: number;
  /** …and always leaves at least this many units of it for writes, drafts and sends. */
  reserve: number;
  /** Default 60 s. */
  windowMs?: number;
  /** Growth factor per `growEveryMs` while sync uses at least 80% of its limit. Default 1.25. */
  growBy?: number;
  /** Default 60 s. */
  growEveryMs?: number;
  /** No growth this long after a refusal. Default 10 min. */
  freezeMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      Math.max(0, ms),
    );
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** A refusal of a per-minute quota (Gmail `totalQueryCostPerMinutePerUser` and the like). */
export function isPerMinuteQuota(quotaLimit: string | undefined): boolean {
  return quotaLimit !== undefined && /perminute/i.test(quotaLimit);
}

export class QuotaWindow {
  /** The per-minute quota estimate (units per window). */
  perMinute: number;
  /** Per-minute refusals seen (for logs and tests). */
  refusals = 0;
  readonly #options: Required<Omit<QuotaWindowOptions, 'now' | 'sleep'>>;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Spent units, oldest first. */
  #entries: { at: number; units: number }[] = [];
  #sum = 0;
  #frozenUntil = Number.NEGATIVE_INFINITY;
  #growAt: number;

  constructor(options: QuotaWindowOptions) {
    this.#options = {
      windowMs: 60_000,
      growBy: 1.25,
      growEveryMs: 60_000,
      freezeMs: 10 * 60_000,
      ...options,
    };
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.perMinute = this.#clamp(options.perMinute);
    this.#growAt = this.#now() + this.#options.growEveryMs;
  }

  #clamp(value: number): number {
    return Math.min(this.#options.maxPerMinute, Math.max(this.#options.minPerMinute, value));
  }

  #prune(now: number): void {
    const from = now - this.#options.windowMs;
    let drop = 0;
    while (drop < this.#entries.length && this.#entries[drop]!.at <= from) {
      this.#sum -= this.#entries[drop]!.units;
      drop += 1;
    }
    if (drop > 0) this.#entries.splice(0, drop);
  }

  /** Units spent within the window now. */
  spent(): number {
    this.#prune(this.#now());
    return this.#sum;
  }

  /** The most sync may have in the window: its share of the estimate, less the reserve. */
  get syncLimit(): number {
    const { syncShare, reserve } = this.#options;
    return Math.max(0, Math.min(this.perMinute * syncShare, this.perMinute - reserve));
  }

  /** A request of `units` was sent (writes, drafts, sends, user fetches; sync via `takeSync`). */
  record(units: number): void {
    if (units <= 0) return;
    const now = this.#now();
    this.#prune(now);
    this.#entries.push({ at: now, units });
    this.#sum += units;
  }

  /** How long until `units` more fit under `limit` (0: now), as old requests leave the window. */
  waitMs(units: number, limit: number): number {
    const now = this.#now();
    this.#prune(now);
    let sum = this.#sum;
    if (sum + units <= limit) return 0;
    for (const entry of this.#entries) {
      sum -= entry.units;
      if (sum + units <= limit) return Math.max(1, entry.at + this.#options.windowMs - now + 1);
    }
    return this.#options.windowMs; // more than the limit on its own: one full window
  }

  /** Waits until sync may spend `units` without passing its limit, then records them. */
  async takeSync(units: number, signal?: AbortSignal): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      this.#grow();
      // A single request larger than the whole limit goes once the window is empty.
      const wait = this.waitMs(Math.min(units, this.syncLimit), this.syncLimit);
      if (wait === 0) {
        this.record(units);
        return;
      }
      await this.#sleep(wait, signal);
    }
  }

  /** How long sync waits now before its next request fits (0: it may go). */
  syncWaitMs(): number {
    return this.waitMs(1, this.syncLimit);
  }

  /**
   * The provider refused a request for this per-minute quota: the estimate becomes what the
   * window held (at most the limit the provider names), frozen for a while. Returns how long
   * sync waits for old requests to leave the window.
   */
  refused(limitValue?: number): number {
    const now = this.#now();
    this.refusals += 1;
    const held = this.spent();
    const named = limitValue !== undefined && limitValue > 0 ? limitValue : Infinity;
    this.perMinute = this.#clamp(Math.min(this.perMinute, held, named));
    this.#frozenUntil = now + this.#options.freezeMs;
    this.#growAt = now + this.#options.freezeMs;
    return this.syncWaitMs();
  }

  /** Grows the estimate while sync uses it, a step per interval, after any freeze. */
  #grow(): void {
    const now = this.#now();
    if (now < this.#frozenUntil || now < this.#growAt) return;
    this.#growAt = now + this.#options.growEveryMs;
    if (this.spent() < this.syncLimit * 0.8) return;
    this.perMinute = this.#clamp(this.perMinute * this.#options.growBy);
  }
}
