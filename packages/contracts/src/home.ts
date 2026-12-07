// SPDX-License-Identifier: Apache-2.0

// Home screen contracts: wallpaper references and the check-in checkpoint shared by server
// and client. Home makes no network calls.
import { z } from 'zod';

/** `HH:MM`, 24-hour, in the settings' time zone. */
export const CheckInTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const WallpaperRef = z.discriminatedUnion('kind', [
  /** Drawn in code from `id` (and an optional seed); no image file. */
  z.object({
    kind: z.literal('generated'),
    id: z.string().regex(/^[a-z0-9-]{1,40}$/),
    seed: z.number().int().optional(),
  }),
  /** A photo shipped with the app (listed in the credits file). There are no uploaded wallpapers. */
  z.object({ kind: z.literal('bundled'), id: z.string().regex(/^[a-z0-9-]{1,40}$/) }),
]);
export type WallpaperRef = z.infer<typeof WallpaperRef>;

export interface CheckInSchedule {
  enabled: boolean;
  times: readonly string[];
  /** IANA time zone, e.g. `Europe/Berlin`. */
  timeZone: string;
  /** "Check in now", ISO time; null when never used. */
  manualCheckInAt: string | null;
}

function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** The instant of a wall-clock time in `timeZone`; times skipped by DST move forward. */
function zonedInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  const first = wall - zoneOffsetMs(wall, timeZone);
  const second = wall - zoneOffsetMs(first, timeZone);
  return Math.max(first, second);
}

/**
 * The latest check-in at or before `now`: the most recent scheduled time in the schedule's time
 * zone or a manual check-in, whichever is later. Null when check-ins are off (nothing is held).
 * Mail that entered the Inbox after the checkpoint is held.
 */
export function checkpoint(now: Date, schedule: CheckInSchedule): Date | null {
  if (!schedule.enabled) return null;
  const at = now.getTime();
  let latest = Number.NEGATIVE_INFINITY;
  if (schedule.times.length > 0) {
    const local = new Date(at + zoneOffsetMs(at, schedule.timeZone));
    for (let back = 0; back <= 2; back += 1) {
      const day = new Date(
        Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - back),
      );
      for (const time of schedule.times) {
        const [hour, minute] = time.split(':').map(Number) as [number, number];
        const instant = zonedInstant(
          day.getUTCFullYear(),
          day.getUTCMonth(),
          day.getUTCDate(),
          hour,
          minute,
          schedule.timeZone,
        );
        if (instant <= at && instant > latest) latest = instant;
      }
    }
  }
  if (schedule.manualCheckInAt) {
    const manual = Date.parse(schedule.manualCheckInAt);
    if (manual <= at && manual > latest) latest = manual;
  }
  return Number.isFinite(latest) ? new Date(latest) : null;
}
