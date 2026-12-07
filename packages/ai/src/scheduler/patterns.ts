// SPDX-License-Identifier: AGPL-3.0-only

// Per-pattern slot resolvers. `resolveSchedule` answers what `next_run_at` holds for a scheduled
// automation:
//
// - cron-like patterns (`daily`, `cron`, `interval`): `{ slot, events: [] }` at `nextSlot`;
// - `beforeEvent`: the earliest future slot (event start − N minutes) shared by every qualifying
//   event instance at it, when that slot is within `RESCAN_MS`; otherwise `{ rescan: now + 10
//   min }`, a wake that only looks again (it never executes the automation).
//
// Event slots are instants (start − N minutes), so they follow the calendar's own zone and DST
// handling: no local-time arithmetic happens here. Instances come from the calendar module's
// instance read over the next 48 hours (`EVENT_LOOKAHEAD_MS`); one qualifies when it is timed (an
// all-day one only with `includeAllDay`, starting at local midnight in the schedule's zone), not
// cancelled, a normal event (no focus time, out-of-office or working location), not a busy-only
// block, not declined by the user (unless `includeDeclined`), in the chosen calendars, and has
// at least `minAttendees` attendees besides the user (rooms and other resources not counted,
// from the instance's detail, read only for instances whose slot is due or near).
//
// `eventChange` re-reads one instance by `(eventId, instanceKey)` when its run is planned:
// gone, cancelled, moved (another start) or declined means the run does nothing.
import {
  isAllDay,
  type CalendarEventDetail,
  type CalendarInstance,
  type EventInstanceRef,
  type Schedule,
  type SchedulePattern,
} from '@cophrase/contracts';
import type { ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { localDay } from '../runtime/settings.ts';
import type { SkillCalendar } from '../skills/services.ts';
import { MISSED_RUN_GRACE_MS, nextSlot, scheduleZone } from './schedule.ts';

/** A `beforeEvent` automation looks again this often when no slot is near (equal to the grace). */
export const RESCAN_MS = 10 * 60_000;
/** Instances are read this far ahead (more than the longest `minutesBefore` plus a rescan). */
export const EVENT_LOOKAHEAD_MS = 48 * 3_600_000;
/** Instance details read at most per resolution (the near and due instances). */
const MAX_DETAIL_READS = 50;

export type BeforeEventPattern = Extract<SchedulePattern, { kind: 'beforeEvent' }>;
export type BeforeEventFilter = BeforeEventPattern['filter'];

/** What `next_run_at` holds: a slot (with the event instances due at it) or a rescan. */
export type SlotResolution = { rescan: Date } | { slot: Date; events: EventInstanceRef[] };

export interface Owner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

/** An event instance with its prep slot. */
export interface SlottedInstance {
  ref: EventInstanceRef;
  /** The instance's start (ms). */
  start: number;
  /** start − minutesBefore (ms). */
  slot: number;
  /**
   * The detail read when the instance qualified (due instances): handed to the run's plan so
   * the wake does not read it twice.
   */
  detail?: CalendarEventDetail;
}

/** The instant an instance starts (all-day: local midnight of its date in `zone`). */
function startMs(instance: { start: CalendarInstance['start'] }, zone: string): number {
  if (!isAllDay(instance.start)) return Date.parse(instance.start.instant);
  const wall = Date.parse(`${instance.start.date}T00:00:00Z`);
  // −offset at the zone's midnight near `wall`; two hours past the approximate local midnight of
  // the date is always inside that local day.
  const minusOffset = localDay(wall, zone).start - Date.parse(isoDate(wall, zone));
  return localDay(wall + minusOffset + 2 * 3_600_000, zone).start;
}

/** The UTC midnight of the local date of `at` in `zone` (offset helper for `startMs`). */
function isoDate(at: number, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T00:00:00Z`;
}

/** The run key part of an instance: its start as a UTC ISO instant. */
export function startInstant(ref: Pick<EventInstanceRef, 'start'>): string {
  return new Date(ref.start).toISOString();
}

/** What the instance list alone can rule out (the attendee count is checked on the detail). */
export function listedQualifies(instance: CalendarInstance, filter: BeforeEventFilter): boolean {
  if (instance.status === 'cancelled' || instance.busyOnly) return false;
  if (instance.eventType !== 'default') return false;
  if (isAllDay(instance.start) && !filter.includeAllDay) return false;
  if (!filter.includeDeclined && instance.selfResponse === 'declined') return false;
  if (filter.calendarIds && !filter.calendarIds.includes(instance.calendarId)) return false;
  // Hidden guest lists read as 0: then the detail decides. Otherwise this skips needless reads.
  return instance.attendeeCount === 0 || instance.attendeeCount >= filter.minAttendees;
}

/** Attendees besides the user (resources such as rooms not counted). */
export function otherAttendees(
  detail: CalendarEventDetail,
): CalendarEventDetail['event']['attendees'] {
  return detail.event.attendees.filter((attendee) => !attendee.self && !attendee.resource);
}

/** Whether an instance's detail still qualifies (status, response, attendees). */
export function detailQualifies(detail: CalendarEventDetail, filter: BeforeEventFilter): boolean {
  if (detail.event.status === 'cancelled') return false;
  if (!filter.includeDeclined && detail.event.selfResponse === 'declined') return false;
  return otherAttendees(detail).length >= filter.minAttendees;
}

/** Why a planned event instance should not be prepared any more, or null when it still should. */
export type EventChange = 'gone' | 'cancelled' | 'moved' | 'declined' | 'calendar_unavailable';

/**
 * What changed in an instance's detail against its planned ref: gone (null detail), cancelled,
 * moved (another start; all-day events by their local midnight in `zone`) or declined.
 */
export function changeOf(
  detail: CalendarEventDetail | null,
  ref: EventInstanceRef,
  filter: BeforeEventFilter,
  zone: string,
): EventChange | null {
  if (!detail) return 'gone';
  if (detail.event.status === 'cancelled') return 'cancelled';
  if (startMs(detail.event, zone) !== Date.parse(ref.start)) return 'moved';
  if (!filter.includeDeclined && detail.event.selfResponse === 'declined') return 'declined';
  return null;
}

/**
 * Re-reads one instance by `(eventId, instanceKey)` and says what changed (`changeOf`). Throws
 * when the calendar read fails (the caller defers).
 */
export async function eventChange(
  calendar: SkillCalendar | undefined,
  owner: Owner,
  ref: EventInstanceRef,
  filter: BeforeEventFilter,
  zone: string,
): Promise<EventChange | null> {
  if (!calendar) return 'calendar_unavailable';
  const detail = await calendar.event(owner, ref.eventId, ref.instanceKey);
  return changeOf(detail, ref, filter, zone);
}

export interface EventSlots {
  /**
   * Qualifying instances whose slot passed within the grace window and whose event has not
   * started: each gets one keyed run at this wake.
   */
  due: SlottedInstance[];
  /** What `next_run_at` becomes: the next slot within `RESCAN_MS`, or a rescan. */
  next: SlotResolution;
}

/**
 * Reads the next 48 hours of instances once and answers both what is due at `now` and what
 * comes next (see the header). Details are read only for instances whose slot is due or within
 * the next rescan, at most `MAX_DETAIL_READS`; a due instance carries its detail to the run's
 * plan. Worst case per wake: one instance read and 50 detail reads, then per prepared instance
 * one more detail read by the skill's `event` loader (the content is read fresh), plus one per
 * open run resumed.
 */
export async function resolveEventSlots(input: {
  calendar: SkillCalendar;
  owner: Owner;
  pattern: BeforeEventPattern;
  zone: string;
  now: Date;
}): Promise<EventSlots> {
  const { calendar, owner, pattern, zone } = input;
  const now = input.now.getTime();
  const before = pattern.minutesBefore * 60_000;
  const instances = await calendar.instances(owner, {
    from: input.now,
    to: new Date(now + EVENT_LOOKAHEAD_MS),
  });
  const seen = new Set<string>();
  const candidates: (SlottedInstance & { instance: CalendarInstance })[] = [];
  for (const instance of instances) {
    if (!listedQualifies(instance, pattern.filter)) continue;
    const start = startMs(instance, zone);
    if (Number.isNaN(start) || start <= now) continue;
    const ref: EventInstanceRef = {
      eventId: instance.eventId,
      instanceKey: instance.instanceKey,
      start: new Date(start).toISOString(),
    };
    const key = `${ref.eventId}|${ref.instanceKey}|${ref.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ ref, start, slot: start - before, instance });
  }
  candidates.sort((a, b) => a.slot - b.slot || a.ref.eventId.localeCompare(b.ref.eventId) || 0);
  let reads = 0;
  const qualifying = async (candidate: SlottedInstance): Promise<CalendarEventDetail | null> => {
    if (reads >= MAX_DETAIL_READS) return null;
    reads += 1;
    const detail = await calendar.event(owner, candidate.ref.eventId, candidate.ref.instanceKey);
    return detail && detailQualifies(detail, pattern.filter) ? detail : null;
  };
  const qualifies = async (candidate: SlottedInstance) => (await qualifying(candidate)) !== null;
  const due: SlottedInstance[] = [];
  for (const candidate of candidates) {
    if (candidate.slot > now) break;
    if (candidate.slot < now - MISSED_RUN_GRACE_MS) continue;
    const detail = await qualifying(candidate);
    if (detail) due.push({ ...strip(candidate), detail });
  }
  // The earliest future slot whose instances qualify, if it is near.
  let next: SlotResolution = { rescan: new Date(now + RESCAN_MS) };
  const near = candidates.filter((c) => c.slot > now && c.slot <= now + RESCAN_MS);
  for (let i = 0; i < near.length;) {
    const slot = near[i]!.slot;
    const group: SlottedInstance[] = [];
    for (; i < near.length && near[i]!.slot === slot; i += 1) {
      if (await qualifies(near[i]!)) group.push(strip(near[i]!));
    }
    if (group.length > 0) {
      next = { slot: new Date(slot), events: group.map((c) => c.ref) };
      break;
    }
  }
  return { due, next };
}

