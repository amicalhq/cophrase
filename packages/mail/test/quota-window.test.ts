// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { isPerMinuteQuota, QuotaWindow } from '../src/sync/quota-window.ts';

function clock() {
  let now = 0;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    sleep: (ms: number) => {
      now += ms;
      return Promise.resolve();
    },
  };
}

const options = {
  perMinute: 1000,
  minPerMinute: 200,
  maxPerMinute: 10_000,
  syncShare: 0.6,
  reserve: 300,
};

describe('QuotaWindow', () => {
  it('keeps sync under its share and the reserve, waiting for old units to leave', async () => {
    const time = clock();
    const window = new QuotaWindow({ ...options, ...time });
    expect(window.syncLimit).toBe(600);
    for (let index = 0; index < 120; index += 1) {
      await window.takeSync(5);
      time.advance(100);
    }
    // 600 units in 12 s; the next waits until the first request leaves the window.
    expect(window.spent()).toBe(600);
    const at = time.now();
    await window.takeSync(5);
    expect(time.now()).toBe(60_001);
    expect(time.now() - at).toBeGreaterThan(40_000);
    // Writes are recorded and never wait: the reserve is theirs.
    window.record(300);
    expect(window.spent()).toBe(900);
  });

  it('learns the quota from a refusal and tells sync how long to wait', () => {
    const time = clock();
    const window = new QuotaWindow({ ...options, ...time });
    window.record(400);
    time.advance(10_000);
    window.record(400);
    // Refused with 800 in the window (another client spends the rest): estimate 800, sync's
    // limit 480; the first 400 leave at 60 s.
    expect(window.refused(15_000)).toBe(50_001);
    expect(window.perMinute).toBe(800);
    expect(window.syncLimit).toBe(480);
    expect(window.refusals).toBe(1);
    expect(isPerMinuteQuota('totalQueryCostPerMinutePerUser')).toBe(true);
    expect(isPerMinuteQuota('concurrentRequests')).toBe(false);
    expect(isPerMinuteQuota(undefined)).toBe(false);
  });

  it('grows the estimate while sync uses it, not while idle, and not soon after a refusal', async () => {
    const time = clock();
    const window = new QuotaWindow({ ...options, ...time });
    time.advance(61_000);
    await window.takeSync(5); // idle window: no growth
    expect(window.perMinute).toBe(1000);
    time.advance(30_000);
    for (let index = 0; index < 100; index += 1) await window.takeSync(5);
    time.advance(30_000);
    await window.takeSync(5);
    // 500 units (≥ 80% of 600) in the window at the next step: a quarter more.
    expect(window.perMinute).toBe(1250);
    window.refused();
    const learned = window.perMinute;
    time.advance(5 * 60_000);
    for (let index = 0; index < 200; index += 1) await window.takeSync(5);
    expect(window.perMinute).toBe(learned);
  });
});
