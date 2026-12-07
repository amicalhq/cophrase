// SPDX-License-Identifier: AGPL-3.0-only

// `availability` (exported for other modules) and `GET /v1/calendar/availability?from&to`: the
// user's own busy time, working hours and zone. Busy blocks come from calendars used for
// availability (preference; default on for calendars the user owns), leaving out declined,
// transparent and cancelled instances and `birthday`/`workingLocation` events; `outOfOffice`
// is `oof`, tentative answers or events `tentative`. A Graph range beyond the stored window is
// answered from the provider, or `partial: true` offline.
import type { BusyBlock, CalendarAvailability } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { readInstances, type ReadDeps } from '../read/instances.ts';
import { calendarSettings, calendarTimeZone } from '../read/settings.ts';
import { parseDate, zonedToInstant } from '../time/index.ts';

const NOT_BUSY_TYPES = new Set(['birthday', 'workingLocation']);

function instant(time: BusyBlock['start'] | { date: string }, zone: string): string {
  if (typeof time === 'string') return time;
  // All-day: midnight to midnight in the user's zone.
  return zonedToInstant(parseDate(time.date), zone).toISOString();
}

export async function availability(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  range: { from: Date; to: Date },
  deps: ReadDeps,
): Promise<CalendarAvailability> {
  const settings = await calendarSettings(db, ctx);
  const timeZone = calendarTimeZone(settings);
  const read = await readInstances(
    db,
    ctx,
    { from: range.from, to: range.to, availabilityOnly: true },
    deps,
  );
  const busy: BusyBlock[] = [];
  for (const { instance, selfResponse } of read.items) {
    if (instance.status === 'cancelled' || instance.transparency === 'transparent') continue;
    if (selfResponse === 'declined' || NOT_BUSY_TYPES.has(instance.eventType)) continue;
    const status: BusyBlock['status'] =
      instance.eventType === 'outOfOffice'
        ? 'oof'
        : selfResponse === 'tentative' || instance.status === 'tentative'
          ? 'tentative'
          : 'busy';
    const start =
      'date' in instance.start ? instant(instance.start, timeZone) : instance.start.instant;
    const end = 'date' in instance.end ? instant(instance.end, timeZone) : instance.end.instant;
    busy.push({
      start,
      end,
      status,
      ...(instance.readThrough ? {} : { eventId: instance.eventId }),
    });
  }
  return {
    timeZone,
    workingHours: settings.calendar.workingHours,
    busy,
    partial: read.partial,
  };
}
