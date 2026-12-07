// SPDX-License-Identifier: AGPL-3.0-only

// One read-only collection over the same collection in every workspace (mailboxes, labels, ...),
// each row tagged with its `organizationId`, so screens written for one collection read every
// workspace's rows unchanged (`useLiveQuery`, `state`, `subscribeChanges`). Writes go to the
// row's own workspace collection, never here.
import type { SyncedCollection, SyncedCollectionUtils, SyncStatus } from '@cophrase/client';
import type { Id } from '@cophrase/ids';
import { createCollection } from '@tanstack/react-db';

const VIRTUAL = new Set(['$hasPendingWrites', '$origin', '$key', '$collectionId']);

function plain<T extends object>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) if (!VIRTUAL.has(key)) out[key] = value;
  return out as T;
}

export interface UnionSource<T extends object, K extends string> {
  organizationId: Id<'org'>;
  collection: SyncedCollection<T, K>;
}

export interface UnionCollectionConfig<T extends object, K extends string> {
  id: string;
  getKey: (row: T) => K;
  /** The collections to merge now (read again on every `subscribe` notification). */
  sources(): readonly UnionSource<T, K>[];
  /** Calls `listener` when the sources may have changed (a workspace came or went). */
  subscribe(listener: () => void): () => void;
}

export type UnionRow<T> = T & { organizationId: Id<'org'> };

/** A source that failed before it was ready (its server refuses, or an error): settled. */
const settledFailing = (s: SyncStatus) =>
  !s.ready && (s.state === 'offline' || s.lastError !== undefined);

/**
 * A read-only union of one collection per workspace. Ready once every source is ready or has
 * failed (one failing workspace must not hold the others' rows back) and at least one is ready;
 * its status is the sources' together (`observedSeq` is meaningless across workspaces and stays
 * `0`). A failing source's rows join when it recovers.
 */
export function createUnionCollection<T extends object, K extends string>(
  config: UnionCollectionConfig<T, K>,
): SyncedCollection<UnionRow<T>, K> {
  const statusListeners = new Set<() => void>();
  let status: SyncStatus = {
    state: 'connecting',
    ready: false,
    lastError: undefined,
    observedSeq: '0',
  };
  const readStatus = (): SyncStatus => {
    const sources = config.sources();
    const all = sources.map((source) => source.collection.utils.status.get());
    const ready =
      all.length > 0 && all.some((s) => s.ready) && all.every((s) => s.ready || settledFailing(s));
    const failing = all.find((s) => s.state === 'offline' || s.lastError !== undefined);
    const state: SyncStatus['state'] = failing
      ? failing.state
      : all.every((s) => s.state === 'live')
        ? 'live'
        : (all.find((s) => s.state !== 'live')?.state ?? 'connecting');
    return { state, ready, lastError: failing?.lastError, observedSeq: '0' };
  };
  const refreshStatus = () => {
    const next = readStatus();
    if (
      next.ready === status.ready &&
      next.state === status.state &&
      next.lastError === status.lastError
    )
      return;
    status = next;
    for (const listener of [...statusListeners]) listener();
  };

  const utils: SyncedCollectionUtils = {
    status: {
      get: () => status,
      subscribe(listener) {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    },
    async pull() {
      await Promise.all(config.sources().map((source) => source.collection.utils.pull()));
    },
    async resync() {
      await Promise.all(config.sources().map((source) => source.collection.utils.resync()));
    },
    isOwnCommand: (commandId) =>
      config.sources().some((source) => source.collection.utils.isOwnCommand(commandId)),
    stats() {
      const total = { snapshots: 0, feedReads: 0, appliedChanges: 0, skippedStale: 0, echoes: 0 };
      for (const source of config.sources()) {
        const stats = source.collection.utils.stats();
        for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += stats[key];
      }
      return total;
    },
  };

  const collection = createCollection<UnionRow<T>, K, SyncedCollectionUtils>({
    id: config.id,
    getKey: (row) => config.getKey(row),
    gcTime: 0,
    startSync: true,
    utils,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        /** Rows by key, per workspace, so a workspace that leaves takes its rows along. */
        const owned = new Map<Id<'org'>, Set<K>>();
        const attached = new Map<
          SyncedCollection<T, K>,
          { organizationId: Id<'org'>; stop: () => void }
        >();
        let marked = false;

        const markIfReady = () => {
          refreshStatus();
          if (!marked && status.ready) {
            marked = true;
            markReady();
          }
        };

        const attach = (source: UnionSource<T, K>) => {
          const keys = owned.get(source.organizationId) ?? new Set<K>();
          owned.set(source.organizationId, keys);
          const subscription = source.collection.subscribeChanges(
            (changes) => {
              if (changes.length === 0) return;
              begin();
              for (const change of changes) {
                const key = change.key;
                if (change.type === 'delete') {
                  if (!keys.has(key)) continue;
                  keys.delete(key);
                  write({ type: 'delete', key });
                  continue;
                }
                const value = {
                  ...plain(change.value as T),
                  organizationId: source.organizationId,
                } as UnionRow<T>;
                write({ type: keys.has(key) ? 'update' : 'insert', value });
                keys.add(key);
              }
              void commit();
            },
            { includeInitialState: true },
          );
          const offStatus = source.collection.utils.status.subscribe(markIfReady);
          attached.set(source.collection, {
            organizationId: source.organizationId,
            stop: () => {
              subscription.unsubscribe();
              offStatus();
            },
          });
        };

        const detach = (collection: SyncedCollection<T, K>) => {
          const found = attached.get(collection);
          if (!found) return;
          attached.delete(collection);
          found.stop();
          const keys = owned.get(found.organizationId);
          owned.delete(found.organizationId);
          if (keys && keys.size > 0) {
            begin();
            for (const key of keys) write({ type: 'delete', key });
            void commit();
          }
        };

        const sync = () => {
          const sources = config.sources();
          const wanted = new Set(sources.map((source) => source.collection));
          for (const collection of [...attached.keys()])
            if (!wanted.has(collection)) detach(collection);
          for (const source of sources) if (!attached.has(source.collection)) attach(source);
          markIfReady();
        };

        const off = config.subscribe(sync);
        sync();
        return () => {
          off();
          for (const collection of [...attached.keys()]) detach(collection);
        };
      },
    },
  });
  return collection;
}
