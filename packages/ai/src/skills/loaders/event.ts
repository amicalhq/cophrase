// SPDX-License-Identifier: AGPL-3.0-only

// `event`: the event instance's detail (the invoking instance of an event-relative automation,
// else the user's next meeting; see event-detail.ts): title, time, place, organizer, status, the
// user's answer, attendees and the description, all as untrusted data (whoever sent the
// invitation wrote them), tagged [e1] for citations.
import type { CalendarEventDetail, EventPerson, EventTime } from '@cophrase/contracts';
import { truncateToTokens, untrustedContent } from '../../runtime/budget.ts';
import type { ContextLoader } from './builder.ts';
import { contextEvent } from './event-detail.ts';

/** Attendees listed at most (the rest counted). */
export const EVENT_ATTENDEE_LIMIT = 50;
/** The description's share of the prompt. */
export const EVENT_DESCRIPTION_TOKENS = 2_000;

function person(value: Pick<EventPerson, 'name' | 'email'>): string {
  return value.name ? `${value.name} <${value.email}>` : value.email;
}

function time(value: EventTime, zone: string): string {
  if ('date' in value) return `${value.date} (all day)`;
  const local = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(value.instant));
  return `${local} (${value.instant})`;
}

export function eventText(detail: CalendarEventDetail, zone: string): string {
  const event = detail.event;
  const attendees = event.attendees.filter((attendee) => !attendee.resource);
  const lines = [
    `Title: ${event.summary || '(no title)'}`,
    `When: ${time(event.start, zone)} to ${time(event.end, zone)}, ${zone}`,
    event.location ? `Where: ${event.location}` : '',
    event.status === 'cancelled' ? 'Status: cancelled' : '',
    event.organizer
      ? `Organizer: ${person(event.organizer)}${event.organizer.self ? ' (the user)' : ''}`
      : '',
    event.selfResponse ? `The user's answer: ${event.selfResponse}` : '',
    attendees.length > 0
      ? `Attendees:\n${attendees
          .slice(0, EVENT_ATTENDEE_LIMIT)
          .map(
            (a) =>
              `- ${person(a)}${a.self ? ' (the user)' : ''} · ${a.response}${a.optional ? ' · optional' : ''}`,
          )
          .join('\n')}${
          attendees.length > EVENT_ATTENDEE_LIMIT
            ? `\n- and ${attendees.length - EVENT_ATTENDEE_LIMIT} more`
            : ''
        }`
      : '',
    detail.descriptionText
      ? `Description:\n${truncateToTokens(detail.descriptionText, EVENT_DESCRIPTION_TOKENS)}`
      : '',
  ];
  return lines.filter(Boolean).join('\n');
}

export const eventLoader: ContextLoader<'event'> = async (_spec, input, builder) => {
  const resolved = await contextEvent(input, builder);
  if (!resolved) return;
  const tag = builder.tag({
    kind: 'event',
    eventId: resolved.ref.eventId,
    instanceKey: resolved.ref.instanceKey,
  });
  builder.blocks.push(
    `The meeting to prepare for: [${tag}] event id ${resolved.ref.eventId}\n` +
      untrustedContent(builder.trustOf(), eventText(resolved.detail, input.timeZone), 'Event'),
  );
};
