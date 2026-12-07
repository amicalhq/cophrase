// SPDX-License-Identifier: AGPL-3.0-only

// Between instances and the editor's draft: building a draft for a new or existing event, and
// turning a saved draft back into create fields or a minimal patch.
import {
  DAY_MS,
  dayKey,
  eventTimeOf,
  floatingOf,
  fromDayKey,
  ruleToRrule,
  rruleToRule,
  zoneOf,
  type RecurrenceRule,
  type SeriesStart,
} from '@cophrase/client';
import {
  isAllDay,
  type CalendarEvent,
  type CalendarEventDetail,
  type CalendarEventFields,
  type CalendarEventPatch,
  type CalendarInstance,
  type EventTime,
} from '@cophrase/contracts';
import type { EventDraft } from '@cophrase/ui';
import { hhmm } from './format.ts';

const MINUTE = 60_000;

export function seriesStartOf(
  draft: Pick<EventDraft, 'startDate' | 'allDay'>,
  zone: string,
): SeriesStart {
  return { date: draft.startDate, allDay: draft.allDay, timeZone: draft.allDay ? null : zone };
}

/** A new event's draft: `start`/`end` floating, `end` exclusive for all-day. */
export function newDraft(
  start: number,
  end: number,
  allDay: boolean,
  calendarId: string,
): EventDraft {
  return {
    title: '',
    allDay,
    startDate: dayKey(start),
    startTime: hhmm(start),
    endDate: allDay ? dayKey(Math.max(start, end - DAY_MS)) : dayKey(end),
    endTime: hhmm(end),
    calendarId,
    location: '',
    description: '',
    attendees: [],
    conference: false,
    recurrence: null,
  };
}

/** The editor's draft for an existing instance (series rule from the detail when known). */
export function draftOf(
  instance: CalendarInstance,
  detail: CalendarEventDetail | undefined,
  zone: string,
): EventDraft {
  const allDay = isAllDay(instance.start);
  const start = floatingOf(instance.start, zone);
  const end = floatingOf(instance.end, zone);
  const base = newDraft(start, end, allDay, instance.calendarId);
  const event = detail?.event;
  const seriesLines = detail?.series?.recurrence ?? event?.recurrence ?? null;
  const seriesStart = detail?.series?.start ?? event?.start ?? instance.start;
  const rule = seriesLines
    ? rruleToRule(seriesLines, {
        date: dayKey(floatingOf(seriesStart, zone)),
        allDay,
        timeZone: zoneOf(seriesStart) ?? (allDay ? null : zone),
      })
    : null;
  return {
    ...base,
    title: instance.summary,
    location: instance.location ?? '',
    description: detail?.descriptionText ?? '',
    attendees: (event?.attendees ?? [])
      .filter((a) => !a.self && !a.resource)
      .map((a) => ({ email: a.email, ...(a.name ? { name: a.name } : {}) })),
    conference: instance.conference !== null,
    recurrence: rule,
  };
}

/** Whether the instance's series rule can be edited here (inside the editor's subset). */
export function recurrenceEditable(
  instance: CalendarInstance,
  detail: CalendarEventDetail | undefined,
): boolean {
  if (!instance.recurring) return true;
  if (!instance.seriesEditable || detail?.seriesEditable === false) return false;
  const lines = detail?.series?.recurrence ?? detail?.event.recurrence ?? null;
  if (!lines) return detail !== undefined && detail.series === null;
  const seriesStart = detail?.series?.start ?? detail?.event.start ?? instance.start;
  return (
    rruleToRule(lines, {
      date: isAllDay(seriesStart) ? seriesStart.date : seriesStart.instant.slice(0, 10),
      allDay: isAllDay(seriesStart),
      timeZone: zoneOf(seriesStart),
    }) !== null
  );
}

export function timesOf(
  draft: EventDraft,
  zone: string,
  eventZone: string | null,
): { start: EventTime; end: EventTime } {
  if (draft.allDay) {
    return {
      start: { date: draft.startDate },
      end: { date: dayKey(fromDayKey(draft.endDate) + DAY_MS) },
    };
  }
  const at = (date: string, time: string) => {
    const [h, m] = time.split(':').map(Number);
    return fromDayKey(date) + ((h ?? 0) * 60 + (m ?? 0)) * MINUTE;
  };
  return {
    start: eventTimeOf(at(draft.startDate, draft.startTime), false, zone, eventZone),
    end: eventTimeOf(at(draft.endDate, draft.endTime), false, zone, eventZone),
  };
}

function rruleOf(rule: RecurrenceRule | null, draft: EventDraft, zone: string): string[] | null {
  return rule ? [ruleToRrule(rule, seriesStartOf(draft, zone))] : null;
}

