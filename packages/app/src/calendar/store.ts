// SPDX-License-Identifier: AGPL-3.0-only

// The calendar collections and instance store for this page, created on first use and kept for
// its lifetime (like the mail store).
//
// Several workspaces: each has its own collections and instance store (its own client), and the
// page reads them merged: calendars, events and preferences as unions tagged with their
// workspace, instances as one window (`MergedCalendarStore`). An event's workspace is its
// calendar's: commands, detail reads and preference changes go there.
import {
  createCalendarCollections,
  createCalendarReadApi,
  createCalendarStore,
  createMergedCalendarStore,
  seriesKey,
  type ApiClient,
  type CalendarCollections,
  type CalendarInstanceStore,
  type CalendarReadApi,
} from '@cophrase/client';
import type { Id } from '@cophrase/ids';
import { serverConnection } from '../api.ts';
import { createUnionCollection } from '../workspace/union-collection.ts';
import { apiFor, isMultiWorkspace, workspaceSet, type WorkspaceStores } from '../workspace/set.ts';

export interface CalendarPageStore extends CalendarCollections {
  read: CalendarReadApi;
  instances: CalendarInstanceStore;
}

/** One workspace's calendar collections, reads and instance store. */
export interface WorkspaceCalendar extends CalendarCollections {
  read: CalendarReadApi;
  instances: CalendarInstanceStore;
  /** A Today window of its own (the panel never moves the calendar screen's window). */
  today: CalendarInstanceStore;
}

function changesOf(collections: CalendarCollections) {
  return (listener: () => void) => {
    const offs = [
      collections.calendars.subscribeChanges(listener),
      collections.events.subscribeChanges(listener),
      collections.preferences.subscribeChanges(listener),
    ];
    return () => {
      for (const off of offs) off.unsubscribe();
    };
  };
}

function makeCalendar(api: ApiClient, prefix?: string): WorkspaceCalendar {
  const collections = createCalendarCollections(api, { gcTime: 0, ...(prefix ? { prefix } : {}) });
  void collections.calendars.preload();
  void collections.events.preload();
  void collections.preferences.preload();
  const read = createCalendarReadApi(api);
  // Instance windows refetch (debounced) when calendars, events or preferences change.
  const changes = changesOf(collections);
  const instances = createCalendarStore({ api, read, changes });
  const today = createCalendarStore({ api, read, changes });
  return { ...collections, read, instances, today };
}

/** A workspace's calendar (several workspaces), made with its stores and stopped when it leaves. */
export function workspaceCalendar(stores: WorkspaceStores): WorkspaceCalendar {
  return stores.get(
    'calendar',
    () => makeCalendar(stores.api, `calendar:${stores.organizationId}`),
    (own) => {
      own.instances.dispose();
      own.today.dispose();
      for (const collection of [own.calendars, own.events, own.preferences])
        void collection.cleanup();
    },
  );
}

let store: CalendarPageStore | undefined;
/** Events a notification named the workspace of (before their row syncs), by event id. */
const eventHints = new Map<string, Id<'org'>>();

/**
 * A notification about an event names its workspace (several workspaces): its detail is read
 * there even before the event's row has synced.
 */
export function noteEventWorkspace(instanceKey: string, organizationId: string | undefined): void {
  if (!organizationId || !/^org_[0-9a-z]{26}$/.test(organizationId)) return;
  eventHints.set(seriesKey(instanceKey), organizationId as Id<'org'>);
  if (eventHints.size > 500) eventHints.delete(eventHints.keys().next().value!);
}

let todayStore: CalendarInstanceStore | undefined;

/** The workspace owning a calendar (several workspaces), from its synced row. */
export function calendarWorkspace(calendarId: string | undefined): Id<'org'> | undefined {
  if (!isMultiWorkspace() || !calendarId) return undefined;
  const row = calendarStore().calendars.state.get(calendarId as Id<'cal'>) as
    { organizationId?: Id<'org'> } | undefined;
  return row?.organizationId;
}

/** The client acting in a calendar's workspace (the shared one with one workspace). */
export function calendarApi(calendarId: string | undefined): ApiClient {
  return apiFor(calendarWorkspace(calendarId));
}

/** The workspace's own collections for a calendar (writes go there, never to the union). */
export function ownCalendar(calendarId: string): CalendarCollections {
  const organizationId = calendarWorkspace(calendarId);
  const entry = organizationId ? workspaceSet().get(organizationId) : undefined;
  return entry ? workspaceCalendar(entry.stores) : calendarStore();
}

function mergedCalendarStore(): CalendarPageStore {
  const set = workspaceSet();
  const parts = () =>
    set.entries().map((entry) => ({
      organizationId: entry.organizationId,
      calendar: workspaceCalendar(entry.stores),
    }));
  const union = <K extends keyof CalendarCollections>(key: K, getKey: (row: never) => string) =>
    createUnionCollection({
      id: `calendar-${key}:all`,
      getKey,
      sources: () =>
        parts().map((part) => ({
          organizationId: part.organizationId,
          collection: part.calendar[key] as never,
        })),
      subscribe: (listener) => set.subscribe(listener),
    }) as unknown as CalendarCollections[K];
  const calendars = union('calendars', (row: { id: string }) => row.id);
  const events = union('events', (row: { id: string }) => row.id);
  const preferences = union('preferences', (row: { calendarId: string }) => row.calendarId);
  const ownerOfCalendar = (calendarId: Id<'cal'>) =>
    (calendars.state.get(calendarId) as { organizationId?: Id<'org'> } | undefined)?.organizationId;
  const ownerOfEvent = (eventId: Id<'cev'>) =>
    (events.state.get(eventId) as { organizationId?: Id<'org'> } | undefined)?.organizationId ??
    eventHints.get(eventId);
  const partOf = (organizationId: Id<'org'> | undefined) =>
    organizationId ? parts().find((p) => p.organizationId === organizationId) : undefined;
  const read: CalendarReadApi = {
    instances: async (from, to, calendarIds) => {
      const answers = await Promise.all(
        parts().map((part) =>
          part.calendar.read.instances(
            from,
            to,
            calendarIds?.filter((id) => ownerOfCalendar(id) === part.organizationId),
          ),
        ),
      );
      return {
        instances: answers.flatMap((answer) => answer.instances),
        partial: answers.some((answer) => answer.partial),
      };
    },
    event: (eventId) =>
      (partOf(ownerOfEvent(eventId))?.calendar.read ?? createCalendarReadApi(apiFor(null))).event(
        eventId,
      ),
  };
  const merged = (pick: (calendar: WorkspaceCalendar) => CalendarInstanceStore) =>
    createMergedCalendarStore({
      parts: () =>
        parts().map((p) => ({ organizationId: p.organizationId, store: pick(p.calendar) })),
      subscribe: (listener) => set.subscribe(listener),
      ownerOfCalendar,
    });
  todayStore = merged((calendar) => calendar.today);
  return { calendars, events, preferences, read, instances: merged((c) => c.instances) };
}

export function calendarStore(): CalendarPageStore {
  if (store) return store;
  if (isMultiWorkspace()) {
    store = mergedCalendarStore();
    return store;
  }
  const own = makeCalendar(serverConnection().api);
  todayStore = own.today;
  store = { ...own };
  return store;
}

/** Today's agenda window (its own, merged across workspaces when several). */
export function todayCalendarStore(): CalendarInstanceStore {
  calendarStore();
  return todayStore!;
}
