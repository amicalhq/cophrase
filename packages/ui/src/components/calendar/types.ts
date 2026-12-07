// SPDX-License-Identifier: AGPL-3.0-only

import type { LayoutEvent } from './layout.ts';

/** An event as the calendar views draw it (floating times in the display zone). */
export interface CalendarViewEvent extends LayoutEvent {
  title: string;
  /** Event palette key (`@cophrase/theme` EVENT_COLOR_NAMES). */
  color: string;
  location: string | null;
  /** Not yet at the provider. */
  pending: boolean;
  declined: boolean;
  /** Not answered, or answered maybe. */
  tentative: boolean;
  busyOnly: boolean;
  draggable: boolean;
  recurring: boolean;
  hasConference: boolean;
  /** Spoken with the event ("Work calendar"). */
  calendarName?: string;
}

/** The one event in the Tab order (roving tabindex): the selected one, else the first. */
export function focusKeyOf(
  events: readonly { key: string }[],
  selectedKey: string | null | undefined,
): string | undefined {
  if (selectedKey && events.some((e) => e.key === selectedKey)) return selectedKey;
  return events[0]?.key;
}

export interface TimeRangeChange {
  start: number;
  end: number;
  allDay: boolean;
}

/** Formatting the views need, supplied by the app (locale, 12/24 h). */
export interface CalendarFormatters {
  /** "9 AM" / "09:00" for an hour label (minutes since midnight). */
  hour(minutes: number): string;
  /** "9:30" for a time inside an event. */
  time(floating: number): string;
  /** "Wed" */
  weekdayShort(floating: number): string;
  /** "4" */
  dayOfMonth(floating: number): string;
  /** "Wednesday, November 4" (accessible names, agenda headings). */
  dayLong(floating: number): string;
}
