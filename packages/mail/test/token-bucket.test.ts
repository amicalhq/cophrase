// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import {
  throttledWrite,
  WRITE_THROTTLE_HOLD_MAX_MS,
  WRITE_THROTTLE_SYNC_HOLD_MS,
} from '../src/sync/adapters.ts';
import { TokenBucket } from '../src/sync/token-bucket.ts';

function clock() {
  let now = 0;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: (ms: number) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
    sleeps,
  };
}

describe('TokenBucket', () => {
  it('a throttled write holds sync, at most one new hold per 30 s, never a zero pause', async () => {
    const time = clock();
    const bucket = new TokenBucket({ capacity: 10, refillPerSecond: 10, ...time });
    // Retry-After 0: priority paused for the floor, sync held for 10 s.
    expect(throttledWrite(bucket, 0)).toBe(true);
    expect(bucket.pausedUntil('priority')).toBe(500);
    expect(bucket.pausedUntil('background')).toBe(WRITE_THROTTLE_SYNC_HOLD_MS);
    // Throttled writes within 30 s do not renew the hold: sync runs again after it.
    await time.sleep(20_000);
    expect(throttledWrite(bucket, null)).toBe(false);
    expect(bucket.pausedUntil('background')).toBe(21_000); // the 1 s pause of both lanes only
    await time.sleep(10_000);
    expect(throttledWrite(bucket, null)).toBe(true);
    expect(bucket.pausedUntil('background')).toBe(30_000 + WRITE_THROTTLE_SYNC_HOLD_MS);
    expect(bucket.holds).toBe(2);
  });

  it('extends a running hold while writes stay throttled, and ends it once they landed', async () => {
    const time = clock();
    const bucket = new TokenBucket({ capacity: 10, refillPerSecond: 10, ...time });
    expect(throttledWrite(bucket, null)).toBe(true);
    await time.sleep(8000);
    // Refused again: extended to 10 s from now, never past 20 s after the start.
    expect(throttledWrite(bucket, null)).toBe(false);
    expect(bucket.pausedUntil('background')).toBe(18_000);
    await time.sleep(8000);
    throttledWrite(bucket, null);
    expect(bucket.pausedUntil('background')).toBe(WRITE_THROTTLE_HOLD_MAX_MS);
    expect(bucket.holds).toBe(1);
    // Writes still waiting: the hold stays; all landed: it ends now.
    bucket.writesSent(true);
    expect(bucket.pausedUntil('background')).toBe(WRITE_THROTTLE_HOLD_MAX_MS);
    bucket.writesSent(false);
    expect(bucket.pausedUntil('background')).toBe(17_000); // the 1 s pause of both lanes only
  });

  it('yields to a keypress until its write was sent, at most once per interval, and calms sync', async () => {
    const time = clock();
    const bucket = new TokenBucket({
      capacity: 10,
      refillPerSecond: 10,
      backgroundShare: 0.5,
      calmFactor: 0.5,
      ...time,
    });
    expect(bucket.syncRate).toBe(5);
    expect(bucket.userActed(4000, 10_000, 20_000)).toBe(true);
    expect(bucket.pausedUntil('background')).toBe(4000);
    expect(bucket.syncRate).toBe(2.5);
    bucket.writesSent(false);
    expect(bucket.pausedUntil('background')).toBe(0);
    // Another keypress within 10 s: calmer for longer, but no new pause.
    await time.sleep(5000);
    expect(bucket.userActed(4000, 10_000, 20_000)).toBe(false);
    expect(bucket.pausedUntil('background')).toBe(0);
    await time.sleep(20_000);
    expect(bucket.syncRate).toBe(5);
    expect(bucket.yields).toBe(1);
  });

  it('caps recovery below the rate a throttle episode began at, rising slowly', async () => {
    const time = clock();
    const bucket = new TokenBucket({
      capacity: 100,
      refillPerSecond: 100,
      adaptive: {
        start: 0.5,
        min: 0.05,
        step: 0.05,
        everyMs: 2000,
        quietMs: 15_000,
        ceiling: 0.7,
        ceilingStepMs: 30_000,
      },
      ...time,
    });
    bucket.throttled('background'); // at 0.5: cap 0.35, factor 0.25
    expect(bucket.syncRate).toBeCloseTo(25);
    await time.sleep(60_000);
    // Quiet for 45 s past the quiet period: the cap rose one step (30 s) by a quarter.
    expect(bucket.syncRate).toBeCloseTo(43.75);
    // A new episode lowers the cap to 70% of where it began.
    bucket.throttled('background'); // at 0.4375: cap 0.30625, factor 0.21875
    await time.sleep(40_000);
    expect(bucket.syncRate).toBeCloseTo(30.625);
  });

  it('allows a burst, then paces at the refill rate', async () => {
    const time = clock();
    const bucket = new TokenBucket({ capacity: 10, refillPerSecond: 5, ...time });
    await bucket.take(10);
    expect(time.sleeps).toEqual([]);
    await bucket.take(5);
    expect(time.now()).toBe(1000);
  });

  it('caps a cost at the capacity instead of waiting forever', async () => {
    const time = clock();
    const bucket = new TokenBucket({ capacity: 4, refillPerSecond: 4, ...time });
    await bucket.take(100);
    expect(time.now()).toBe(0);
  });

  it('pauses everything after a Retry-After', async () => {
    const time = clock();
    const bucket = new TokenBucket({ capacity: 10, refillPerSecond: 10, ...time });
    bucket.pause(3000);
    await bucket.take(1);
    expect(time.now()).toBeGreaterThanOrEqual(3000);
  });

  it('serves waiters in order and survives an aborted one', async () => {
    const time = clock();
    const bucket = new TokenBucket({ capacity: 1, refillPerSecond: 1, ...time });
    await bucket.take(1);
    const abort = new AbortController();
    abort.abort();
    await expect(bucket.take(1, abort.signal)).rejects.toThrow();
    await bucket.take(1);
    expect(time.now()).toBe(1000);
  });

  it('serves a waiting priority caller before waiting background ones', async () => {
    const time = clock();
    const bucket = new TokenBucket({ capacity: 1, refillPerSecond: 1, ...time });
    await bucket.take(1);
    const order: string[] = [];
    const background = [1, 2].map((n) =>
      bucket.take(1, undefined, 'background').then(() => order.push(`sync${n}`)),
    );
    const priority = bucket.take(1, undefined, 'priority').then(() => order.push('write'));
    await Promise.all([...background, priority]);
    expect(order).toEqual(['write', 'sync1', 'sync2']);
  });

  it("keeps sync within its share, so the priority lane's headroom stays free", async () => {
    const time = clock();
    const bucket = new TokenBucket({
      capacity: 10,
      refillPerSecond: 10,
      backgroundShare: 0.5,
      ...time,
    });
    // Background: 5 tokens burst, then 5 per second; charged in full (debt), never past it.
    await bucket.take(5);
    await bucket.take(5);
    expect(time.now()).toBe(1000);
    // The other half was left for priority callers: no wait.
    const before = time.now();
    await bucket.take(4, undefined, 'priority');
    expect(time.now()).toBe(before);
  });

  it('a throttled background call pauses only its lane', async () => {
    const time = clock();
    const bucket = new TokenBucket({
      capacity: 10,
      refillPerSecond: 10,
      backgroundShare: 0.5,
      ...time,
    });
    bucket.pause(30_000, 'background');
    await bucket.take(1, undefined, 'priority');
    expect(time.now()).toBe(0);
    await bucket.take(1, undefined, 'background');
    expect(time.now()).toBeGreaterThanOrEqual(30_000);
    bucket.pause(5_000, 'priority');
    const at = time.now();
    await bucket.take(1, undefined, 'priority');
    expect(time.now()).toBeGreaterThanOrEqual(at + 5_000);
  });

  it('paces the background lane adaptively: cut on throttling, recovered when quiet', () => {
    const time = clock();
    const bucket = new TokenBucket({
      capacity: 10,
      refillPerSecond: 10,
      backgroundShare: 0.5,
      adaptive: { start: 1, min: 0.1, step: 0.1, everyMs: 1000, quietMs: 5000 },
      ...time,
    });
    expect(bucket.syncRate).toBe(5);
    bucket.throttled('background');
    expect(bucket.syncRate).toBeCloseTo(2.5);
    // Several reads throttled together cut once.
    bucket.throttled('background');
    expect(bucket.syncRate).toBeCloseTo(2.5);
    // A throttled write cuts hard, to the floor at most.
    bucket.throttled('priority');
    expect(bucket.syncRate).toBeCloseTo(0.625);
    bucket.throttled('priority');
    expect(bucket.syncRate).toBeCloseTo(0.5);
    // Nothing during the quiet period, then a step per interval.
    void time.sleep(4000);
    expect(bucket.syncRate).toBeCloseTo(0.5);
    // Ticks at 5, 6 and 7 s count (the quiet period ended at 5 s).
    void time.sleep(3000);
    expect(bucket.syncRate).toBeCloseTo(2);
    void time.sleep(60_000);
    expect(bucket.syncRate).toBe(5);
  });

  it('starts an adaptive lane at its start factor and ramps up', () => {
    const time = clock();
    const bucket = new TokenBucket({
      capacity: 10,
      refillPerSecond: 10,
      backgroundShare: 0.5,
      adaptive: { start: 0.5, step: 0.1, everyMs: 1000 },
      ...time,
    });
    expect(bucket.syncRate).toBeCloseTo(2.5);
    void time.sleep(2000);
    expect(bucket.syncRate).toBeCloseTo(3.5);
  });
});