function strip(candidate: SlottedInstance): SlottedInstance {
  return { ref: candidate.ref, start: candidate.start, slot: candidate.slot };
}

/**
 * What `next_run_at` becomes for a scheduled automation after `now` (null: a cron pattern that
 * never runs again). `beforeEvent` needs the calendar; without it the automation only rescans.
 */
export async function resolveSchedule(
  schedule: Schedule,
  input: {
    userZone: string;
    now: Date;
    previous?: Date | null;
    owner: Owner;
    calendar?: SkillCalendar | undefined;
  },
): Promise<SlotResolution | null> {
  const zone = scheduleZone(schedule, input.userZone);
  const pattern = schedule.pattern;
  if (pattern.kind !== 'beforeEvent') {
    const slot = nextSlot(schedule, zone, input.now, input.previous ?? null);
    return slot ? { slot, events: [] } : null;
  }
  if (!input.calendar) return { rescan: new Date(input.now.getTime() + RESCAN_MS) };
  const { next } = await resolveEventSlots({
    calendar: input.calendar,
    owner: input.owner,
    pattern,
    zone,
    now: input.now,
  });
  return next;
}

/** The instant a resolution stores in `next_run_at`. */
export function resolutionAt(resolution: SlotResolution | null): Date | null {
  if (!resolution) return null;
  return 'rescan' in resolution ? resolution.rescan : resolution.slot;
}

/** The local day (in the schedule's zone) the daily prep cap counts in. */
export function prepDay(now: Date, zone: string): { start: Date; end: Date } {
  const day = localDay(now.getTime(), zone);
  return { start: new Date(day.start), end: new Date(day.end) };
}
