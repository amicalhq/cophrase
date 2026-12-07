// SPDX-License-Identifier: AGPL-3.0-only

// A per-mailbox gate on requests in flight, shared by every adapter that talks to the same
// provider limit. Gmail limits concurrent requests per user (a request over the limit is refused
// with 429 "Too many concurrent requests", and every part of an HTTP batch counts), separately
// from its quota units; Google Calendar has its own limit (its own gate). Outlook allows four
// concurrent requests per app and mailbox across mail and calendar, so the Graph mail and
// calendar adapters of a mailbox share one gate (`GRAPH_GATE_OPTIONS`), injected by the host.
// Reads and writes of one mailbox share the gate, so a backfill's parallel reads cannot take
// every slot a write needs:
//
// - Reads use at most `maxInFlight - reservedForWrites` slots; writes may use all of them, and a
//   waiting write starts before any waiting read.
// - A concurrency refusal narrows reads (halved, at least one; refusals within a second count
//   once, as several requests refused together are one signal) and, for `holdMs`, lets writes go
//   alone: a write waits (at most `maxDrainMs`) for reads in flight to finish and new reads wait
//   while writes run. Reads widen again by one slot every `stepMs` once `holdMs` passed without
//   another cut. A rate throttle is not the gate's business (that is quota pacing).
// - An HTTP batch is sent in chunks of at most `slots(kind)` parts (see GmailHttp.batch).
// - Sends (`drafts.send`, `messages.send`) have their own allowance outside the read and write
//   slots (`sendSlots`, one by default: one send at a time per mailbox), so a send never waits
//   for triage writes or a backfill, and never takes a write slot. They also go while writes go
//   alone; a refused send is not retried inside the call (the send pipeline decides).

export type GateKind = 'read' | 'write' | 'send';

/**
 * Graph: four requests in flight per app and mailbox (mail and calendar together), one of them
 * kept for writes. Graph sends are ordinary writes (no separate allowance: it would exceed four).
 */
export const GRAPH_GATE_OPTIONS = {
  maxInFlight: 4,
  reservedForWrites: 1,
} as const satisfies RequestGateOptions;

export interface RequestGateOptions {
  /** Requests in flight per mailbox, reads and writes together. Default 10. */
  maxInFlight?: number;
  /** Slots reads never take. Default 2. */
  reservedForWrites?: number;
  /** After a concurrency refusal: how long writes go alone and reads stay narrowed. Default 10 s. */
  holdMs?: number;
  /** Longest a write waits for reads in flight to drain while writes go alone. Default 2 s. */
  maxDrainMs?: number;
  /** Reads widen by one slot per this interval after the hold. Default 2 s. */
  stepMs?: number;
  /** Sends in flight at once, outside `maxInFlight`. Default 1. */
  sendSlots?: number;
  now?: () => number;
}

interface Waiter {
  kind: GateKind;
  weight: number;
  since: number;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: () => void;
}

export class RequestGate {
  readonly maxInFlight: number;
  readonly maxReads: number;
  readonly sendSlots: number;
  readonly #holdMs: number;
  readonly #maxDrainMs: number;
  readonly #stepMs: number;
  readonly #now: () => number;
  #reads = 0;
  #writes = 0;
  #sends = 0;
  #readLimit: number;
  /** Until when writes go alone (after a concurrency refusal). */
  #aloneUntil = 0;
  /** When reads were last narrowed (refusals within a second count once). */
  #lastCutAt = Number.NEGATIVE_INFINITY;
  /** When reads next widen by a slot. */
  #widenAt = 0;
  #waiters: Waiter[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Concurrency refusals seen (for logs and tests). */
  refusals = 0;

  constructor(options: RequestGateOptions = {}) {
    this.maxInFlight = Math.max(1, options.maxInFlight ?? 10);
    this.maxReads = Math.max(
      1,
      this.maxInFlight -
        Math.max(0, Math.min(this.maxInFlight - 1, options.reservedForWrites ?? 2)),
    );
    this.#holdMs = options.holdMs ?? 10_000;
    this.#maxDrainMs = options.maxDrainMs ?? 2_000;
    this.#stepMs = options.stepMs ?? 2_000;
    this.sendSlots = Math.max(1, options.sendSlots ?? 1);
    this.#now = options.now ?? Date.now;
    this.#readLimit = this.maxReads;
  }

  /** Reads allowed in flight now. */
  get readLimit(): number {
    this.#widen();
    return this.#readLimit;
  }

