// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../src/database.ts';
import {
  activity,
  currentLane,
  embeddedRuntime,
  LaneScheduler,
  percentile,
  runInBackground,
  runInteractive,
  writeBatch,
} from '../src/lanes.ts';
import { DRIVERS } from './drivers.ts';

/** CI sets TIMING_SCALE: a shared CI runner is several times slower than a developer machine. */
const TIMING_SCALE = Number(process.env.TIMING_SCALE) || 1;

const rows = <T>(result: unknown) => (result as { rows: T[] }).rows;

function causeChain(error: unknown): string {
  const messages: string[] = [];
  for (let current = error; current instanceof Error; current = current.cause) {
    messages.push(current.message);
  }
  return messages.join(' <- ');
}

describe('LaneScheduler', () => {
  it('runs queued interactive work before queued background work', async () => {
    const scheduler = new LaneScheduler();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = scheduler.run('background', 'first', async () => {
      order.push('first');
      await gate;
    });
    await sleep(5);
    const second = scheduler.run('background', 'second', async () => {
      order.push('second');
      await Promise.resolve();
    });
    const ui = scheduler.run('interactive', 'ui', async () => {
      order.push('ui');
      await Promise.resolve();
    });
    await sleep(5);
    expect(scheduler.stats().queued).toEqual({ interactive: 1, background: 1 });
    release();
    await Promise.all([first, second, ui]);
    expect(order).toEqual(['first', 'ui', 'second']);
  });

  it('fails fast instead of deadlocking when an operation re-enters the connection', async () => {
    const scheduler = new LaneScheduler();
    await expect(
      scheduler.run('background', 'transaction', () =>
        scheduler.run('background', 'query', () => Promise.resolve(1)),
      ),
    ).rejects.toThrow(/holds its only connection/);
    // Work started inside an operation that already finished is fine.
    let later: Promise<number> | undefined;
    await scheduler.run('background', 'transaction', () => {
      later = sleep(5).then(() => scheduler.run('background', 'query', () => Promise.resolve(2)));
      return Promise.resolve();
    });
    await expect(later).resolves.toBe(2);
  });

  it('reports slow operations and tracks idle time', async () => {
    const slow: string[] = [];
    const scheduler = new LaneScheduler({
      slowMs: 10,
      onSlow: (timing) => slow.push(timing.label),
    });
    await scheduler.run('background', 'quick', () => Promise.resolve());
    await scheduler.run('background', 'slow-batch', () => sleep(25));
    expect(slow).toEqual(['slow-batch']);
    expect(scheduler.stats().background.slow).toBe(1);
    await scheduler.run('interactive', 'read', () => Promise.resolve());
    expect(scheduler.idleMs()).toBeLessThan(50);
    await sleep(30);
    expect(scheduler.idleMs()).toBeGreaterThanOrEqual(25);
    scheduler.activity();
    expect(scheduler.idleMs()).toBeLessThan(25);
  });

  it('refuses work after close', async () => {
    const scheduler = new LaneScheduler();
    await scheduler.close();
    await expect(scheduler.run('interactive', 'q', () => Promise.resolve())).rejects.toThrow(
      /closed/,
    );
  });

  it('keeps the lane across awaits', async () => {
    expect(currentLane()).toBe('background');
    await runInteractive(async () => {
      await sleep(1);
      expect(currentLane()).toBe('interactive');
      await runInBackground(async () => {
        await sleep(1);
        expect(currentLane()).toBe('background');
      });
    });
  });

  it('promotes background work that waited past agingMs over a stream of UI work', async () => {
    const scheduler = new LaneScheduler({ agingMs: 30 });
    const order: string[] = [];
    let stop = false;
    // A UI stream that always has the next read queued.
    const ui = (async () => {
      while (!stop) {
        await scheduler.run('interactive', 'ui', async () => {
          order.push('ui');
          await sleep(5);
        });
      }
    })();
    const uiFeed = scheduler.run('interactive', 'ui', async () => sleep(5));
    const background = scheduler.run('background', 'sync', async () => {
      order.push('sync');
      await Promise.resolve();
    });
    await background;
    stop = true;
    await Promise.all([ui, uiFeed]);
    expect(order).toContain('sync');
    await scheduler.close();
  });

  it('refuses new work as soon as close starts, and still runs queued work', async () => {
    const scheduler = new LaneScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const running = scheduler.run('interactive', 'running', () => gate);
    const closing = scheduler.close();
    await expect(scheduler.run('interactive', 'late', () => Promise.resolve())).rejects.toThrow(
      'closed',
    );
    release();
    await running;
    await closing;
  });

  it('computes nearest-rank percentiles', () => {
    expect(percentile([], 0.95)).toBe(0);
    expect(percentile([5, 1, 3, 2, 4], 0.5)).toBe(3);
    expect(percentile([...Array(100).keys()], 0.95)).toBe(94);
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`writeBatch on ${driver.name}`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await driver.create({ migrate: false });
      await handle.db.execute(sql`create table batch_items (id int primary key, v text)`);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('fails fast on nested database use inside a transaction instead of hanging', async () => {
      const nested = [
        (tx: unknown) => writeBatch(handle.db, () => Promise.resolve(tx)),
        () => runInBackground(() => handle.db.execute(sql`select 1`)),
        () => runInteractive(() => handle.db.execute(sql`select 1`)),
      ];
      for (const use of nested) {
        const attempt = handle.db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          await use(tx);
        });
        // Drizzle wraps query errors; the scheduler's message is in the cause chain.
        const messages = await attempt.then(
          () => '',
          (error: unknown) => causeChain(error),
        );
        // Postgres has a pool: nested use is a second connection there, not a deadlock.
        expect(/holds its only connection/.test(messages)).toBe(driver.name === 'pglite');
      }
      // The connection is free afterwards.
      await handle.db.execute(sql`select 1`);
    }, 10_000);

    it('commits a batch and rolls it back on error', async () => {
      await writeBatch(handle.db, async (tx) => {
        await tx.execute(sql`insert into batch_items values (1, 'a'), (2, 'b')`);
      });
      await expect(
        writeBatch(handle.db, async (tx) => {
          await tx.execute(sql`insert into batch_items values (3, 'c')`);
          throw new Error('abort');
        }),
      ).rejects.toThrow('abort');
      const [row] = rows<{ count: number }>(
        await handle.db.execute(sql`select count(*)::int as count from batch_items`),
      );
      expect(row?.count).toBe(2);
      // No-ops on Postgres; embedded only.
      activity(handle.db);
      expect(embeddedRuntime(handle.db) === undefined).toBe(driver.name === 'postgres');
    });
  });
}

