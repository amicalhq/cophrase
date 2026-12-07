// SPDX-License-Identifier: AGPL-3.0-only

// Schedule times. Structured schedules compile to croner patterns evaluated in an IANA zone.
// croner 11's fixed-time DST rule is the calendar's: a local time that does not exist (spring
// forward) runs at the first valid time after the gap, a local time that occurs twice (fall back)
// runs once, at its first occurrence (the DST corpus in test/scheduler.test.ts guards it).
// `interval` schedules are zone-free: every N minutes from the previous slot.
//
// Missed runs: a slot is "missed" when the scheduler reaches it more than `MISSED_RUN_GRACE_MS`
// late, or when a later slot is also already due (the app was closed, the server was down).
// `run_once` runs once however many slots were missed; `skip` runs nothing. Either way the next
// slot is the first one after now.
import { AI_LIMITS, type Schedule, type SchedulePattern, type Weekday } from '@cophrase/contracts';
import { Cron } from 'croner';

/** A slot reached later than this after its time counts as missed. */
export const MISSED_RUN_GRACE_MS = 10 * 60_000;

const CRON_DAYS: Record<Weekday, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

/**
 * The croner pattern of a `daily` or `cron` schedule (null for `interval`, and for `beforeEvent`,
 * whose slots come from calendar events).
 */
export function cronPattern(pattern: SchedulePattern): string | null {
  switch (pattern.kind) {
    case 'daily': {
      const [hours, minutes] = pattern.at.split(':').map(Number) as [number, number];
      const days = [...new Set(pattern.days.map((day) => CRON_DAYS[day]))].sort((a, b) => a - b);
      return `${minutes} ${hours} * * ${days.length === 7 ? '*' : days.join(',')}`;
    }
    case 'cron':
      return pattern.expression;
    case 'interval':
    case 'beforeEvent':
      return null;
  }
}

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Slots checked from now for the minimum spacing of a `daily` or `cron` schedule. */
export const SPACING_CHECK_SLOTS = 50;
/** How far ahead DST changes are looked for (13 months: every change of a year, from any day). */
export const SPACING_HORIZON_MS = 396 * 86_400_000;
/** Offsets are sampled this often to find DST changes. */
const OFFSET_SAMPLE_MS = 3 * 3_600_000;
/** Slots looked at on each side of a DST change. */
const DST_WINDOW_MS = 26 * 3_600_000;
/** More slots than this in a DST window means runs closer than any allowed spacing. */
const DST_WINDOW_MAX_SLOTS = 300;

export type ScheduleProblem = 'unknown_time_zone' | 'invalid_cron' | 'never_runs' | 'too_frequent';

/** The zone's UTC offset at `at`, in minutes. */
function offsetMinutes(format: Intl.DateTimeFormat, at: number): number {
  const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
  const local = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
  );
  return Math.round((local - Math.floor(at / 60_000) * 60_000) / 60_000);
}

/** Instants (the sample after the change) where the zone's offset changes within the horizon. */
function offsetChanges(zone: string, from: number): number[] {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const changes: number[] = [];
  let previous = offsetMinutes(format, from);
  for (let at = from + OFFSET_SAMPLE_MS; at <= from + SPACING_HORIZON_MS; at += OFFSET_SAMPLE_MS) {
    const offset = offsetMinutes(format, at);
    if (offset !== previous) changes.push(at);
    previous = offset;
  }
  return changes;
}

/** Whether two consecutive slots are closer than `min`. */
function tooClose(slots: readonly Date[], min: number): boolean {
  for (let i = 1; i < slots.length; i += 1) {
    if (slots[i]!.getTime() - slots[i - 1]!.getTime() < min) return true;
  }
  return false;
}

/**
 * Why a schedule cannot be used, or null: an unknown zone, a bad cron expression, one that never
 * runs, or one that runs more often than `AI_LIMITS.scheduleMinMinutes` (the interval minimum,
 * enforced for cron too). Checked in the schedule's own zone (`zone` resolves `system`) on the
 * next `SPACING_CHECK_SLOTS` slots after `now` (a cron expression is a product of field sets, so
 * its closest regular pair recurs within them) and on the slots around every DST change in the
 * next 13 months, where a gap or a repeated hour can bring two runs together.
 */
