// SPDX-License-Identifier: AGPL-3.0-only

import { HTTP_STATUS, type Change, type CommandResponse, type Scope } from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import {
  createCollection,
  type ChangeMessageOrDeleteKeyMessage,
  type Collection,
  type CollectionConfig,
} from '@tanstack/db';
import type { ApiClient } from '../api.ts';
import { isConnectionAware } from '../connection.ts';
import { ApiClientError, isApiClientError } from '../errors.ts';
import { createStatusStore, type SyncStatusStore } from './status.ts';

/** What a mutation turns into on the wire. */
export interface CommandSpec {
  type: string;
  payload: unknown;
  expectedRevision?: number;
}

/**
 * A scope to load. `entities` (from `GET /v1/session`): only these entities are readable in it
 * (a mailbox the caller reads but doesn't own); a collection of another entity skips the scope.
 */
export type SyncScope = Scope & { entities?: readonly string[] | undefined };

/** Whether `scope` serves `entity` (scopes without an `entities` list serve every entity). */
export function scopeServes(scope: SyncScope, entity: string): boolean {
  return scope.entities === undefined || scope.entities.includes(entity);
}

export interface SyncedCollectionCommands<T extends object> {
  insert?: (row: T) => CommandSpec;
  update?: (row: T, original: T, changes: Partial<T>) => CommandSpec;
  delete?: (original: T) => CommandSpec;
}

export interface SyncedCollectionConfig<T extends object, TKey extends string = string> {
  /** Collection id for TanStack DB devtools and debugging. Defaults to the entity name. */
  id?: string;
  api: ApiClient;
  /** Entity name in the contracts registry, e.g. `demo_note`. */
  entity: string;
  /**
   * Scopes to load. A function is called on every (re)snapshot, so scope changes are picked up.
   * Scopes whose `entities` list leaves this entity out are skipped (the server refuses them).
   */
  scopes: readonly SyncScope[] | (() => Promise<readonly SyncScope[]>);
  /** Parse a row's `data` (snapshot rows and upserts). Throwing skips the row. */
  parse: (data: unknown) => T;
  /** Must return the change's `entityId` for the row. */
  getKey: (row: T) => TKey;
  /** Maps optimistic mutations to commands. Operations without a mapping are not allowed. */
  commands?: SyncedCollectionCommands<T>;
  /** Snapshot and feed page size. Default 500. */
  pageSize?: number;
  /** Pull the feed this often even without events. Default 30000 ms; 0 disables. */
  pollIntervalMs?: number;
  /** Longest a mutation waits to see its own changes in the feed before settling. Default 10000 ms. */
  confirmTimeoutMs?: number;
  /** Retry backoff after failed requests. Default 1000 ms doubling to 30000 ms. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** Watchdog for one sync cycle (snapshot and feed pages). Default 120000 ms. */
  cycleTimeoutMs?: number;
  /** Most delete tombstones kept between snapshots. Default 10000. */
  maxTombstones?: number;
  /**
   * Re-snapshot when the feed carries this entity in a scope of this type that the
   * collection does not follow yet (e.g. a mailbox linked from another client), so a scope
   * function picks it up. Each unknown scope triggers at most one re-snapshot. Several scope
   * types may be given.
   *
   * With a scope function and no scopes yet (no mailbox linked), there is no feed to follow, so
   * the scope function is asked again on change events and polls instead (at most once per
   * `newScopeProbeMs`); a scope it then names is snapshotted.
   */
  resyncOnUnknownScope?: string | readonly string[];
  /** Least time between asking the scope function again while there are no scopes. Default 2000 ms. */
  newScopeProbeMs?: number;
  /** Called for each applied change that this client did not cause (not an echo of its own command). */
  onRemoteChange?: (change: Change) => void;
  gcTime?: number;
  startSync?: boolean;
}

export interface SyncedCollectionUtils {
  /** Connection and bootstrap state for UI (offline banners, skeletons). */
  status: SyncStatusStore;
  /** Pull the feed now. Resolves when the pull (or the one in flight) has finished. */
  pull(): Promise<void>;
  /** Drop the cursor and re-snapshot every scope. */
  resync(): Promise<void>;
  /** Whether a command id was sent by this collection. */
  isOwnCommand(commandId: string): boolean;
  /** Counters, mainly for tests and diagnostics. */
  stats(): {
    snapshots: number;
    feedReads: number;
    appliedChanges: number;
    skippedStale: number;
    echoes: number;
  };
}

export type SyncedCollection<T extends object, TKey extends string = string> = Collection<
  T,
  TKey,
  SyncedCollectionUtils
>;

