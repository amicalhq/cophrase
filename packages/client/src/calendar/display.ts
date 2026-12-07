// SPDX-License-Identifier: AGPL-3.0-only

// Instances as the grid shows them: wall-clock ("floating") start and end in the display zone,
// a palette color, and the flags that change how an event looks (pending, declined, busy-only)
// or what it allows (drag). The grid itself never sees zones or recurrence.
import {
  EVENT_COLOR_KEYS,
  isAllDay,
  type Calendar,
  type CalendarInstance,
  type CalendarPreference,
  type EventColorKey,
  type EventTime,
} from '@cophrase/contracts';
import { dayKey, fromFloating, toFloating } from './zone.ts';

export interface GridEvent {
  key: string;
  title: string;
  /** Floating wall-clock ms in the display zone (all-day: midnights, exclusive end). */
  start: number;
  end: number;
  allDay: boolean;
  color: EventColorKey;
  location: string | null;
  /** A command for it has not reached the provider yet. */
  pending: boolean;
  declined: boolean;
  /** Invited and not answered, or answered maybe. */
  tentative: boolean;
  /** A free/busy calendar: a block without details. */
  busyOnly: boolean;
  /** Move and resize allowed. */
  draggable: boolean;
  recurring: boolean;
  hasConference: boolean;
  /** The calendar's name, spoken with the event. */
  calendarName?: string;
}

export interface GridOptions {
  timeZone: string;
  /** Palette key per calendar (preference color, else the provider color's nearest key). */
  colorOf: (calendarId: string) => EventColorKey;
  /** Hidden calendars are left out. */
  isVisible: (calendarId: string) => boolean;
  showDeclined: boolean;
  /** Google `workingLocation` events. */
  showWorkingLocation: boolean;
  /** Calendar names for accessible labels. */
  nameOf?: (calendarId: string) => string | undefined;
}

/** Floating ms of an event time in the display zone. */
export function floatingOf(time: EventTime, timeZone: string): number {
  return isAllDay(time)
    ? Date.parse(`${time.date}T00:00:00Z`)
    : toFloating(Date.parse(time.instant), timeZone);
}

/** A floating time back to an event time: a date for all-day, else an instant in the event's zone. */
export function eventTimeOf(
  floating: number,
  allDay: boolean,
  displayZone: string,
  eventZone: string | null,
): EventTime {
  if (allDay) return { date: dayKey(floating) };
  return {
    instant: new Date(fromFloating(floating, displayZone)).toISOString(),
    timeZone: eventZone ?? displayZone,
  };
}

/** The event's own zone, when it has one (edits keep it). */
export function zoneOf(time: EventTime): string | null {
  return isAllDay(time) ? null : time.timeZone;
}

export function toGridEvent(instance: CalendarInstance, options: GridOptions): GridEvent {
  const allDay = isAllDay(instance.start);
  const start = floatingOf(instance.start, options.timeZone);
  let end = floatingOf(instance.end, options.timeZone);
  if (end < start) end = start;
  return {
    key: instance.instanceKey,
    title: instance.busyOnly ? 'Busy' : instance.summary || '(No title)',
    start,
    end,
    allDay,
    color: options.colorOf(instance.calendarId),
    location: instance.busyOnly ? null : instance.location,
    pending: instance.pendingFields.length > 0 || instance.revision === 0,
    declined: instance.selfResponse === 'declined',
    tentative: instance.selfResponse === 'needsAction' || instance.selfResponse === 'tentative',
    busyOnly: instance.busyOnly,
    draggable:
      instance.canEdit &&
      !instance.readThrough &&
      !instance.busyOnly &&
      (!instance.recurring || instance.seriesEditable),
    recurring: instance.recurring,
    hasConference: instance.conference?.joinUrl != null,
    ...(options.nameOf?.(instance.calendarId)
      ? { calendarName: options.nameOf(instance.calendarId)! }
      : {}),
  };
}

/** Visible instances as grid events, in start order. */
export function toGridEvents(
  instances: readonly CalendarInstance[],
  options: GridOptions,
): GridEvent[] {
  const out: GridEvent[] = [];
  for (const instance of instances) {
    if (!options.isVisible(instance.calendarId)) continue;
    if (instance.status === 'cancelled') continue;
    if (!options.showDeclined && instance.selfResponse === 'declined') continue;
    if (!options.showWorkingLocation && instance.eventType === 'workingLocation') continue;
    out.push(toGridEvent(instance, options));
  }
  return out.sort(
    (a, b) =>
      a.start - b.start || b.end - b.start - (a.end - a.start) || a.key.localeCompare(b.key),
  );
}

/** Who may change a calendar's events at all. */
export function isWritable(calendar: Pick<Calendar, 'accessRole'>): boolean {
  return calendar.accessRole === 'owner' || calendar.accessRole === 'writer';
}

/** "Read-only" / "Free/busy only" labels for the calendar list. */
export function accessLabel(calendar: Pick<Calendar, 'accessRole'>): string | null {
  if (calendar.accessRole === 'reader') return 'Read-only';
  if (calendar.accessRole === 'freeBusyReader') return 'Free/busy only';
  return null;
}

/** Keys calendars without any color are spread over (no gray: it reads as "busy"). */
const DEFAULT_COLORS = EVENT_COLOR_KEYS.filter((key) => key !== 'gray');

/** A stable palette key for a calendar id (FNV-1a over the id). */
export function defaultCalendarColor(calendarId: string): EventColorKey {
  let hash = 0x811c9dc5;
  for (let i = 0; i < calendarId.length; i++) {
    hash ^= calendarId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return DEFAULT_COLORS[hash % DEFAULT_COLORS.length]!;
}

/**
 * The calendar's palette key: the user's choice, else the provider color's nearest key, else a
 * stable key from its id (so calendars without colors do not all look alike).
 */
export function calendarColor(
  calendar: Pick<Calendar, 'id' | 'providerColor'>,
  preference: Pick<CalendarPreference, 'color'> | undefined,
  nearest: (hex: string | null) => EventColorKey,
): EventColorKey {
  if (preference?.color) return preference.color;
  return calendar.providerColor
    ? nearest(calendar.providerColor)
    : defaultCalendarColor(calendar.id);
}
