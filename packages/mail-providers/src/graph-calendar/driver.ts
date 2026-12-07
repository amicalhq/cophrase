// SPDX-License-Identifier: AGPL-3.0-only

// Calendar conformance scenario driver for the Graph calendar fake.
import type { ProviderEventTime } from '../calendar/adapter.ts';
import type { CalendarScenarioDriver, ScenarioEvent } from '../calendar/conformance.ts';
import { graphAttendees, type GraphCalendarFake } from './fake.ts';
import { toGraphFields, toProviderEvent } from './mapping.ts';
import type { GraphEvent } from './types.ts';

function instantMs(time: ProviderEventTime): number {
  return 'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

/** A scenario event as Graph stores one another client created. */
export function scenarioToGraph(event: ScenarioEvent): Partial<GraphEvent> {
  const { organizer: _organizer, invitees, ...fields } = event;
  const body = toGraphFields(fields);
  if (invitees) body.attendees = graphAttendees(invitees);
  return body;
}

export function createGraphCalendarScenarioDriver(fake: GraphCalendarFake): CalendarScenarioDriver {
  return {
    reset: () => Promise.resolve(fake.reset()),
    primaryCalendarId: () => Promise.resolve(fake.primaryCalendarId),
    addCalendar: (input) =>
      Promise.resolve(
        fake.addCalendar({
          name: input.name,
          canEdit:
            input.accessRole === undefined ||
            input.accessRole === 'owner' ||
            input.accessRole === 'writer',
          ...(input.accessRole && input.accessRole !== 'owner'
            ? { owner: 'owner@example.com' }
            : {}),
        }),
      ),
    addEvent: (calendarId, event) => {
      const body = scenarioToGraph(event);
      const self = event.invitees?.find(
        (invitee) => invitee.email.toLowerCase() === fake.address.toLowerCase(),
      );
      return Promise.resolve(
        fake.addEvent(
          calendarId,
          body,
          event.organizer
            ? {
                organizer: event.organizer,
                ...(self?.response ? { selfResponse: self.response } : {}),
              }
            : undefined,
        ),
      );
    },
    updateEvent: (calendarId, providerId, patch) =>
      Promise.resolve(fake.updateEvent(calendarId, providerId, toGraphFields(patch))),
    deleteEvent: (calendarId, providerId) =>
      Promise.resolve(fake.deleteEvent(calendarId, providerId)),
    editOccurrence: (calendarId, masterId, originalStart, patch) =>
      Promise.resolve(
        fake.editOccurrence(calendarId, masterId, instantMs(originalStart), toGraphFields(patch)),
      ),
    cancelOccurrence: (calendarId, masterId, originalStart) =>
      Promise.resolve(fake.cancelOccurrence(calendarId, masterId, instantMs(originalStart))),
    expireCursors: () => Promise.resolve(fake.expireDeltaTokens()),
    throttleNext: (count, retryAfterMs) => Promise.resolve(fake.throttleNext(count, retryAfterMs)),
    loseNextResponse: () => Promise.resolve(fake.loseNextResponse()),
    // Teams links exist as soon as the event does.
    completeConferences: () => Promise.resolve(),
    inspect: (_calendarId, providerId) => {
      // The provider's truth includes the organizer's side (a decline may remove our copy).
      const event = fake.organizerView(providerId);
      return Promise.resolve(event ? toProviderEvent(event, { selfAddress: fake.address }) : null);
    },
    sentUpdates: () => Promise.resolve([...fake.sentUpdates]),
  };
}
