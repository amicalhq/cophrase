// SPDX-License-Identifier: AGPL-3.0-only

// The event instance the `event` and `eventThreads` loaders read, resolved once per context: the
// invoking instance of an event-relative automation run (`invocation.event`, read by
// `(eventId, instanceKey)` from the calendar module), or, from chat and the palette, the user's
// next meeting within 24 hours (timed, not cancelled or declined, with someone besides the user).
import {
  isAllDay,
  type CalendarEventDetail,
  type CalendarInstance,
  type EventInstanceRef,
} from '@cophrase/contracts';
import type { ContextBuilder, LoadContextInput } from './builder.ts';
import { HOUR_MS } from './builder.ts';

/** Without an invoking event, the next meeting is looked for this far ahead. */
export const NEXT_MEETING_WINDOW_MS = 24 * HOUR_MS;
/** Instance details read at most when looking for the next meeting. */
const NEXT_MEETING_READS = 10;

export interface ResolvedEvent {
  ref: EventInstanceRef;
  detail: CalendarEventDetail;
}

const resolved = new WeakMap<ContextBuilder, Promise<ResolvedEvent | null>>();

/** Attendees besides the user, rooms and other resources left out. */
export function attendeesBesidesUser(
  detail: CalendarEventDetail,
): CalendarEventDetail['event']['attendees'] {
  return detail.event.attendees.filter((attendee) => !attendee.self && !attendee.resource);
}

function upcoming(instance: CalendarInstance, now: number): boolean {
  return (
    instance.status !== 'cancelled' &&
    !instance.busyOnly &&
    instance.eventType === 'default' &&
    instance.selfResponse !== 'declined' &&
    !isAllDay(instance.start) &&
    Date.parse(instance.start.instant) > now
  );
}

async function resolve(
  input: LoadContextInput,
  builder: ContextBuilder,
): Promise<ResolvedEvent | null> {
  const { calendar } = input;
  if (!calendar) {
    builder.notes.push('The calendar is not available.');
    return null;
  }
  const invoked = input.invocation.event;
  if (invoked) {
    const detail = await calendar.event(input.ctx, invoked.eventId, invoked.instanceKey);
    if (!detail) {
      builder.notes.push('The event is no longer on the calendar.');
      return null;
    }
    return { ref: invoked, detail };
  }
  const instances = await calendar.instances(input.ctx, {
    from: new Date(input.now),
    to: new Date(input.now + NEXT_MEETING_WINDOW_MS),
  });
  const next = instances
    .filter((instance) => upcoming(instance, input.now))
    .sort(
      (a, b) =>
        Date.parse((a.start as { instant: string }).instant) -
        Date.parse((b.start as { instant: string }).instant),
    )
    .slice(0, NEXT_MEETING_READS);
  for (const instance of next) {
    const detail = await calendar.event(input.ctx, instance.eventId, instance.instanceKey);
    if (!detail || attendeesBesidesUser(detail).length === 0) continue;
    return {
      ref: {
        eventId: instance.eventId,
        instanceKey: instance.instanceKey,
        start: new Date((instance.start as { instant: string }).instant).toISOString(),
      },
      detail,
    };
  }
  builder.notes.push('No meeting with other people in the next 24 hours.');
  return null;
}

/** The context's event instance (resolved once, shared by both loaders). */
export function contextEvent(
  input: LoadContextInput,
  builder: ContextBuilder,
): Promise<ResolvedEvent | null> {
  let value = resolved.get(builder);
  if (!value) {
    value = resolve(input, builder);
    resolved.set(builder, value);
  }
  return value;
}