/** Create fields from a new event's draft (empty optional fields left out). */
export function fieldsOf(draft: EventDraft, zone: string): CalendarEventFields {
  const { start, end } = timesOf(draft, zone, null);
  const recurrence = rruleOf(draft.recurrence, draft, zone);
  return {
    summary: draft.title.trim(),
    start,
    end,
    ...(draft.location.trim() ? { location: draft.location.trim() } : {}),
    ...(draft.description.trim() ? { description: draft.description } : {}),
    ...(recurrence ? { recurrence } : {}),
    ...(draft.attendees.length > 0
      ? {
          attendees: draft.attendees.map((a) => ({
            email: a.email,
            ...(a.name ? { name: a.name } : {}),
          })),
        }
      : {}),
  };
}

/** Only what changed between the opened draft and the saved one; null when nothing did. */
export function patchOf(
  before: EventDraft,
  after: EventDraft,
  instance: CalendarInstance,
  zone: string,
): CalendarEventPatch | null {
  const patch: CalendarEventPatch = {};
  const out = patch as Record<string, unknown>;
  if (after.title.trim() !== before.title.trim()) out.summary = after.title.trim();
  if (after.location.trim() !== before.location.trim())
    out.location = after.location.trim() || null;
  if (after.description !== before.description) out.description = after.description || null;
  const timesChanged =
    after.allDay !== before.allDay ||
    after.startDate !== before.startDate ||
    after.endDate !== before.endDate ||
    (!after.allDay && (after.startTime !== before.startTime || after.endTime !== before.endTime));
  if (timesChanged) {
    const { start, end } = timesOf(after, zone, zoneOf(instance.start));
    out.start = start;
    out.end = end;
  }
  const beforeRule = rruleOf(before.recurrence, before, zone)?.[0] ?? null;
  const afterRule = rruleOf(after.recurrence, after, zone)?.[0] ?? null;
  if (beforeRule !== afterRule) out.recurrence = afterRule ? [afterRule] : null;
  const emails = (d: EventDraft) =>
    d.attendees
      .map((a) => a.email.toLowerCase())
      .sort()
      .join(',');
  if (emails(before) !== emails(after)) {
    out.attendees = after.attendees.map((a) => ({
      email: a.email,
      ...(a.name ? { name: a.name } : {}),
    }));
  }
  return Object.keys(out).length > 0 ? patch : null;
}

/** A drag's new times as a patch, keeping the event's own zone. */
export function movePatch(
  instance: CalendarInstance,
  next: { start: number; end: number; allDay: boolean },
  zone: string,
): CalendarEventPatch {
  const eventZone = zoneOf(instance.start);
  return {
    start: eventTimeOf(next.start, next.allDay, zone, eventZone),
    end: eventTimeOf(next.end, next.allDay, zone, eventZone),
  };
}

const msOf = (time: EventTime) =>
  isAllDay(time) ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);

function shifted(time: EventTime, ms: number): EventTime {
  return isAllDay(time)
    ? { date: new Date(msOf(time) + ms).toISOString().slice(0, 10) }
    : { instant: new Date(msOf(time) + ms).toISOString(), timeZone: time.timeZone };
}

/**
 * A time change made on one occurrence, applied to the whole series: the master moves by the
 * same amount (and takes the new length). Other fields pass through. "This" and "following"
 * keep the occurrence's own times (the occurrence is, or starts, what changes). Null when the
 * change switches between all-day and timed: the series start would be guessed, so the caller
 * refuses it rather than move the series to the occurrence.
 */
export function seriesPatch(
  patch: CalendarEventPatch,
  instance: CalendarInstance,
  master: Pick<CalendarEvent, 'start' | 'end'>,
): CalendarEventPatch | null {
  if (!patch.start && !patch.end) return patch;
  const newStart = patch.start ?? instance.start;
  const newEnd = patch.end ?? instance.end;
  if (isAllDay(newStart) !== isAllDay(master.start)) return null;
  const delta = msOf(newStart) - msOf(instance.start);
  const length = msOf(newEnd) - msOf(newStart);
  const start = shifted(master.start, delta);
  return { ...patch, start, end: shifted(start, length) };
}

/** Messages for refusal codes (never provider text). */
export function refusalMessage(code: string): string {
  switch (code) {
    case 'read_only':
    case 'forbidden':
      return 'This calendar can’t be changed from here.';
    case 'not_organizer':
      return 'Only the organizer can change this event.';
    case 'no_write_access':
      return 'Connect calendar to make changes on this account.';
    case 'reconnect_required':
      return 'Reconnect this account to make changes.';
    case 'calendar_unavailable':
      return 'That calendar is unavailable right now.';
    case 'not_found':
      return 'That event no longer exists.';
    case 'invalid_recurrence':
      return 'That repeat rule isn’t supported.';
    case 'series_not_editable':
      return 'This series can only be changed in the provider’s calendar.';
    case 'already_sent':
      return 'Guests were already notified, so this can’t be undone.';
    case 'superseded':
      return 'A later change replaced it, so it wasn’t undone.';
    case 'conflict':
      return 'The event changed in the provider’s calendar; its change was kept.';
    case 'network':
      return 'You’re offline. Try again when connected.';
    default:
      return 'That change didn’t go through. Try again.';
  }
}
