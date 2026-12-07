// SPDX-License-Identifier: AGPL-3.0-only

// Calendar conformance scenario driver for the Google Calendar fake.
import type { CalendarScenarioDriver, ScenarioEvent } from '../calendar/conformance.ts';
import type { ProviderEventTime } from '../calendar/adapter.ts';
import type { GoogleCalendarFake } from './fake.ts';
import { fromEventFields, toProviderEvent } from './mapping.ts';
import type { GoogleEvent } from './types.ts';

function instantMs(time: ProviderEventTime): number {
  return 'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

/** A scenario event as Google stores one another client created. */
export function scenarioToGoogle(event: ScenarioEvent): Partial<GoogleEvent> {
  const { organizer, invitees, ...fields } = event;
  const body = fromEventFields(fields);
  if (organizer) body.organizer = { email: organizer };
  if (invitees) {
    body.attendees = invitees.map((invitee) => ({
      email: invitee.email,
      responseStatus: invitee.response ?? 'needsAction',
    }));
  }
  return body;
}

export function createGoogleCalendarScenarioDriver(
  fake: GoogleCalendarFake,
): CalendarScenarioDriver {
  return {
    reset: () => Promise.resolve(fake.reset()),
    primaryCalendarId: () => Promise.resolve(fake.address),
    addCalendar: (input) =>
      Promise.resolve(
        fake.addCalendar({
          name: input.name,
          ...(input.accessRole ? { accessRole: input.accessRole } : {}),
        }),
      ),
    addEvent: (calendarId, event) =>
      Promise.resolve(fake.addEvent(calendarId, scenarioToGoogle(event))),
    updateEvent: (calendarId, providerId, patch) =>
      Promise.resolve(
        fake.updateEvent(calendarId, providerId, fromEventFields(patch, { forPatch: true })),
      ),
    deleteEvent: (calendarId, providerId) =>
      Promise.resolve(fake.deleteEvent(calendarId, providerId)),
    editOccurrence: (calendarId, masterId, originalStart, patch) =>
      Promise.resolve(
        fake.editOccurrence(
          calendarId,
          masterId,
          instantMs(originalStart),
          fromEventFields(patch, { forPatch: true }),
        ),
      ),
    cancelOccurrence: (calendarId, masterId, originalStart) =>
      Promise.resolve(fake.cancelOccurrence(calendarId, masterId, instantMs(originalStart))),
    expireCursors: () => Promise.resolve(fake.expireSyncTokens()),
    throttleNext: (count, retryAfterMs) => Promise.resolve(fake.throttleNext(count, retryAfterMs)),
    loseNextResponse: () => Promise.resolve(fake.loseNextResponse()),
    completeConferences: () => Promise.resolve(fake.completeConferences()),
    inspect: (calendarId, providerId) => {
      const event = fake.event(calendarId, providerId);
      return Promise.resolve(event ? toProviderEvent(event) : null);
    },
    sentUpdates: () =>
      Promise.resolve(fake.sentUpdates.map((entry) => (entry.value === 'none' ? 'none' : 'all'))),
  };
}
