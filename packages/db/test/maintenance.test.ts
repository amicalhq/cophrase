// SPDX-License-Identifier: AGPL-3.0-only

import { sql } from 'drizzle-orm';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseHandle } from '../src/database.ts';
import { activity, writeBatch } from '../src/lanes.ts';
import { startMaintenance } from '../src/maintenance.ts';
import { createTestPostgres, testPostgresUrl } from '../src/testing.ts';

const MB = 1024 * 1024;

function walBytes(dataDir: string): number {
  const dir = join(dataDir, 'pg_wal');
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .reduce((sum, path) => sum + statSync(path).size, 0);
}

function dirBytes(dir: string): number {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((entry) => join(dir, entry))
    .filter((path) => statSync(path).isFile())
    .reduce((sum, path) => sum + statSync(path).size, 0);
}

async function createItems(handle: DatabaseHandle) {
  await handle.db.execute(sql`
    create table items (
      id bigint primary key, mailbox int not null, subject text not null, body text not null,
      updated_at timestamptz not null default now())`);
  await handle.db.execute(sql`create index items_mailbox_idx on items (mailbox, id desc)`);
}

/**
 * 500 rows of about 2 KB each per transaction, like one provider page of metadata. The body
 * is hex digests, which pglz cannot shrink much, so the WAL is about as large as the data.
 */
