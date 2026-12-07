// SPDX-License-Identifier: AGPL-3.0-only

// In-memory caches of the read path.
//
// - Series, keyed per master and its version: the master's row (so a read loads only the ids
//   and versions of the masters reaching its window), its expansions per window, and values
//   derived from an expansion (the built, zoned instances). A master's version is its row
//   revision (changed with every column write) plus its pending fields (recomputed from the ops
//   without a revision change); any other version drops everything kept for the master. A
//   result that depends on load (`cacheable: false`, the expansion deadline) is never cached.
//   Memory is bounded by masters, windows per master and the derived instances kept in total.
// - Provider read-through (Graph outside the stored window, series local expansion refuses):
//   rows are not stored, only cached for the session, for a short time.
import type { ProviderEvent } from '@cophrase/mail-providers/calendar';
import {
  expandSeries,
  type ExpandResult,
  type ExpandWindow,
  type SeriesInput,
} from '../time/index.ts';

export interface ExpansionCacheOptions {
  /** Masters kept (least recently used dropped). Default 20,000. */
  maxMasters?: number;
  /** Windows kept per master. Default 8. */
  windowsPerMaster?: number;
  /**
   * Derived values kept over all masters, by their reported size (built instances, about 1 KB
   * each with their JSON). Default 120,000.
   */
  maxDerived?: number;
}

/** A master as the cache keys it: its id and version (revision, or a finer version string). */
export interface SeriesKey {
  id: string;
  version: string | number;
}

interface WindowEntry {
  result: ExpandResult;
  derived: Map<string, { value: unknown; size: number }>;
}

interface MasterEntry {
  version: string | number;
  row: unknown;
  windows: Map<string, WindowEntry>;
  size: number;
}

function windowKey(window: ExpandWindow): string {
  return `${window.from.getTime()}:${window.to.getTime()}:${window.allDayZone ?? ''}`;
}

export class ExpansionCache {
  readonly #masters = new Map<string, MasterEntry>();
  readonly #maxMasters: number;
  readonly #windowsPerMaster: number;
  readonly #maxDerived: number;
  #derivedSize = 0;
  /** Expansions computed (not served from the cache), for tests. */
  computed = 0;

  constructor(options: ExpansionCacheOptions = {}) {
    this.#maxMasters = options.maxMasters ?? 20_000;
    this.#windowsPerMaster = options.windowsPerMaster ?? 8;
    this.#maxDerived = options.maxDerived ?? 120_000;
  }

