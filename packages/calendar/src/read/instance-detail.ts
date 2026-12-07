// SPDX-License-Identifier: AGPL-3.0-only

// One event instance's detail for other modules (`CalendarReader.event`): the stored row's detail
// (`calendarEventDetail`, with its access checks) with the instance's own start, end and status.
// A recurring series expanded locally is one stored row (the master) with many instances, so the
// read is keyed by `(eventId, instanceKey)`. Exceptions, stored occurrences and single events are
// their own rows and are returned as they are, only when the key's original start is theirs.
// Every occurrence's detail carries its series in `series` (the master), expanded or stored.
import type { CalendarEventDetail, EventTime } from '@cophrase/contracts';
import { organizationScope, type Executor, type ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError } from '@cophrase/server';
import { eq, inArray, or } from 'drizzle-orm';
import { events } from '../schema.ts';
import { calendarEventDetail, type DescriptionSanitizer } from './event.ts';
import { readInstances, type ReadDeps } from './instances.ts';

const DAY_MS = 86_400_000;
/** Instances longer than this are looked up as if they lasted this long (window bound). */
const MAX_LOOKUP_DURATION_MS = 30 * DAY_MS;

function splitKey(instanceKey: string): { base: string; original: string | null } {
  const colon = instanceKey.indexOf(':');
  return colon < 0
    ? { base: instanceKey, original: null }
    : { base: instanceKey.slice(0, colon), original: instanceKey.slice(colon + 1) };
}

function originalMs(original: string): number {
  return /^\d{4}-\d{2}-\d{2}$/.test(original)
    ? Date.parse(`${original}T00:00:00Z`)
    : Date.parse(original);
}

function timeMs(time: EventTime): number {
  return 'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

async function detailOrNull(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  eventId: Id<'cev'>,
  sanitize: DescriptionSanitizer | undefined,
): Promise<CalendarEventDetail | null> {
  try {
    return await calendarEventDetail(db, ctx, eventId, sanitize);
  } catch (error) {
    if (error instanceof ServerError && error.code === 'not_found') return null;
    throw error;
  }
}

/** A stored exception or cancellation of `master` at an original start, if any. */
async function memberAt(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId },
  master: CalendarEventDetail['event'],
  original: string,
): Promise<{ id: Id<'cev'>; kind: string } | null> {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(original)
    ? eq(events.originalStartDate, original)
    : eq(events.originalStartAt, new Date(original));
  const [row] = await db
    .select({ id: events.id, kind: events.kind })
    .from(events)
    .where(
      organizationScope(ctx).where(
        events,
        eq(events.calendarId, master.calendarId),
        inArray(events.kind, ['exception', 'occurrence', 'cancelled']),
        or(
          eq(events.recurringEventId, master.id),
          master.providerEventId ? eq(events.providerSeriesId, master.providerEventId) : undefined,
        ),
        at,
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The detail of one instance, or null when the event or instance is not there (deleted, not
 * readable by the caller, or the key does not belong to the event). For a locally expanded
 * series (`eventId` is the master, the key carries the original start) the detail is the
 * master's with the instance's `start`, `end`, `status` and `originalStart`; an occurrence that
 * was moved or edited since (an exception row) is returned as that row, a cancelled one with
 * status `cancelled`.
 */
export async function calendarInstanceDetail(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  eventId: Id<'cev'>,
  instanceKey: string,
  deps: ReadDeps,
  sanitize: DescriptionSanitizer | undefined,
): Promise<CalendarEventDetail | null> {
  const detail = await detailOrNull(db, ctx, eventId, sanitize);
  if (!detail) return null;
  const { base, original } = splitKey(instanceKey);
  const event = detail.event;
  if (original === null) return base === event.id ? detail : null;
  if (event.kind !== 'master') {
    // A stored occurrence or exception: the row is the instance. Its key is based on the master
    // and carries the row's own original start.
    if (base !== event.id && base !== event.recurringEventId) return null;
    return sameOriginal(original, event.originalStart) ? detail : null;
  }
  if (base !== event.id) return null;
  const at = originalMs(original);
  if (Number.isNaN(at)) return null;

  const member = await memberAt(db, ctx, event, original);
  if (member && member.kind !== 'cancelled') {
    return detailOrNull(db, ctx, member.id, sanitize);
  }
  const duration = Math.min(
    Math.max(timeMs(event.end) - timeMs(event.start), 0),
    MAX_LOOKUP_DURATION_MS,
  );
  // Two days either side covers any zone offset for all-day keys.
  const read = await readInstances(
    db,
    ctx,
    {
      from: new Date(at - 2 * DAY_MS),
      to: new Date(at + duration + 2 * DAY_MS),
      calendarIds: [event.calendarId],
    },
    deps,
  );
  const item = read.items.find((entry) => entry.instance.instanceKey === instanceKey);
  if (item && item.instance.eventId !== event.id) {
    return detailOrNull(db, ctx, item.instance.eventId, sanitize);
  }
  if (!item && member?.kind !== 'cancelled') return null;
  const originalStart: EventTime = /^\d{4}-\d{2}-\d{2}$/.test(original)
    ? { date: original }
    : { instant: new Date(original).toISOString(), timeZone: timeZoneOf(event.start) };
  return {
    ...detail,
    // Like an exception row's detail, an expanded occurrence carries its series (the master).
    series: event,
    event: {
      ...event,
      start: item?.instance.start ?? originalStart,
      end: item?.instance.end ?? shift(originalStart, duration),
      status: item ? item.instance.status : 'cancelled',
      originalStart: item?.instance.originalStart ?? originalStart,
    },
  };
}

/** Whether a key's original-start suffix names `originalStart` (dates exactly, instants by time). */
function sameOriginal(original: string, originalStart: EventTime | null): boolean {
  if (!originalStart) return false;
  if ('date' in originalStart) return original === originalStart.date;
  if (/^\d{4}-\d{2}-\d{2}$/.test(original)) return false;
  const at = Date.parse(original);
  return !Number.isNaN(at) && at === Date.parse(originalStart.instant);
}

function timeZoneOf(time: EventTime): string | null {
  return 'instant' in time ? (time.timeZone ?? null) : null;
}

function shift(time: EventTime, ms: number): EventTime {
  if ('date' in time) {
    return { date: new Date(Date.parse(`${time.date}T00:00:00Z`) + ms).toISOString().slice(0, 10) };
  }
  return { ...time, instant: new Date(Date.parse(time.instant) + ms).toISOString() };
}