const OWN_COMMAND_MEMORY = 1000;
const MAX_CONSECUTIVE_EXPIRED = 3;
const DIGITS = /^\d+$/;

function seqValue(value: string | undefined): bigint | undefined {
  return value !== undefined && DIGITS.test(value) ? BigInt(value) : undefined;
}

const scopeKey = (type: string, id: string) => `${type}\u0000${id}`;

interface RunController {
  requestPull(force?: boolean): Promise<void>;
  requestResync(): Promise<void>;
}

/**
 * TanStack DB collection options for one entity synced over the change feed.
 *
 * Bootstrap: snapshot every scope (following pages), apply all rows in one sync
 * transaction, then follow `/v1/changes` from the LOWEST watermark received. Feed
 * upserts apply only when their revision is newer than the row's known revision; deletes
 * leave a tombstone so replayed older upserts cannot resurrect the row. `410
 * cursor_expired` triggers a fresh snapshot. A `changes` event (or the poll interval, or
 * the event channel reopening) triggers a pull.
 *
 * Mutations are optimistic: `insert`/`update`/`delete` send a command with a fresh
 * `cmd_` id, wait until the feed has caught up with the command's `seq` (so the optimistic
 * layer is replaced by confirmed rows without flicker) and throw on rejection, which
 * makes TanStack DB roll the optimistic change back. Changes whose `commandId` this client
 * sent are echoes: they are reconciled like any change but never reported as remote.
 */
