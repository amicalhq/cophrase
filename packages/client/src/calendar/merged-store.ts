// SPDX-License-Identifier: AGPL-3.0-only

// The calendar screen's instances across several workspaces: one `CalendarStore` per workspace
// (each with its own client), shown as one window. The window is set on every part, snapshots
// are merged by start, and each command goes to the store of the workspace that owns the
// event's calendar. Undo follows the commands across workspaces, newest first.
import type { CalendarInstance } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  applyOverlay,
  type CalendarStore,
  type CalendarUndoEntry,
  type WindowSnapshot,
} from './store.ts';

/** What the calendar screens use of an instance store (one workspace's, or merged). */
export type CalendarInstanceStore = Pick<
  CalendarStore,
  | 'subscribe'
  | 'setWindow'
  | 'invalidate'
  | 'refresh'
  | 'getSnapshot'
  | 'pendingCount'
  | 'create'
  | 'update'
  | 'endSeries'
  | 'delete'
  | 'respond'
  | 'peekUndo'
  | 'undo'
  | 'dispose'
>;

export interface CalendarStorePart {
  organizationId: string;
  store: CalendarInstanceStore;
}

export interface MergedCalendarStoreOptions {
  /** The workspaces' stores now (read again on every `subscribe` notification). */
  parts(): readonly CalendarStorePart[];
  /** Calls `listener` when the parts may have changed (a workspace came or went). */
  subscribe(listener: () => void): () => void;
  /** The workspace that owns a calendar, or undefined when none is known. */
  ownerOfCalendar(calendarId: Id<'cal'>): string | undefined;
}

/** A command no workspace can take: the calendar's workspace isn't known (or has left). */
export class CalendarWorkspaceError extends Error {
  override readonly name = 'CalendarWorkspaceError';
  readonly code = 'not_found';
  constructor() {
    super('Couldn’t tell which workspace this calendar is in');
  }
}

export class MergedCalendarStore implements CalendarInstanceStore {
  readonly #options: MergedCalendarStoreOptions;
  readonly #listeners = new Set<() => void>();
  readonly #attached = new Map<CalendarInstanceStore, () => void>();
  /** The part each undoable command went to, oldest first. */
  #undo: { store: CalendarInstanceStore; entry: CalendarUndoEntry }[] = [];
  #window: { from: number; to: number } | null = null;
  #snapshot: WindowSnapshot | null = null;
  #seen: readonly (WindowSnapshot | null)[] = [];
  readonly #offParts: () => void;

  constructor(options: MergedCalendarStoreOptions) {
    this.#options = options;
    this.#offParts = options.subscribe(() => this.#sync());
    this.#sync();
  }

  #sync(): void {
    const wanted = new Set(this.#options.parts().map((part) => part.store));
    for (const [store, off] of [...this.#attached]) {
      if (wanted.has(store)) continue;
      off();
      this.#attached.delete(store);
      this.#undo = this.#undo.filter((item) => item.store !== store);
    }
    for (const store of wanted) {
      if (this.#attached.has(store)) continue;
      this.#attached.set(
        store,
        store.subscribe(() => this.#emit()),
      );
      if (this.#window) store.setWindow(this.#window.from, this.#window.to);
    }
    this.#emit();
  }

  #stores(): CalendarInstanceStore[] {
    return [...this.#attached.keys()];
  }

  #emit(): void {
    this.#snapshot = null;
    for (const listener of [...this.#listeners]) listener();
  }

  dispose(): void {
    this.#offParts();
    for (const off of this.#attached.values()) off();
    this.#attached.clear();
    this.#listeners.clear();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setWindow(from: number, to: number): void {
    this.#window = { from, to };
    for (const store of this.#stores()) store.setWindow(from, to);
  }

  invalidate(): void {
    for (const store of this.#stores()) store.invalidate();
  }

  async refresh(): Promise<void> {
    await Promise.all(this.#stores().map((store) => store.refresh()));
  }

  getSnapshot(): WindowSnapshot | null {
    const parts = this.#stores().map((store) => store.getSnapshot());
    if (
      this.#snapshot &&
      parts.length === this.#seen.length &&
      parts.every((part, index) => part === this.#seen[index])
    )
      return this.#snapshot;
    this.#seen = parts;
    const shown = parts.filter((part): part is WindowSnapshot => part !== null);
    if (!this.#window || shown.length === 0) {
      this.#snapshot = null;
      return null;
    }
    const instances: CalendarInstance[] = shown.flatMap((part) => [...part.instances]);
    this.#snapshot = {
      from: this.#window.from,
      to: this.#window.to,
      // Sorted as one store sorts its own (start, then the longer first).
      instances: applyOverlay(instances, []),
      // Shown once any workspace answered: one slow workspace doesn't hide the others.
      loading: shown.every((part) => part.loading),
      partial: shown.some((part) => part.partial),
      offline: shown.some((part) => part.offline),
    };
    return this.#snapshot;
  }

  pendingCount(): number {
    return this.#stores().reduce((sum, store) => sum + store.pendingCount(), 0);
  }

  #storeOf(calendarId: Id<'cal'>): CalendarInstanceStore {
    const owner = this.#options.ownerOfCalendar(calendarId);
    const part = owner ? this.#options.parts().find((p) => p.organizationId === owner) : undefined;
    if (!part) throw new CalendarWorkspaceError();
    return part.store;
  }

  /** Runs a command in its calendar's workspace, remembering it for undo there. */
  async #run<T extends { commandId: Id<'cmd'> }>(
    calendarId: Id<'cal'>,
    run: (store: CalendarInstanceStore) => Promise<T>,
  ): Promise<T> {
    const store = this.#storeOf(calendarId);
    const outcome = await run(store);
    const entry = store.peekUndo();
    if (entry?.commandIds.includes(outcome.commandId)) {
      this.#undo.push({ store, entry });
      if (this.#undo.length > 20) this.#undo.shift();
    }
    return outcome;
  }

  create: CalendarInstanceStore['create'] = (input) =>
    this.#run(input.calendarId, (store) => store.create(input));

  update: CalendarInstanceStore['update'] = (input) =>
    this.#run(input.instance.calendarId, (store) => store.update(input));

  endSeries: CalendarInstanceStore['endSeries'] = (input) =>
    this.#run(input.instance.calendarId, (store) => store.endSeries(input));

  delete: CalendarInstanceStore['delete'] = (input) =>
    this.#run(input.instance.calendarId, (store) => store.delete(input));

  respond: CalendarInstanceStore['respond'] = (input) =>
    this.#run(input.instance.calendarId, (store) => store.respond(input));

  peekUndo(): CalendarUndoEntry | undefined {
    return this.#undo.at(-1)?.entry;
  }

  async undo(): ReturnType<CalendarInstanceStore['undo']> {
    const item = this.#undo.pop();
    if (!item) return null;
    try {
      return await item.store.undo();
    } catch (error) {
      // Not sent (offline): the part kept it, so keep it here too.
      if (item.store.peekUndo() === item.entry) this.#undo.push(item);
      throw error;
    }
  }
}

export function createMergedCalendarStore(
  options: MergedCalendarStoreOptions,
): MergedCalendarStore {
  return new MergedCalendarStore(options);
}
