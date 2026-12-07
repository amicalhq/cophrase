// SPDX-License-Identifier: AGPL-3.0-only

// Usage retention: `ai_usage` rows are kept 13 calendar months, then the daily job deletes them
// (its period crossed with the job clock).
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type { JobContext } from '@cophrase/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiUsage } from '../src/schema.ts';
import { PRUNE_USAGE_JOB, pruneUsageJob, usageCutoff } from '../src/runtime/usage-retention.ts';
import { AI_PARTS } from '../src/module.ts';
import { DRIVERS, createAiDatabase } from './helpers.ts';

describe('usage cutoff', () => {
  it('is 13 calendar months back, clamped to the shorter month', () => {
    expect(usageCutoff(Date.parse('2027-12-15T10:00:00Z'))).toEqual(
      new Date('2026-11-15T10:00:00Z'),
    );
    expect(usageCutoff(Date.parse('2028-03-31T00:00:00Z'))).toEqual(
      new Date('2027-02-28T00:00:00Z'),
    );
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai usage pruning (${driver.name})`, () => {
    let handle: DatabaseHandle;
    beforeAll(async () => {
      handle = await createAiDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('deletes rows older than 13 months and keeps the rest', async () => {
      const organizationId = newId('org');
      const userId = newId('usr');
      const row = (createdAt: string) => ({
        organizationId,
        userId,
        tier: 'fast' as const,
        kind: 'live' as const,
        model: 'model',
        outcome: 'ok' as const,
        createdAt: new Date(createdAt),
      });
      await handle.db
        .insert(aiUsage)
        .values([
          row('2026-01-10T00:00:00Z'),
          row('2026-01-20T00:00:00Z'),
          row('2026-06-01T00:00:00Z'),
        ]);
      const run = (at: string) =>
        pruneUsageJob({ batchSize: 1 }).handle({
          db: handle.db,
          job: {} as never,
          signal: new AbortController().signal,
          log: { info: () => {}, warn: () => {}, error: () => {} },
          notifyChanges: () => {},
          modules: [],
          runCommand: () => Promise.reject(new Error('no command runner')),
          deriveCommandId: () => Promise.reject(new Error('no command ids')),
          publish: () => {},
          now: () => Date.parse(at),
        } satisfies JobContext);
      const left = async () =>
        (await handle.db.select({ createdAt: aiUsage.createdAt }).from(aiUsage))
          .map((r) => r.createdAt.toISOString().slice(0, 10))
          .sort();
      await run('2027-02-09T00:00:00Z');
      expect(await left()).toEqual(['2026-01-10', '2026-01-20', '2026-06-01']);
      await run('2027-02-15T00:00:00Z');
      expect(await left()).toEqual(['2026-01-20', '2026-06-01']);
      await run('2027-07-02T00:00:00Z');
      expect(await left()).toEqual([]);
    });

    it('is one of the ai module’s daily jobs', () => {
      const runtime = AI_PARTS[0]!({} as never);
      expect(runtime.jobs?.[PRUNE_USAGE_JOB]?.schedule).toEqual({ everyMs: 86_400_000 });
    });
  });
}