export function syncedCollectionOptions<T extends object, TKey extends string = string>(
  config: SyncedCollectionConfig<T, TKey>,
): CollectionConfig<T, TKey, never, SyncedCollectionUtils> & { utils: SyncedCollectionUtils } {
  const { api, entity } = config;
  const pageSize = config.pageSize ?? 500;
  const resyncTypes = new Set<string>(
    typeof config.resyncOnUnknownScope === 'string'
      ? [config.resyncOnUnknownScope]
      : (config.resyncOnUnknownScope ?? []),
  );
  const pollIntervalMs = config.pollIntervalMs ?? 30_000;
  const confirmTimeoutMs = config.confirmTimeoutMs ?? 10_000;
  const retryBaseMs = config.retryBaseMs ?? 1000;
  const retryMaxMs = config.retryMaxMs ?? 30_000;
  const cycleTimeoutMs = config.cycleTimeoutMs ?? 120_000;
  const maxTombstones = config.maxTombstones ?? 10_000;
  const newScopeProbeMs = config.newScopeProbeMs ?? 2000;
  /** Whether an empty scope list is asked again (it can gain a scope the feed can't show). */
  const probesNewScopes = typeof config.scopes === 'function' && resyncTypes.size > 0;

  const status = createStatusStore();
  const ownCommands = new Set<string>();
  const counters = {
    snapshots: 0,
    feedReads: 0,
    appliedChanges: 0,
    skippedStale: 0,
    echoes: 0,
  };
  let observedSeq = 0n;
  let waiters: { seq: bigint; resolve: () => void }[] = [];
  let run: RunController | undefined;

  function observe(seq: string | undefined) {
    const value = seqValue(seq);
    if (value === undefined || value <= observedSeq) return;
    observedSeq = value;
    status.set({ observedSeq: value.toString() });
    const due = waiters.filter((w) => w.seq <= value);
    waiters = waiters.filter((w) => w.seq > value);
    for (const waiter of due) waiter.resolve();
  }

  function rememberOwn(id: string) {
    ownCommands.add(id);
    if (ownCommands.size > OWN_COMMAND_MEMORY) {
      const oldest = ownCommands.values().next().value;
      if (oldest !== undefined) ownCommands.delete(oldest);
    }
  }

  /** Resolve once the feed has been read up to `seq` (or after the confirm timeout). */
  function awaitSeq(seq: string | undefined): Promise<void> {
    const target = seqValue(seq);
    if (target === undefined) return run?.requestPull() ?? Promise.resolve();
    if (target <= observedSeq) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        waiters = waiters.filter((w) => w.resolve !== done);
        resolve();
      }, confirmTimeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      waiters.push({ seq: target, resolve: done });
      void run?.requestPull();
    });
  }

  async function runCommand(spec: CommandSpec): Promise<CommandResponse> {
    const id: Id<'cmd'> = newId('cmd');
    rememberOwn(id);
    let response: CommandResponse;
    // The id makes retries idempotent, so network failures are safe to retry.
    for (let attempt = 0; ; attempt++) {
      try {
        response = await api.commands.send({ id, ...spec });
        break;
      } catch (error) {
        if (!isApiClientError(error, 'network') || attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    }
    if (response.status === 'rejected') {
      throw new ApiClientError({
        status: HTTP_STATUS[response.error.code],
        code: response.error.code,
        message: response.error.message,
        details: response.error.details,
      });
    }
    await awaitSeq(response.seq);
    return response;
  }

  const options: CollectionConfig<T, TKey, never, SyncedCollectionUtils> & {
    utils: SyncedCollectionUtils;
  } = {
    id: config.id ?? entity,
    getKey: config.getKey,
    ...(config.gcTime !== undefined ? { gcTime: config.gcTime } : {}),
    ...(config.startSync !== undefined ? { startSync: config.startSync } : {}),
    sync: {
      rowUpdateMode: 'full',
      sync: ({ begin, write, commit, markReady, reportError, reportHealthy }) => {
        let stopped = false;
        let ready = false;
        let cursor: string | undefined;
        let scopeSet = new Set<string>();
        /** Scopes revoked during this run; excluded from re-snapshots of a fixed scope list. */
        const revoked = new Set<string>();
        const revisions = new Map<TKey, number>();
        /**
         * Revisions of deleted rows, so replayed older upserts in the overlap between the
         * lowest watermark and the present cannot resurrect them. Cleared on every
         * snapshot and capped (oldest first): a tombstone only matters while the feed can
         * still replay changes older than it.
         */
        const tombstones = new Map<TKey, number>();
        const unknownScopesSeen = new Set<string>();
        let needSnapshot = true;
        let busy: Promise<void> | undefined;
        let again = false;
        let cycleToken = 0;
        let retryDelay = retryBaseMs;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let lastScopeRead = Number.NEGATIVE_INFINITY;
        let probeTimer: ReturnType<typeof setTimeout> | undefined;

        function parseRow(data: unknown): T | undefined {
          try {
            return config.parse(data);
          } catch (error) {
            console.warn(`[sync:${entity}] skipped a row that failed to parse`, error);
            return undefined;
          }
        }

        function tombstone(key: TKey, revision: number) {
          tombstones.delete(key);
          tombstones.set(key, revision);
          if (tombstones.size > maxTombstones) {
            const oldest = tombstones.keys().next().value;
            if (oldest !== undefined) tombstones.delete(oldest);
          }
        }

        async function resolveScopes(): Promise<readonly Scope[]> {
          let scopes: readonly SyncScope[];
          if (typeof config.scopes === 'function') {
            // A scope function reflects current access; trust it over earlier revocations.
            revoked.clear();
            scopes = await config.scopes();
            lastScopeRead = Date.now();
          } else {
            scopes = config.scopes.filter((s) => !revoked.has(scopeKey(s.type, s.id)));
          }
          return scopes.filter((s) => scopeServes(s, entity));
        }

        async function snapshot(alive: () => boolean, resolved?: readonly Scope[]) {
          status.set({ state: ready ? 'resyncing' : 'connecting' });
          const scopes = resolved ?? (await resolveScopes());
          if (!alive()) return;
          const rows = new Map<TKey, { row: T; revision: number }>();
          let lowest: { raw: string; value: bigint | undefined } | undefined;

          for (const scope of scopes) {
            let pageCursor: string | undefined;
            for (;;) {
              const page = await api.snapshot.read({
                entity,
                scopeType: scope.type,
                scopeId: scope.id,
                ...(pageCursor !== undefined ? { cursor: pageCursor } : {}),
                limit: pageSize,
              });
              if (!alive()) return;
              // Watermarks are Seq values (numerically comparable, see contracts).
              const value = seqValue(page.watermark);
              if (
                !lowest ||
                (value !== undefined && (lowest.value === undefined || value < lowest.value))
              ) {
                lowest = { raw: page.watermark, value };
              }
              for (const item of page.rows) {
                const row = parseRow(item.data);
                if (!row) continue;
                const key = item.entityId as TKey;
                const existing = rows.get(key);
                if (!existing || item.revision > existing.revision)
                  rows.set(key, { row, revision: item.revision });
              }
              if (!page.hasMore || page.cursor === undefined) break;
              pageCursor = page.cursor;
            }
          }

          // One transaction that replaces every synced row.
          begin({ snapshot: true });
          for (const { row } of rows.values()) write({ type: 'insert', value: row });
          void commit();

          revisions.clear();
          tombstones.clear();
          for (const [key, { revision }] of rows) revisions.set(key, revision);
          scopeSet = new Set(scopes.map((s) => scopeKey(s.type, s.id)));
          // With no scopes there is nothing to follow; never walk the feed from the start.
          cursor = lowest?.raw;
          needSnapshot = false;
          counters.snapshots++;
          observe(lowest?.raw);
          if (!ready) {
            ready = true;
            status.set({ ready: true });
            markReady();
          }
        }

        function apply(changes: readonly Change[]) {
          const messages: ChangeMessageOrDeleteKeyMessage<T, TKey>[] = [];
          const remote: Change[] = [];
          for (const change of changes) {
            if (change.entity !== entity) continue;
            const changeScope = scopeKey(change.scopeType, change.scopeId);
            if (!scopeSet.has(changeScope)) {
              if (resyncTypes.has(change.scopeType) && !unknownScopesSeen.has(changeScope)) {
                unknownScopesSeen.add(changeScope);
                needSnapshot = true;
                again = true;
              }
              continue;
            }
            const key = change.entityId as TKey;
            const own = change.commandId !== undefined && ownCommands.has(change.commandId);
            if (own) counters.echoes++;
            const known = revisions.get(key) ?? tombstones.get(key);
            // Upserts need a strictly newer revision. Deletes apply at an equal revision
            // too, so they do not depend on the server bumping the revision on delete.
            const stale =
              known !== undefined &&
              (change.op === 'upsert' ? change.revision <= known : change.revision < known);
            if (stale) {
              counters.skippedStale++;
              continue;
            }
            if (change.op === 'upsert') {
              const row = parseRow(change.data);
              if (!row) continue;
              messages.push({ type: revisions.has(key) ? 'update' : 'insert', value: row });
              revisions.set(key, change.revision);
              tombstones.delete(key);
            } else {
              if (revisions.has(key)) messages.push({ type: 'delete', key });
              revisions.delete(key);
              tombstone(key, change.revision);
            }
            counters.appliedChanges++;
            if (!own) remote.push(change);
          }
          if (messages.length > 0) {
            begin();
            for (const message of messages) write(message);
            void commit();
          }
          for (const change of remote) config.onRemoteChange?.(change);
        }

        /**
         * No scopes, so no feed to follow: a scope gained since (a first mailbox linked here or
         * elsewhere) only shows in the scope function. Asked again at most once per
         * `newScopeProbeMs`; a request sooner is deferred, not dropped. A scope found is
         * snapshotted; none leaves the collection (and its status) untouched.
         */
        async function probeScopes(alive: () => boolean) {
          const wait = lastScopeRead + newScopeProbeMs - Date.now();
          if (wait > 0) {
            probeTimer ??= setTimeout(() => {
              probeTimer = undefined;
              void requestPull(false);
            }, wait);
            return;
          }
          const scopes = await resolveScopes();
          if (!alive() || scopes.length === 0) return;
          // Held until the snapshot lands: a failed one is retried as a snapshot, with backoff.
          needSnapshot = true;
          await snapshot(alive, scopes);
        }

        async function pullFeed(alive: () => boolean) {
          for (;;) {
            const page = await api.changes.read({
              ...(cursor !== undefined ? { cursor } : {}),
              limit: pageSize,
            });
            if (!alive()) return;
            counters.feedReads++;
            apply(page.changes);
            cursor = page.cursor;
            let pageMax: string | undefined;
            for (const change of page.changes) {
              const value = seqValue(change.seq);
              if (value !== undefined && (pageMax === undefined || value > BigInt(pageMax)))
                pageMax = change.seq;
            }
            observe(pageMax);
            observe(page.cursor);
            if (!page.hasMore) return;
          }
        }

        function onFailure(error: unknown) {
          status.set({ state: 'offline', lastError: error });
          // Before the first ready, keep retrying silently (TanStack DB contract).
          if (ready) reportError(error);
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            void requestPull(true);
          }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, retryMaxMs);
        }

        async function cycle(token: number) {
          const alive = () => !stopped && cycleToken === token;
          let expired = 0;
          try {
            for (;;) {
              again = false;
              try {
                if (needSnapshot) await snapshot(alive);
                else if (scopeSet.size === 0 && probesNewScopes) await probeScopes(alive);
                if (!alive()) return;
                if (scopeSet.size > 0) await pullFeed(alive);
              } catch (error) {
                if (
                  isApiClientError(error, 'cursor_expired') &&
                  ++expired <= MAX_CONSECUTIVE_EXPIRED
                ) {
                  needSnapshot = true;
                  continue;
                }
                throw error;
              }
              if (!alive() || !again) break;
            }
            if (!alive()) return;
            // Only a successful cycle resets the backoff.
            retryDelay = retryBaseMs;
            status.set({ state: 'live', lastError: undefined });
            if (ready) reportHealthy();
          } catch (error) {
            if (alive()) onFailure(error);
          }
        }

        /**
         * Start (or join) a sync cycle. Background triggers (events, stream reopen, poll)
         * pass `force = false` and do nothing while a retry is scheduled, so they cannot
         * bypass the backoff. Explicit pulls and mutation confirmations force a cycle.
         */
        function requestPull(force = true): Promise<void> {
          if (stopped) return Promise.resolve();
          if (busy) {
            again = true;
            return busy;
          }
          if (retryTimer) {
            if (!force) return Promise.resolve();
            clearTimeout(retryTimer);
            retryTimer = undefined;
          }
          const token = ++cycleToken;
          let watchdog: ReturnType<typeof setTimeout> | undefined;
          // A cycle that hangs past the watchdog is abandoned (its late results are
          // ignored) and treated as a failure, so the single-flight loop never wedges.
          const timedOut = new Promise<void>((resolve) => {
            watchdog = setTimeout(() => {
              if (cycleToken === token && !stopped) {
                cycleToken++;
                onFailure(new Error(`Sync cycle exceeded ${cycleTimeoutMs} ms`));
              }
              resolve();
            }, cycleTimeoutMs);
          });
          busy = Promise.race([cycle(token), timedOut]).finally(() => {
            clearTimeout(watchdog);
            busy = undefined;
          });
          return busy;
        }

        function requestResync(): Promise<void> {
          needSnapshot = true;
          return requestPull(true);
        }

        // Subscribe before the first snapshot so no change signal is missed.
        const unsubscribe = api.transport.subscribe((event) => {
          if (event.type === 'changes') {
            const value = seqValue(event.seq);
            if (value !== undefined && value <= observedSeq && !needSnapshot) return;
            void requestPull(false);
          } else if (event.type === 'scopes_revoked') {
            const lost = event.scopes.filter((s) => scopeSet.has(scopeKey(s.type, s.id)));
            if (lost.length === 0) return;
            for (const s of lost) revoked.add(scopeKey(s.type, s.id));
            void requestResync();
          } else if (event.type === 'scopes_granted') {
            // Access gained (a scope granted): re-snapshot so the scope function
            // picks the new scope up. The grant itself writes nothing to this collection's feed.
            const gained = event.scopes.filter(
              (s) => resyncTypes.has(s.type) && !scopeSet.has(scopeKey(s.type, s.id)),
            );
            if (gained.length === 0) return;
            for (const s of gained) revoked.delete(scopeKey(s.type, s.id));
            void requestResync();
          }
        });
        const transport = api.transport;
        const unsubscribeConnection = isConnectionAware(transport)
          ? transport.onConnection((state) => {
              if (state === 'open') void requestPull(false);
            })
          : () => {};
        const poll =
          pollIntervalMs > 0
            ? setInterval(() => void requestPull(false), pollIntervalMs)
            : undefined;

        const controller: RunController = { requestPull, requestResync };
        run = controller;
        void requestPull(true);

        return () => {
          stopped = true;
          unsubscribe();
          unsubscribeConnection();
          if (poll) clearInterval(poll);
          if (retryTimer) clearTimeout(retryTimer);
          if (probeTimer) clearTimeout(probeTimer);
          if (run === controller) run = undefined;
          // The status keeps its last value so UI outside the list does not regress to
          // "connecting" just because no view is subscribed.
        };
      },
    },
    utils: {
      status,
      pull: () => run?.requestPull() ?? Promise.resolve(),
      resync: () => run?.requestResync() ?? Promise.resolve(),
      isOwnCommand: (commandId) => ownCommands.has(commandId),
      stats: () => ({ ...counters }),
    },
  };

  const commands = config.commands;
  if (commands?.insert) {
    const make = commands.insert;
    options.onInsert = async ({ transaction }) => {
      for (const mutation of transaction.mutations) await runCommand(make(mutation.modified));
    };
  }
  if (commands?.update) {
    const make = commands.update;
    options.onUpdate = async ({ transaction }) => {
      for (const mutation of transaction.mutations) {
        await runCommand(make(mutation.modified, mutation.original, mutation.changes));
      }
    };
  }
  if (commands?.delete) {
    const make = commands.delete;
    options.onDelete = async ({ transaction }) => {
      for (const mutation of transaction.mutations) await runCommand(make(mutation.original));
    };
  }
  return options;
}

/** `createCollection(syncedCollectionOptions(config))`. */
export function createSyncedCollection<T extends object, TKey extends string = string>(
  config: SyncedCollectionConfig<T, TKey>,
): SyncedCollection<T, TKey> {
  return createCollection(syncedCollectionOptions(config));
}