async function ingest(handle: DatabaseHandle, from: number, count: number, onBatch?: () => void) {
  for (let start = from; start < from + count; start += 500) {
    await writeBatch(
      handle.db,
      async (tx) => {
        await tx.execute(sql`
          insert into items (id, mailbox, subject, body)
          select g, g % 7, 'Subject ' || g,
                 (select string_agg(md5(g::text || ':' || i), '') from generate_series(1, 64) i)
            from generate_series(${start}::bigint, ${start + 499}::bigint) g`);
      },
      { label: 'test.ingest' },
    );
    onBatch?.();
    // A real sync waits on the network between pages; yielding here lets timers (the
    // maintenance scheduler) run between batches as they would in the app.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Benchmarks (100k rows) run only with PERF=1: they need up to 1.5 GB of disk and memory. */
const PERF = process.env.PERF === '1';
/** Disk and memory cap for the benchmark; the ingest aborts past it. */
const RESOURCE_CAP_BYTES = 1.5 * 1024 * MB;

interface WalRun {
  maxWalMb: number;
  walAfterFinalCheckpointMb: number;
  dataDirMb: number;
  checkpoints: number;
  rowsPerSecond: number;
  /** Longest a background operation held the connection (what a UI read can wait for). */
  holdMaxMs: number;
}

/** Ingests `rows` rows into a fresh data directory under $TMPDIR, with or without maintenance. */
async function walRun(
  rows: number,
  checkpointWalBytes: number | false,
  tickMs = 50,
): Promise<WalRun> {
  const dataDir = mkdtempSync(join(tmpdir(), 'cophrase-wal-'));
  let handle: DatabaseHandle | undefined;
  try {
    handle = await createDatabase({ dataDir });
    const opened = handle;
    await createItems(opened);
    await opened.runtime!.connection.exec('CHECKPOINT');
    const checkpoints: number[] = [];
    const maintenance =
      checkpointWalBytes === false
        ? undefined
        : startMaintenance(opened.db, {
            tickMs,
            idleMs: 0,
            checkpointWalBytes,
            vacuumScanEveryMs: 60_000,
            log: {
              info: (obj) => {
                if ('walBytes' in obj) checkpoints.push(Number(obj.walBytes));
              },
              warn: () => {},
            },
          });
    let maxWal = 0;
    let batches = 0;
    const started = performance.now();
    await ingest(opened, 0, rows, () => {
      batches += 1;
      if (batches % 10 !== 0) return;
      maxWal = Math.max(maxWal, walBytes(dataDir));
      const disk = dirBytes(dataDir);
      const rss = process.memoryUsage().rss;
      if (disk > RESOURCE_CAP_BYTES || rss > RESOURCE_CAP_BYTES) {
        throw new Error(`resource cap exceeded: disk ${disk / MB} MB, rss ${rss / MB} MB`);
      }
    });
    const ingestMs = performance.now() - started;
    maxWal = Math.max(maxWal, walBytes(dataDir));
    await maintenance?.stop();
    await opened.runtime!.connection.exec('CHECKPOINT');
    return {
      maxWalMb: maxWal / MB,
      walAfterFinalCheckpointMb: walBytes(dataDir) / MB,
      dataDirMb: Math.round(dirBytes(dataDir) / MB),
      checkpoints: checkpoints.length,
      rowsPerSecond: Math.round(rows / (ingestMs / 1000)),
      holdMaxMs: Math.round(opened.runtime!.scheduler.stats().background.holdMaxMs),
    };
  } finally {
    await handle?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe('embedded maintenance', () => {
  it('checkpoints as WAL accumulates during an ingest', async () => {
    // 10k rows write about 20 MB of WAL; checkpoint every 2 MB.
    const managed = await walRun(10_000, 2 * MB, 5);
    expect(managed.checkpoints).toBeGreaterThan(2);
    expect(managed.dataDirMb).toBeLessThan(200);
  });

  it.runIf(PERF)(
    'keeps the WAL bounded during a 100k-row ingest (PERF=1)',
    async () => {
      // The same ingest twice, one after the other (each directory is deleted before the next).
      const without = await walRun(100_000, false);
      const managed = await walRun(100_000, 32 * MB);
      console.info('WAL during a 100k-row ingest (2 KB rows, 500 per transaction)', {
        without,
        managed,
      });
      // PGlite never checkpoints on its own: every segment stays.
      expect(without.maxWalMb).toBeGreaterThan(100);
      expect(managed.checkpoints).toBeGreaterThan(2);
      // Bounded by the checkpoint threshold plus the recycled segments min/max_wal_size keep.
      expect(managed.maxWalMb).toBeLessThan(160);
      expect(managed.maxWalMb * 2).toBeLessThan(without.maxWalMb);
    },
    600_000,
  );

  it('vacuums tables with many dead rows, only while the UI is idle', async () => {
    const handle = await createDatabase({ memory: true });
    try {
      await createItems(handle);
      await ingest(handle, 0, 5_000);
      await writeBatch(handle.db, (tx) =>
        tx.execute(sql`update items set subject = subject || '!' where id < 4000`),
      );
      // Table statistics reach pg_stat_user_tables with a delay of about a second.
      await sleep(1200);
      await handle.db.execute(sql`select 1`);
      const maintenance = startMaintenance(handle.db, {
        tickMs: 60_000,
        idleMs: 500,
        vacuumScanEveryMs: 0,
      });
      activity(handle.db);
      expect(await maintenance.tick()).toEqual([]);
      await sleep(600);
      const actions = await maintenance.tick();
      expect(actions.map((action) => [action.kind, action.table])).toContainEqual([
        'vacuum',
        'public.items',
      ]);
      await maintenance.stop();
    } finally {
      await handle.close();
    }
  });

  it('checkpoints past the hard WAL limit even while the UI is active', async () => {
    const handle = await createDatabase({ memory: true });
    try {
      await createItems(handle);
      await handle.runtime!.connection.exec('CHECKPOINT');
      await ingest(handle, 0, 5_000);
      const maintenance = startMaintenance(handle.db, {
        tickMs: 60_000,
        idleMs: 60_000,
        forceCheckpointWalBytes: MB,
      });
      activity(handle.db);
      const [action] = await maintenance.tick();
      expect(action).toMatchObject({ kind: 'checkpoint', forced: true });
      expect(await maintenance.walSinceCheckpoint()).toBeLessThan(MB);
      await maintenance.stop();
    } finally {
      await handle.close();
    }
  });

  it.skipIf(testPostgresUrl() === undefined)('is a no-op on Postgres', async () => {
    const handle = await createTestPostgres({ migrate: false });
    try {
      const maintenance = startMaintenance(handle.db);
      expect(await maintenance.tick()).toEqual([]);
      expect(await maintenance.walSinceCheckpoint()).toBe(0);
      await maintenance.stop();
    } finally {
      await handle.close();
    }
  });
});