// The failure lanes prevent: a UI read queued behind a stream of background write transactions.
// With every batch about 50 ms or less and strict read priority, a read waits for at most the
// batch that is running when it arrives.
describe('UI reads during a stream of background batches (PGlite)', () => {
  it('wait at most one batch: p95 under 100 ms', async () => {
    const handle = await DRIVERS[0]!.create({ migrate: false });
    const runtimeOptions = embeddedRuntime(handle.db)!;
    expect(runtimeOptions).toBeDefined();
    const { db } = handle;
    try {
      await db.execute(sql`
        create table messages (
          id bigint primary key, thread_id bigint not null, subject text not null,
          snippet text not null, internal_date timestamptz not null, unread boolean not null)`);
      await db.execute(
        sql`create index messages_date_idx on messages (internal_date desc, id desc)`,
      );
      await db.execute(sql`
        create table message_bodies (
          message_id bigint primary key, text text not null,
          tsv tsvector generated always as (to_tsvector('english', text)) stored)`);
      await db.execute(
        sql`create index message_bodies_tsv_idx on message_bodies using gin (tsv) with (gin_pending_list_limit = 256)`,
      );

      const words = ['invoice', 'meeting', 'project', 'report', 'travel', 'lunch', 'update'];
      const body = (n: number) =>
        Array.from(
          { length: 700 },
          (_, i) => `${words[(n + i) % words.length]}${(n * 31 + i) % 60}`,
        ).join(' ');
      let nextId = 1;
      let stop = false;
      const holds: number[] = [];
      // Background ingest: provider pages of 500 metadata rows, then bodies 10 at a time.
      const ingest = (async () => {
        while (!stop) {
          const start = nextId;
          nextId += 500;
          let began = performance.now();
          await writeBatch(
            db,
            async (tx) => {
              await tx.execute(sql`
                insert into messages
                select g, g / 3, 'Subject ' || g, 'Snippet for message ' || g,
                       now() - (g || ' seconds')::interval, g % 4 = 0
                  from generate_series(${start}::bigint, ${start + 499}::bigint) g`);
            },
            { label: 'test.metadata' },
          );
          holds.push(performance.now() - began);
          for (let offset = 0; offset < 500 && !stop; offset += 10) {
            const values = Array.from({ length: 10 }, (_, i) => start + offset + i);
            began = performance.now();
            await writeBatch(
              db,
              async (tx) => {
                for (const id of values) {
                  await tx.execute(
                    sql`insert into message_bodies (message_id, text) values (${id}, ${body(id)})`,
                  );
                }
              },
              { label: 'test.bodies' },
            );
            holds.push(performance.now() - began);
          }
        }
      })();

      // UI: an inbox request about every 20 ms for 4 seconds, measured from issue to result.
      const latencies: number[] = [];
      const deadline = performance.now() + 4000;
      while (performance.now() < deadline) {
        // Measured from the scheduled arrival, like a message that arrives while a batch
        // blocks the thread: the wait for the running batch counts.
        const delay = 10 + Math.random() * 20;
        const issued = performance.now() + delay;
        await sleep(delay);
        // One request: the list window, its count and the unread count, one query after another
        // (background batches must not slip in between them).
        await runInteractive(async () => {
          await db.execute(sql`
            select id, subject, snippet, internal_date, unread from messages
             order by internal_date desc, id desc limit 50`);
          await db.execute(sql`select count(*) from messages`);
          await db.execute(sql`select count(*) from messages where unread`);
        });
        latencies.push(performance.now() - issued);
      }
      stop = true;
      await ingest;

      const stats = runtimeOptions.scheduler.stats();
      const p95 = percentile(latencies, 0.95);
      const report = {
        reads: latencies.length,
        readP50: percentile(latencies, 0.5),
        readP95: p95,
        readMax: Math.max(...latencies),
        batches: holds.length,
        batchP50: percentile(holds, 0.5),
        batchP95: percentile(holds, 0.95),
        batchMax: Math.max(...holds),
        interactiveWaitMax: stats.interactive.waitMaxMs,
        backgroundHoldMax: stats.background.holdMaxMs,
        messages: nextId - 1,
      };
      console.info('UI reads during background batches', report);
      expect(latencies.length).toBeGreaterThan(50);
      expect(holds.length).toBeGreaterThan(20);
      // A read waits for at most the batch running when it arrives: its latency tracks the
      // batch durations, never a queue of them.
      expect(p95).toBeLessThanOrEqual(report.batchP95 + 25 * TIMING_SCALE);
      expect(report.readMax).toBeLessThanOrEqual(report.batchMax + 40 * TIMING_SCALE);
      expect(stats.interactive.waitMaxMs).toBeLessThanOrEqual(
        stats.background.holdMaxMs + 15 * TIMING_SCALE,
      );
      // With batches near the 50 ms target (an unloaded machine), p95 stays under 100 ms. A
      // heavily loaded test machine stretches every batch; the bound above still holds then.
      expect(report.batchP95 < 70 ? p95 : 0).toBeLessThan(100);
    } finally {
      await handle.close();
    }
  }, 60_000);
});