export function scheduleProblem(
  schedule: Schedule,
  options: { zone: string; now: Date },
): ScheduleProblem | null {
  if (schedule.timeZone !== 'system' && !isValidTimeZone(schedule.timeZone)) {
    return 'unknown_time_zone';
  }
  const pattern = cronPattern(schedule.pattern);
  if (pattern === null) return null;
  const resolved = scheduleZone(schedule, options.zone);
  const zone = isValidTimeZone(resolved) ? resolved : 'UTC';
  let cron: Cron;
  let slots: Date[];
  try {
    cron = new Cron(pattern, { timezone: zone, paused: true });
    slots = cron.nextRuns(SPACING_CHECK_SLOTS, options.now);
  } catch {
    return 'invalid_cron';
  }
  if (slots.length === 0) return 'never_runs';
  const min = AI_LIMITS.scheduleMinMinutes * 60_000;
  if (tooClose(slots, min)) return 'too_frequent';
  for (const change of offsetChanges(zone, options.now.getTime())) {
    const window: Date[] = [];
    let at: Date | null = new Date(change - DST_WINDOW_MS);
    while (window.length <= DST_WINDOW_MAX_SLOTS) {
      at = cron.nextRun(at);
      if (!at || at.getTime() > change + DST_WINDOW_MS) break;
      window.push(at);
    }
    if (window.length > DST_WINDOW_MAX_SLOTS || tooClose(window, min)) return 'too_frequent';
  }
  return null;
}

/** The schedule's zone: its own, or the user's (`system`). */
export function scheduleZone(schedule: Schedule, userZone: string): string {
  return schedule.timeZone === 'system' ? userZone : schedule.timeZone;
}

/**
 * The first slot strictly after `after`. `previous` anchors `interval` schedules (every N minutes
 * from the previous slot); without it the first interval slot is `after` + N minutes.
 */
export function nextSlot(
  schedule: Schedule,
  zone: string,
  after: Date,
  previous?: Date | null,
): Date | null {
  const pattern = schedule.pattern;
  // Event-relative slots are resolved from calendar events, not from the pattern alone.
  if (pattern.kind === 'beforeEvent') return null;
  if (pattern.kind === 'interval') {
    const every = pattern.everyMinutes * 60_000;
    if (!previous || previous.getTime() > after.getTime()) {
      return new Date(after.getTime() + every);
    }
    const steps = Math.floor((after.getTime() - previous.getTime()) / every) + 1;
    return new Date(previous.getTime() + steps * every);
  }
  const cron = new Cron(cronPattern(pattern)!, { timezone: zone, paused: true });
  return cron.nextRun(after) ?? null;
}

/** The next local `HH:MM` after `after` in `zone` (a snooze "until" time). */
export function nextLocalTime(at: string, zone: string, after: Date): Date {
  const [hours, minutes] = at.split(':').map(Number) as [number, number];
  const cron = new Cron(`${minutes} ${hours} * * *`, { timezone: zone, paused: true });
  return cron.nextRun(after)!;
}

export type SlotDecision =
  /** Run this slot (on time, or `run_once` after a gap). */
  | { run: true; missed: boolean; next: Date | null }
  /** `skip` after a gap: move on without running. */
  | { run: false; missed: true; next: Date | null };

/** What to do with a due slot at `now`. */
export function decideSlot(schedule: Schedule, zone: string, slot: Date, now: Date): SlotDecision {
  const next = nextSlot(schedule, zone, now, slot);
  const following = nextSlot(schedule, zone, slot, slot);
  const missed =
    now.getTime() - slot.getTime() > MISSED_RUN_GRACE_MS ||
    (following !== null && following.getTime() <= now.getTime());
  if (!missed) return { run: true, missed: false, next };
  return schedule.missedRun === 'run_once'
    ? { run: true, missed: true, next }
    : { run: false, missed: true, next };
}
