// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { RequestGate } from './gate.ts';

const flush = () => new Promise((resolve) => setImmediate(resolve));

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** Starts an acquire and records when it resolves. */
function track(gate: RequestGate, kind: 'read' | 'write', weight = 1) {
  const entry: { release: (() => void) | null } = { release: null };
  void gate.acquire(kind, weight).then((release) => {
    entry.release = release;
  });
  return entry;
}

describe('request gate', () => {
  it('keeps slots free for writes: reads stop short of the limit, writes use it', async () => {
    const gate = new RequestGate({ maxInFlight: 4, reservedForWrites: 2 });
    const reads = [track(gate, 'read'), track(gate, 'read'), track(gate, 'read')];
    await flush();
    expect(reads.map((r) => r.release !== null)).toEqual([true, true, false]);
    const writes = [track(gate, 'write'), track(gate, 'write'), track(gate, 'write')];
    await flush();
    expect(writes.map((w) => w.release !== null)).toEqual([true, true, false]);
    // A waiting write goes before the waiting read.
    reads[0]!.release!();
    await flush();
    expect(writes[2]!.release).not.toBeNull();
    expect(reads[2]!.release).toBeNull();
    writes[0]!.release!();
    await flush();
    expect(reads[2]!.release).not.toBeNull();
  });

  it('counts a batch by its parts, capped at the gate size', async () => {
    const gate = new RequestGate({ maxInFlight: 4, reservedForWrites: 1 });
    const batch = track(gate, 'write', 50);
    await flush();
    expect(batch.release).not.toBeNull();
    expect(gate.inFlight).toEqual({ reads: 0, writes: 4, sends: 0 });
    const read = track(gate, 'read');
    await flush();
    expect(read.release).toBeNull();
    batch.release!();
    batch.release!(); // idempotent
    await flush();
    expect(gate.inFlight).toEqual({ reads: 1, writes: 0, sends: 0 });
  });

  it('after a concurrency refusal narrows reads and lets writes go alone, then widens', async () => {
    const time = clock();
    const gate = new RequestGate({
      maxInFlight: 10,
      reservedForWrites: 2,
      holdMs: 10_000,
      maxDrainMs: 2_000,
      stepMs: 2_000,
      now: time.now,
    });
    const reads = Array.from({ length: 4 }, () => track(gate, 'read'));
    await flush();
    // Four refusals within a second (or one batch's parts) are one signal: halved once.
    for (let i = 0; i < 4; i += 1) gate.refused();
    expect(gate.readLimit).toBe(4);
    expect(gate.refusals).toBe(4);
    time.advance(1000);
    gate.refused();
    expect(gate.readLimit).toBe(2);
    const write = track(gate, 'write');
    await flush();
    // Writes go alone: it waits for the reads in flight to drain.
    expect(write.release).toBeNull();
    for (const read of reads) read.release!();
    await flush();
    expect(write.release).not.toBeNull();
    // While a write runs, reads wait.
    const read = track(gate, 'read');
    await flush();
    expect(read.release).toBeNull();
    write.release!();
    await flush();
    expect(read.release).not.toBeNull();
    read.release!();
    // Widening: one slot per step once the hold passed without another cut.
    time.advance(10_000);
    expect(gate.readLimit).toBe(3);
    time.advance(4_000);
    expect(gate.readLimit).toBe(5);
    time.advance(60_000);
    expect(gate.readLimit).toBe(8);
  });

  it('a write waits at most maxDrainMs for reads to drain', async () => {
    const gate = new RequestGate({ maxInFlight: 10, holdMs: 10_000, maxDrainMs: 30 });
    const read = track(gate, 'read');
    await flush();
    gate.refused();
    const write = track(gate, 'write');
    await flush();
    expect(write.release).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(write.release).not.toBeNull();
    expect(read.release).not.toBeNull();
  });

  it('rejects an aborted waiter and frees its place', async () => {
    const gate = new RequestGate({ maxInFlight: 1, reservedForWrites: 0 });
    const first = await gate.acquire('read');
    const abort = new AbortController();
    const waiting = gate.acquire('read', 1, abort.signal);
    abort.abort(new Error('stop'));
    await expect(waiting).rejects.toThrow('stop');
    first();
    const next = await gate.acquire('read');
    expect(gate.inFlight.reads).toBe(1);
    next();
  });
});