  /** The most requests of `kind` that may be in flight at once (an HTTP batch's chunk size). */
  slots(kind: GateKind): number {
    return kind === 'read' ? this.maxReads : kind === 'send' ? this.sendSlots : this.maxInFlight;
  }

  get inFlight(): { reads: number; writes: number; sends: number } {
    return { reads: this.#reads, writes: this.#writes, sends: this.#sends };
  }

  /**
   * Waits for slots and resolves to their release (call it once the response arrived). `weight`
   * is the number of requests the provider counts (HTTP batch parts), capped at the gate's size.
   */
  acquire(kind: GateKind, weight = 1, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    const need = Math.max(1, Math.min(weight, this.slots(kind)));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        kind,
        weight: need,
        since: this.#now(),
        resolve,
        reject,
        signal,
        onAbort: () => {
          this.#waiters = this.#waiters.filter((w) => w !== waiter);
          reject(signal?.reason as Error);
          this.#pump();
        },
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      this.#waiters.push(waiter);
      this.#pump();
    });
  }

  /** The provider refused a request for too many in flight: narrow reads, writes go alone. */
  refused(): void {
    this.refusals += 1;
    const now = this.#now();
    if (now - this.#lastCutAt < 1000) return;
    this.#lastCutAt = now;
    this.#widen();
    this.#readLimit = Math.max(1, Math.floor(this.#readLimit / 2));
    this.#aloneUntil = now + this.#holdMs;
    this.#widenAt = now + this.#holdMs;
    this.#pump();
  }

  #widen(): void {
    if (this.#readLimit >= this.maxReads) return;
    const now = this.#now();
    if (now < this.#widenAt) return;
    const steps = 1 + Math.floor((now - this.#widenAt) / this.#stepMs);
    this.#readLimit = Math.min(this.maxReads, this.#readLimit + steps);
    this.#widenAt += steps * this.#stepMs;
  }

  #canStart(waiter: Waiter, now: number): boolean {
    if (waiter.kind === 'send') return this.#sends + waiter.weight <= this.sendSlots;
    const total = this.#reads + this.#writes;
    const alone = now < this.#aloneUntil;
    if (waiter.kind === 'write') {
      if (total + waiter.weight > this.maxInFlight) return false;
      // Writes go alone: reads in flight drain first, for a bounded time.
      return !alone || this.#reads === 0 || now - waiter.since >= this.#maxDrainMs;
    }
    if (alone && this.#writes > 0) return false;
    return (
      this.#reads + waiter.weight <= this.#readLimit && total + waiter.weight <= this.maxInFlight
    );
  }

  #pump(): void {
    this.#widen();
    const now = this.#now();
    // Sends on their own allowance, then writes (in arrival order), then reads, but no read
    // while a write waits.
    for (const waiter of this.#waiters.filter((w) => w.kind === 'send')) {
      if (!this.#canStart(waiter, now)) break;
      this.#start(waiter);
    }
    const writes = this.#waiters.filter((w) => w.kind === 'write');
    for (const waiter of writes) {
      if (!this.#canStart(waiter, now)) break;
      this.#start(waiter);
    }
    if (!this.#waiters.some((w) => w.kind === 'write')) {
      for (const waiter of this.#waiters.filter((w) => w.kind === 'read')) {
        if (!this.#canStart(waiter, now)) break;
        this.#start(waiter);
      }
    }
    this.#schedule(now);
  }

  /** Wakes the gate when a write's drain wait ends or reads may widen. */
  #schedule(now: number): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (this.#waiters.length === 0) return;
    const deadlines: number[] = [];
    const write = this.#waiters.find((w) => w.kind === 'write');
    if (write && this.#reads > 0) deadlines.push(write.since + this.#maxDrainMs);
    if (now < this.#aloneUntil) deadlines.push(this.#aloneUntil);
    if (this.#readLimit < this.maxReads) deadlines.push(this.#widenAt);
    const next = Math.min(...deadlines.filter((at) => at > now));
    if (!Number.isFinite(next)) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#pump();
    }, next - now);
    this.#timer.unref?.();
  }

  #start(waiter: Waiter): void {
    this.#waiters = this.#waiters.filter((w) => w !== waiter);
    waiter.signal?.removeEventListener('abort', waiter.onAbort);
    this.#count(waiter.kind, waiter.weight);
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      this.#count(waiter.kind, -waiter.weight);
      this.#pump();
    });
  }

  #count(kind: GateKind, delta: number): void {
    if (kind === 'read') this.#reads += delta;
    else if (kind === 'write') this.#writes += delta;
    else this.#sends += delta;
  }
}
