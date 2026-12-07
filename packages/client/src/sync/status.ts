// SPDX-License-Identifier: AGPL-3.0-only

export type SyncState =
  /** Bootstrapping for the first time. */
  | 'connecting'
  /** Snapshot applied and the feed is being followed. */
  | 'live'
  /** The last request failed; retrying with backoff. Rows (if any) are kept. */
  | 'offline'
  /** Re-snapshotting after `cursor_expired` or a scope change. */
  | 'resyncing';

export interface SyncStatus {
  state: SyncState;
  /** True once the first snapshot was applied. */
  ready: boolean;
  lastError: unknown;
  /** Highest change-log `seq` this collection has observed. */
  observedSeq: string;
}

/** A tiny external store, shaped for React's `useSyncExternalStore`. */
export interface SyncStatusStore {
  get(): SyncStatus;
  subscribe(listener: () => void): () => void;
}

export function createStatusStore(): SyncStatusStore & { set(patch: Partial<SyncStatus>): void } {
  let status: SyncStatus = {
    state: 'connecting',
    ready: false,
    lastError: undefined,
    observedSeq: '0',
  };
  const listeners = new Set<() => void>();
  return {
    get: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(patch) {
      const next = { ...status, ...patch };
      if (
        next.state === status.state &&
        next.ready === status.ready &&
        next.lastError === status.lastError &&
        next.observedSeq === status.observedSeq
      ) {
        return;
      }
      status = next;
      for (const listener of listeners) listener();
    },
  };
}
