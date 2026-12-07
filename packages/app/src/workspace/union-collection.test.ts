// SPDX-License-Identifier: AGPL-3.0-only

// One collection over every workspace's: rows tagged with their workspace, ready once every
// source is, and a workspace that leaves takes its rows along.
import type { SyncedCollection, SyncStatus } from '@cophrase/client';
import type { Id } from '@cophrase/ids';
import { createCollection } from '@tanstack/react-db';
import { describe, expect, it } from 'vitest';
import { createUnionCollection, type UnionSource } from './union-collection.ts';

interface Row {
  id: string;
  name: string;
}

function source(organizationId: string, rows: Row[]) {
  let status: SyncStatus = { state: 'live', ready: false, lastError: undefined, observedSeq: '0' };
  const listeners = new Set<() => void>();
  let control: { write: (row: Row) => void; ready: () => void } | undefined;
  const collection = createCollection<Row, string>({
    id: `rows:${organizationId}`,
    getKey: (row) => row.id,
    startSync: true,
    gcTime: 0,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin();
        for (const row of rows) write({ type: 'insert', value: row });
        void commit();
        markReady();
        control = {
          write: (row) => {
            begin();
            write({ type: 'insert', value: row });
            void commit();
          },
          ready: () => {
            status = { ...status, ready: true };
            for (const listener of listeners) listener();
          },
        };
      },
    },
    utils: {
      status: {
        get: () => status,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      pull: () => Promise.resolve(),
      resync: () => Promise.resolve(),
      isOwnCommand: () => false,
      stats: () => ({ snapshots: 0, feedReads: 0, appliedChanges: 0, skippedStale: 0, echoes: 0 }),
    },
  }) as unknown as SyncedCollection<Row, string>;
  return {
    entry: { organizationId: organizationId as Id<'org'>, collection } satisfies UnionSource<
      Row,
      string
    >,
    control: () => control!,
  };
}

describe('union collection', () => {
  it('tags rows, waits for every source, and drops a source’s rows when it leaves', async () => {
    const a = source('org_a', [{ id: 'r1', name: 'one' }]);
    const b = source('org_b', [{ id: 'r2', name: 'two' }]);
    let sources = [a.entry, b.entry];
    const listeners = new Set<() => void>();
    const union = createUnionCollection<Row, string>({
      id: 'rows:all',
      getKey: (row) => row.id,
      sources: () => sources,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    // Sync starts with the collection; ready waits for every source.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(union.state.get('r1')).toMatchObject({ name: 'one', organizationId: 'org_a' });
    expect(union.state.get('r2')).toMatchObject({ name: 'two', organizationId: 'org_b' });
    expect(union.utils.status.get().ready).toBe(false);
    a.control().ready();
    b.control().ready();
    expect(union.utils.status.get().ready).toBe(true);
    await union.preload();

    b.control().write({ id: 'r3', name: 'three' });
    expect(union.state.get('r3')).toMatchObject({ organizationId: 'org_b' });

    sources = [a.entry];
    for (const listener of listeners) listener();
    expect(union.state.has('r2')).toBe(false);
    expect(union.state.has('r3')).toBe(false);
    expect(union.state.has('r1')).toBe(true);
  });
});