  /**
   * The entry of a master at this version (an older version's entry is dropped). `touch` and
   * `create` mark it most recently used (a read touches each master once, through `row`).
   */
  #entry(master: SeriesKey, mode: 'find' | 'touch' | 'create'): MasterEntry | undefined {
    let entry = this.#masters.get(master.id);
    if (entry && entry.version !== master.version) {
      this.#drop(master.id, entry);
      entry = undefined;
    }
    if (entry && mode === 'find') return entry;
    if (!entry) {
      if (mode !== 'create') return undefined;
      entry = { version: master.version, row: undefined, windows: new Map(), size: 0 };
    } else {
      this.#masters.delete(master.id);
    }
    this.#masters.set(master.id, entry);
    while (this.#masters.size > this.#maxMasters) {
      const [oldest, old] = this.#masters.entries().next().value!;
      this.#drop(oldest, old);
    }
    return entry;
  }

  #drop(id: string, entry: MasterEntry): void {
    this.#derivedSize -= entry.size;
    entry.size = 0;
    if (this.#masters.get(id) === entry) this.#masters.delete(id);
  }

  #dropWindow(entry: MasterEntry, key: string): void {
    const window = entry.windows.get(key);
    if (!window) return;
    for (const derived of window.derived.values()) {
      entry.size -= derived.size;
      this.#derivedSize -= derived.size;
    }
    entry.windows.delete(key);
  }

  /** The master's row kept at this version, if any. */
  row<T>(master: SeriesKey): T | undefined {
    return this.#entry(master, 'touch')?.row as T | undefined;
  }

  /** Keeps the master's row at this version (dropping what was kept for another version). */
  keepRow<T>(master: SeriesKey, row: T): void {
    this.#entry(master, 'create')!.row = row;
  }

  /** The window's key; a read passes one window object for all its masters. */
  #windowKey(window: ExpandWindow): string {
    if (window !== this.#lastWindow) {
      this.#lastWindow = window;
      this.#lastKey = windowKey(window);
    }
    return this.#lastKey;
  }

  #lastWindow: ExpandWindow | undefined;
  #lastKey = '';

  /** The series' expansion over `window` (`series` is only read when not cached). */
  expand(
    master: SeriesKey,
    series: SeriesInput | (() => SeriesInput),
    window: ExpandWindow,
  ): ExpandResult {
    const key = this.#windowKey(window);
    const entry = this.#entry(master, 'find') ?? this.#entry(master, 'create')!;
    const hit = entry.windows.get(key);
    if (hit) return hit.result;
    this.computed += 1;
    const result = expandSeries(typeof series === 'function' ? series() : series, window);
    if (!result.ok && !result.cacheable) {
      if (entry.windows.size === 0 && entry.row === undefined) this.#drop(master.id, entry);
      return result;
    }
    entry.windows.set(key, { result, derived: new Map() });
    if (entry.windows.size > this.#windowsPerMaster) {
      this.#dropWindow(entry, entry.windows.keys().next().value!);
    }
    return result;
  }

  /**
   * A value derived from the master's expansion of `window` (kept with that expansion, under
   * `tag`), computed once per version, window and tag. Without a kept expansion (not cacheable),
   * it is computed each time.
   */
  derive<D>(
    master: SeriesKey,
    window: ExpandWindow,
    tag: string,
    compute: () => D,
    size: (value: D) => number,
  ): D {
    const entry = this.#entry(master, 'find');
    const kept = entry?.windows.get(this.#windowKey(window));
    const found = kept?.derived.get(tag);
    if (found) return found.value as D;
    const value = compute();
    if (!entry || !kept) return value;
    const cost = Math.max(1, size(value));
    kept.derived.set(tag, { value, size: cost });
    entry.size += cost;
    this.#derivedSize += cost;
    this.#evictDerived(entry);
    return value;
  }

  /** Drops derived values of the least recently used masters until under the budget. */
  #evictDerived(keep: MasterEntry): void {
    if (this.#derivedSize <= this.#maxDerived) return;
    for (const entry of this.#masters.values()) {
      if (this.#derivedSize <= this.#maxDerived) return;
      if (entry === keep || entry.size === 0) continue;
      for (const window of entry.windows.values()) {
        for (const derived of window.derived.values()) this.#derivedSize -= derived.size;
        window.derived.clear();
      }
      entry.size = 0;
    }
  }

  clear(): void {
    this.#masters.clear();
    this.#derivedSize = 0;
  }
}

export interface ReadThroughCacheOptions {
  /** How long a provider answer is reused. Default 5 minutes. */
  ttlMs?: number;
  /** Entries kept. Default 200. */
  maxEntries?: number;
  now?: () => number;
}

/**
 * Provider answers for ranges outside stored data, per calendar and range, deduplicating
 * concurrent reads of the same range (one provider call).
 */
export class ReadThroughCache {
  readonly #entries = new Map<string, { at: number; value: Promise<ProviderEvent[]> }>();
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #now: () => number;
  /** Provider reads started, for tests. */
  fetched = 0;

  constructor(options: ReadThroughCacheOptions = {}) {
    this.#ttlMs = options.ttlMs ?? 5 * 60_000;
    this.#max = options.maxEntries ?? 200;
    this.#now = options.now ?? Date.now;
  }

  get(key: string, load: () => Promise<ProviderEvent[]>): Promise<ProviderEvent[]> {
    const found = this.#entries.get(key);
    if (found && this.#now() - found.at < this.#ttlMs) return found.value;
    this.fetched += 1;
    const value = load();
    this.#entries.set(key, { at: this.#now(), value });
    // A failure is not cached (offline now, maybe online on the next read).
    value.catch(() => {
      if (this.#entries.get(key)?.value === value) this.#entries.delete(key);
    });
    if (this.#entries.size > this.#max) this.#entries.delete(this.#entries.keys().next().value!);
    return value;
  }

  /** Drops a calendar's entries (its rows changed; a removed calendar). */
  dropCalendar(calendarId: string): void {
    for (const key of [...this.#entries.keys()]) {
      if (key.startsWith(`${calendarId}:`)) this.#entries.delete(key);
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}
