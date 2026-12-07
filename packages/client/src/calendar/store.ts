// SPDX-License-Identifier: AGPL-3.0-only

// The calendar screen's instance store: the visible window's instances from
// `GET /v1/calendar/instances`, refetched (debounced) when calendars, events or preferences
// change, cached per window so navigating back shows the last answer at once, and kept when a
// fetch fails (offline) with that state reported. Commands go through here so the grid shows
// their effect in the same frame (an outbox overlay over the fetched instances); an overlay
// entry is dropped once a fetch that started after its command was applied has landed, or at
// once when the command is rejected.
import {
  CALENDAR_COMMANDS,
  CALENDAR_ERROR_CODES,
  isAllDay,
  type CalendarEventCommandResult,
  type CalendarEventFields,
  type CalendarEventPatch,
  type CalendarInstance,
  type CalendarInstancesResponse,
  type CalendarUndoResult,
  type CommandResponse,
  type ConferenceProvider,
  type EditScope,
  type EventTime,
  type RsvpResponse,
  type SendUpdates,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import type { CalendarReadApi } from './collections.ts';

export interface CalendarStoreOptions {
  api: ApiClient;
  read: CalendarReadApi;
  /** Calls the listener when calendars, events or preferences change. */
  changes: (listener: () => void) => () => void;
  /** Refetch delay after a change (several changes coalesce). Default 150 ms. */
  debounceMs?: number;
  /**
   * Whether an applied command has not been sent on yet (a transport that keeps its own copy
   * answered for it and sends it later). Its overlay then stays whatever a window answers, since
   * answers from that copy do not reflect it; call `invalidate()` once it has been sent.
   */
  held?: (commandId: Id<'cmd'>) => boolean;
}

export interface WindowSnapshot {
  from: number;
  to: number;
  /** Fetched instances with pending commands laid over them, by start. */
  instances: readonly CalendarInstance[];
  /** Nothing has been fetched for this window yet. */
  loading: boolean;
  /** Part of the range needed the provider and it could not be reached. */
  partial: boolean;
  /** The last fetch failed: what is shown is the last answer for this window (if any). */
  offline: boolean;
}

/** A command the server refused; `code` is safe to show. */
export class CalendarCommandError extends Error {
  override readonly name = 'CalendarCommandError';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * A rejection as a calendar error: the specific calendar code when the server names one
 * (`read_only`, `not_organizer`, …; carried in the code or the message), else its generic code.
 */
function refusal(response: CommandResponse): CalendarCommandError {
  const codes: readonly string[] = CALENDAR_ERROR_CODES;
  const error = response.status === 'rejected' ? response.error : undefined;
  const reason = error?.details?.reason;
  const code =
    typeof reason === 'string' && codes.includes(reason)
      ? reason
      : error && codes.includes(error.code)
        ? error.code
        : (error?.code ?? 'failed');
  return new CalendarCommandError(code, error?.message ?? 'The change was refused');
}

type OverlayChange =
  | { kind: 'create'; instance: CalendarInstance }
  | {
      kind: 'update';
      instanceKey: string;
      scope: EditScope;
      /** Start shift in ms for the series members ("all" / "following"). */
      shiftMs: number;
      durationMs: number | null;
      start?: EventTime;
      end?: EventTime;
      summary?: string;
      location?: string | null;
    }
  | { kind: 'delete'; instanceKey: string; scope: EditScope }
  | { kind: 'respond'; instanceKey: string; scope: 'this' | 'all'; response: RsvpResponse };

interface OverlayEntry {
  id: Id<'cmd'>;
  change: OverlayChange;
  /**
   * Set when the server applied the command: the newest fetch generation started by then. A
   * window's answer from a later generation already reflects the command.
   */
  appliedAt: number | null;
  /** The window shown when the command was sent; its next answer retires the entry. */
  windowKey: string | null;
  sentAt: number;
}

/** Entries no window has retired (the user moved on) go after this long. */
const OVERLAY_MAX_AGE_MS = 60_000;

interface CacheEntry {
  key: string;
  from: number;
  to: number;
  response: CalendarInstancesResponse | null;
  /** Generation of the fetch that produced `response`. */
  fetchedAt: number;
  offline: boolean;
  stale: boolean;
  /** Generation of the newest fetch started for this window. */
  requested: number;
}

export interface CalendarUndoEntry {
  commandIds: Id<'cmd'>[];
  label: string;
}

export interface CommandOutcome {
  commandId: Id<'cmd'>;
  result: CalendarEventCommandResult;
}

const msOf = (time: EventTime) =>
  isAllDay(time) ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);

function shiftTime(time: EventTime, ms: number): EventTime {
  if (isAllDay(time)) {
    return { date: new Date(msOf(time) + ms).toISOString().slice(0, 10) };
  }
  return { instant: new Date(msOf(time) + ms).toISOString(), timeZone: time.timeZone };
}

/** The series an instance belongs to: the part of its key before `:` (the master's id). */
export function seriesKey(instanceKey: string): string {
  const at = instanceKey.indexOf(':');
  return at < 0 ? instanceKey : instanceKey.slice(0, at);
}

/** Whether an instance is one occurrence of a series (its key carries an original start). */
export function isOccurrence(instance: Pick<CalendarInstance, 'instanceKey'>): boolean {
  return instance.instanceKey.includes(':');
}

function originalMs(instance: CalendarInstance): number {
  return instance.originalStart ? msOf(instance.originalStart) : msOf(instance.start);
}

/** Applies pending commands to fetched instances, in command order. */
export function applyOverlay(
  base: readonly CalendarInstance[],
  overlay: readonly { change: OverlayChange }[],
): CalendarInstance[] {
  let rows = [...base];
  for (const { change } of overlay) {
    switch (change.kind) {
      case 'create':
        // The server's rows for it (a series' occurrences are keyed `<id>:<start>`) replace it.
        if (!rows.some((row) => seriesKey(row.instanceKey) === change.instance.instanceKey)) {
          rows.push(change.instance);
        }
        break;
      case 'delete': {
        const target = rows.find((row) => row.instanceKey === change.instanceKey);
        const series = seriesKey(change.instanceKey);
        const from = target ? originalMs(target) : Number.NEGATIVE_INFINITY;
        rows = rows.filter((row) => {
          if (row.instanceKey === change.instanceKey) return false;
          if (change.scope === 'this' || seriesKey(row.instanceKey) !== series) return true;
          return change.scope === 'following' ? originalMs(row) < from : false;
        });
        break;
      }
      case 'update': {
        const target = rows.find((row) => row.instanceKey === change.instanceKey);
        const series = seriesKey(change.instanceKey);
        const from = target ? originalMs(target) : Number.NEGATIVE_INFINITY;
        rows = rows.map((row) => {
          const self = row.instanceKey === change.instanceKey;
          const member =
            !self &&
            change.scope !== 'this' &&
            isOccurrence(row) &&
            seriesKey(row.instanceKey) === series &&
            (change.scope === 'all' || originalMs(row) >= from);
          if (!self && !member) return row;
          const next: CalendarInstance = { ...row };
          if (change.summary !== undefined) next.summary = change.summary;
          if (change.location !== undefined) next.location = change.location;
          if (self) {
            if (change.start) next.start = change.start;
            if (change.end) next.end = change.end;
          } else if (change.shiftMs !== 0 || change.durationMs !== null) {
            const kindMatches =
              isAllDay(row.start) === (change.start ? isAllDay(change.start) : isAllDay(row.start));
            if (kindMatches) {
              next.start = shiftTime(row.start, change.shiftMs);
              next.end =
                change.durationMs === null
                  ? shiftTime(row.end, change.shiftMs)
                  : shiftTime(next.start, change.durationMs);
            }
          }
          return next;
        });
        break;
      }
      case 'respond': {
        const series = seriesKey(change.instanceKey);
        rows = rows.map((row) =>
          row.instanceKey === change.instanceKey ||
          (change.scope === 'all' && seriesKey(row.instanceKey) === series)
            ? { ...row, selfResponse: change.response }
            : row,
        );
        break;
      }
    }
  }
  return rows.sort((a, b) => msOf(a.start) - msOf(b.start) || msOf(b.end) - msOf(a.end));
}

/** Fields a create sets, as `pendingFields` names (field names match the contract's). */
function pendingOf(fields: CalendarEventFields): CalendarInstance['pendingFields'] {
  return Object.keys(fields) as CalendarInstance['pendingFields'];
}

export class CalendarStore {
  readonly #api: ApiClient;
  readonly #read: CalendarReadApi;
  readonly #debounceMs: number;
  readonly #held: (commandId: Id<'cmd'>) => boolean;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #listeners = new Set<() => void>();
  #overlay: OverlayEntry[] = [];
  #active: string | null = null;
  #generation = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #snapshot: WindowSnapshot | null = null;
  #undo: CalendarUndoEntry[] = [];
  readonly #unsubscribe: () => void;

  constructor(options: CalendarStoreOptions) {
    this.#api = options.api;
    this.#read = options.read;
    this.#debounceMs = options.debounceMs ?? 150;
    this.#held = options.held ?? (() => false);
    this.#unsubscribe = options.changes(() => this.invalidate());
  }

  dispose(): void {
    this.#unsubscribe();
    if (this.#timer) clearTimeout(this.#timer);
    this.#listeners.clear();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    this.#snapshot = null;
    for (const listener of this.#listeners) listener();
  }

  /** Shows the window `[from, to)` (instants in ms); fetches it unless a fresh answer is cached. */
  setWindow(from: number, to: number): void {
    const key = `${from}:${to}`;
    if (this.#active === key) return;
    this.#active = key;
    let entry = this.#cache.get(key);
    if (!entry) {
      entry = {
        key,
        from,
        to,
        response: null,
        fetchedAt: 0,
        offline: false,
        stale: true,
        requested: 0,
      };
      this.#cache.set(key, entry);
    }
    // Keep the cache small: the active window and its neighbours are what navigation needs.
    if (this.#cache.size > 12) {
      for (const k of this.#cache.keys()) {
        if (k === key) continue;
        this.#cache.delete(k);
        if (this.#cache.size <= 12) break;
      }
    }
    this.#emit();
    if (entry.stale) void this.#fetch(entry);
  }

  /** Marks every window stale and refetches the visible one after the debounce. */
  invalidate(): void {
    for (const entry of this.#cache.values()) entry.stale = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const entry = this.#active ? this.#cache.get(this.#active) : undefined;
      if (entry) void this.#fetch(entry);
    }, this.#debounceMs);
  }

  /** Refetches the visible window now (retry after offline). */
  refresh(): Promise<void> {
    const entry = this.#active ? this.#cache.get(this.#active) : undefined;
    return entry ? this.#fetch(entry) : Promise.resolve();
  }

  async #fetch(entry: CacheEntry): Promise<void> {
    const generation = ++this.#generation;
    entry.requested = generation;
    entry.stale = false;
    try {
      const response = await this.#read.instances(entry.from, entry.to);
      if (entry.requested !== generation) return;
      entry.response = response;
      entry.fetchedAt = generation;
      entry.offline = false;
      // This window's answer reflects the commands applied before it was asked for; those made
      // here are done. Another window's answer says nothing about them.
      const now = Date.now();
      this.#overlay = this.#overlay.filter(
        (op) =>
          op.appliedAt === null ||
          this.#held(op.id) ||
          ((op.appliedAt >= generation || op.windowKey !== entry.key) &&
            now - op.sentAt < OVERLAY_MAX_AGE_MS),
      );
    } catch {
      // Network or server failure: keep the last answer and say we are offline.
      if (entry.requested !== generation) return;
      entry.offline = true;
      entry.stale = true;
    }
    if (this.#cache.get(this.#active ?? '') === entry) this.#emit();
  }

  getSnapshot(): WindowSnapshot | null {
    if (this.#snapshot) return this.#snapshot;
    const entry = this.#active ? this.#cache.get(this.#active) : undefined;
    if (!entry) return null;
    this.#snapshot = {
      from: entry.from,
      to: entry.to,
      // Only commands this window's answer does not reflect yet.
      instances: applyOverlay(
        entry.response?.instances ?? [],
        this.#overlay.filter(
          (op) => op.appliedAt === null || entry.fetchedAt <= op.appliedAt || this.#held(op.id),
        ),
      ),
      loading: entry.response === null && !entry.offline,
      partial: entry.response?.partial ?? false,
      offline: entry.offline,
    };
    return this.#snapshot;
  }

  /** Commands with a pending overlay (sent, not yet reflected in a fetch). */
  pendingCount(): number {
    return this.#overlay.length;
  }

  // ---- Commands ------------------------------------------------------------------------------

  async #send(
    type: string,
    payload: unknown,
    change: OverlayChange | null,
    undoLabel: string | null,
  ): Promise<CommandOutcome> {
    const id = newId('cmd');
    const entry: OverlayEntry | null = change
      ? { id, change, appliedAt: null, windowKey: this.#active, sentAt: Date.now() }
      : null;
    if (entry) {
      this.#overlay.push(entry);
      this.#emit();
    }
    let response: CommandResponse;
    try {
      response = await this.#api.commands.send({ id, type, payload });
    } catch (error) {
      this.#drop(id);
      throw error;
    }
    if (response.status !== 'applied') {
      this.#drop(id);
      throw refusal(response);
    }
    if (entry) entry.appliedAt = this.#generation;
    const result = response.result as CalendarEventCommandResult;
    if (undoLabel && result?.undoable !== false) {
      this.#undo.push({ commandIds: [id], label: undoLabel });
      if (this.#undo.length > 20) this.#undo.shift();
    }
    this.invalidate();
    return { commandId: id, result };
  }

  #drop(id: Id<'cmd'>): void {
    const before = this.#overlay.length;
    this.#overlay = this.#overlay.filter((op) => op.id !== id);
    if (this.#overlay.length !== before) this.#emit();
  }

  /** Creates an event; it shows at once (with every field pending). */
  create(input: {
    calendarId: Id<'cal'>;
    mailboxId: Id<'mbx'>;
    fields: CalendarEventFields;
    conference?: ConferenceProvider;
    sendUpdates?: SendUpdates;
  }): Promise<CommandOutcome & { eventId: Id<'cev'> }> {
    const id = newId('cev');
    const { fields } = input;
    const instance: CalendarInstance = {
      instanceKey: id,
      eventId: id,
      calendarId: input.calendarId,
      mailboxId: input.mailboxId,
      eventType: 'default',
      status: 'confirmed',
      summary: fields.summary,
      location: fields.location ?? null,
      start: fields.start,
      end: fields.end,
      originalStart: null,
      recurring: Boolean(fields.recurrence && fields.recurrence.length > 0),
      seriesEditable: true,
      organizer: null,
      selfResponse: null,
      attendeeCount: fields.attendees?.length ?? 0,
      conference: input.conference
        ? { provider: input.conference, joinUrl: null, pending: true }
        : null,
      transparency: fields.transparency ?? 'opaque',
      visibility: fields.visibility ?? 'default',
      busyOnly: false,
      readThrough: false,
      canEdit: true,
      pendingFields: pendingOf(fields),
      revision: 0,
    };
    return this.#send(
      CALENDAR_COMMANDS.createEvent,
      {
        id,
        calendarId: input.calendarId,
        fields,
        ...(input.conference ? { conference: input.conference } : {}),
        ...(input.sendUpdates ? { sendUpdates: input.sendUpdates } : {}),
      },
      { kind: 'create', instance },
      'Event created',
    ).then((outcome) => ({ ...outcome, eventId: id }));
  }

  /** Changes an event, one occurrence, this and following, or the whole series. */
  update(input: {
    instance: CalendarInstance;
    scope: EditScope;
    patch: CalendarEventPatch;
    sendUpdates?: SendUpdates;
    /**
     * The instance's new times when the patch carries the series' times instead (a whole-series
     * move sends the master's shifted start); the overlay moves the instance to these.
     */
    instanceTimes?: { start: EventTime; end: EventTime };
  }): Promise<CommandOutcome> {
    const { instance, scope, patch } = input;
    const shown = input.instanceTimes ?? { start: patch.start, end: patch.end };
    const startMs = shown.start ? msOf(shown.start) : null;
    const endMs = shown.end ? msOf(shown.end) : null;
    const shiftMs = startMs === null ? 0 : startMs - msOf(instance.start);
    const durationMs =
      startMs !== null && endMs !== null
        ? endMs - startMs
        : endMs !== null
          ? endMs - msOf(instance.start)
          : null;
    return this.#send(
      CALENDAR_COMMANDS.updateEvent,
      {
        eventId: instance.eventId,
        ...(isOccurrence(instance) ? { instanceKey: instance.instanceKey } : {}),
        scope,
        patch,
        ...(input.sendUpdates ? { sendUpdates: input.sendUpdates } : {}),
      },
      {
        kind: 'update',
        instanceKey: instance.instanceKey,
        scope,
        shiftMs,
        durationMs,
        ...(shown.start ? { start: shown.start } : {}),
        ...(shown.end ? { end: shown.end } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch.location !== undefined ? { location: patch.location } : {}),
      },
      'Event changed',
    );
  }

  /**
   * "Delete this and following": the series is updated to end before the occurrence (the
   * server refuses a delete with scope `following`). Shows as a delete of the following
   * occurrences at once.
   */
  endSeries(input: {
    instance: CalendarInstance;
    masterId: Id<'cev'>;
    recurrence: string[];
    sendUpdates?: SendUpdates;
  }): Promise<CommandOutcome> {
    return this.#send(
      CALENDAR_COMMANDS.updateEvent,
      {
        eventId: input.masterId,
        scope: 'all',
        patch: { recurrence: input.recurrence },
        ...(input.sendUpdates ? { sendUpdates: input.sendUpdates } : {}),
      },
      { kind: 'delete', instanceKey: input.instance.instanceKey, scope: 'following' },
      'Events deleted',
    );
  }

  delete(input: {
    instance: CalendarInstance;
    scope: EditScope;
    sendUpdates?: SendUpdates;
    comment?: string;
  }): Promise<CommandOutcome> {
    const { instance, scope } = input;
    return this.#send(
      CALENDAR_COMMANDS.deleteEvent,
      {
        eventId: instance.eventId,
        ...(isOccurrence(instance) ? { instanceKey: instance.instanceKey } : {}),
        scope,
        ...(input.sendUpdates ? { sendUpdates: input.sendUpdates } : {}),
        ...(input.comment ? { comment: input.comment } : {}),
      },
      { kind: 'delete', instanceKey: instance.instanceKey, scope },
      'Event deleted',
    );
  }

  respond(input: {
    instance: CalendarInstance;
    scope: 'this' | 'all';
    response: RsvpResponse;
    sendResponse?: boolean;
    comment?: string;
  }): Promise<CommandOutcome> {
    const { instance, scope, response } = input;
    return this.#send(
      CALENDAR_COMMANDS.respond,
      {
        eventId: instance.eventId,
        ...(isOccurrence(instance) ? { instanceKey: instance.instanceKey } : {}),
        scope,
        response,
        sendResponse: input.sendResponse ?? true,
        ...(input.comment ? { comment: input.comment } : {}),
      },
      { kind: 'respond', instanceKey: instance.instanceKey, scope, response },
      response === 'accepted' ? 'Accepted' : response === 'declined' ? 'Declined' : 'Maybe',
    );
  }

  /** The newest undoable command, if any. */
  peekUndo(): CalendarUndoEntry | undefined {
    return this.#undo.at(-1);
  }

  /** Undoes the newest undoable command; resolves with what was undone, or null. */
  async undo(): Promise<{ entry: CalendarUndoEntry; result: CalendarUndoResult } | null> {
    const entry = this.#undo.pop();
    if (!entry) return null;
    let response: CommandResponse;
    try {
      response = await this.#api.commands.send({
        type: CALENDAR_COMMANDS.undo,
        payload: { commandIds: entry.commandIds },
      });
    } catch (error) {
      // Not sent (offline): keep it so Z works once we are back.
      this.#undo.push(entry);
      throw error;
    }
    if (response.status !== 'applied') throw refusal(response);
    this.invalidate();
    return { entry, result: response.result as CalendarUndoResult };
  }
}

export function createCalendarStore(options: CalendarStoreOptions): CalendarStore {
  return new CalendarStore(options);
}
