// SPDX-License-Identifier: AGPL-3.0-only

// The multi-selection a list's `x` and select-all build up. A small external store so the
// list, the keyboard layer and the triage layer read the same set.
import type { Id } from '@cophrase/ids';

export interface ThreadSelection {
  /** The selected thread ids; the same object until the selection changes. */
  get(): ReadonlySet<Id<'thr'>>;
  has(id: Id<'thr'>): boolean;
  toggle(id: Id<'thr'>): void;
  set(ids: Iterable<Id<'thr'>>): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

export function createThreadSelection(): ThreadSelection {
  let current: ReadonlySet<Id<'thr'>> = new Set();
  const listeners = new Set<() => void>();
  const update = (next: ReadonlySet<Id<'thr'>>) => {
    current = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => current,
    has: (id) => current.has(id),
    toggle(id) {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      update(next);
    },
    set: (ids) => update(new Set(ids)),
    clear() {
      if (current.size > 0) update(new Set());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
