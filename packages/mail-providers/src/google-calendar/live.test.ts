// SPDX-License-Identifier: AGPL-3.0-only

// Live checks against a real Google Calendar account. Skipped: they write to a real calendar and
// send real invitation email, so they run only on the user's approved test accounts, on explicit
// request. To run one, replace `describe.skip` with `describe` locally and set:
//   GOOGLE_CALENDAR_LIVE_TOKEN     an access token with the `calendar` scope (test account)
//   GOOGLE_CALENDAR_LIVE_GUEST     a second approved test address (receives invitations)
// When an answer differs from what the fake does, update the fake to match.
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import { createGoogleCalendarAdapter } from './adapter.ts';
import { DEFAULT_GOOGLE_CALENDAR_BASE_URL } from './http.ts';
import { icsToGoogleEvent } from './ics.ts';

const token = process.env.GOOGLE_CALENDAR_LIVE_TOKEN ?? '';
const guest = process.env.GOOGLE_CALENDAR_LIVE_GUEST ?? '';

function adapter() {
  return createGoogleCalendarAdapter({
    credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve(token) },
  });
}

const start = Date.now() + 7 * 86_400_000;

describe.skip('Google Calendar live checks', () => {
  it('records whether an RSVP emails the organizer, with and without sendUpdates', async () => {
    // Needs an invitation from GOOGLE_CALENDAR_LIVE_GUEST already on the test calendar: answer it
    // with sendResponse true, then false, and check the guest's inbox for response emails.
    const calendars = await adapter().listCalendars();
    const primary = calendars.find((c) => c.isPrimary)!;
    const instances = await adapter().instancesInRange(
      primary,
      new Date(),
      new Date(start + 30 * 86_400_000),
    );
    const invite = instances.find((e) => e.organizer?.email === guest);
    expect(invite, 'an invitation from the guest address').toBeDefined();
    const ref = { calendarProviderId: primary.providerId, providerId: invite!.providerId };
    await adapter().respond(ref, 'accepted', { sendResponse: true });
    await adapter().respond(ref, 'tentative', { sendResponse: false });
    // The self-only form must leave every other attendee's response as it was.
    const after = await adapter().getEvent(ref);
    console.log(JSON.stringify(after?.attendees.map((a) => [a.email, a.response])));
  });

  it('records whether an organizer PATCH of attendees without responseStatus resets responses', async () => {
    // Creates a meeting with the guest, waits for the guest to accept in Google Calendar (manual
    // step), then patches the attendee list without responseStatus and prints the responses.
    const primary = (await adapter().listCalendars()).find((c) => c.isPrimary)!;
    const created = await adapter().insert(
      primary.providerId,
      {
        summary: 'Attendee patch check',
        start: { instant: new Date(start).toISOString(), zone: 'UTC' },
        end: { instant: new Date(start + 3_600_000).toISOString(), zone: 'UTC' },
        attendees: [{ email: guest }],
      },
      {
        clientId: `cev_${'0'.repeat(26)}`,
        providerEventId: `livecheck${Date.now()}`,
        sendUpdates: 'all',
      },
    );
    const ref = { calendarProviderId: primary.providerId, providerId: created.event.providerId };
    const patched = await adapter().patch(
      ref,
      { attendees: [{ email: guest }, { email: `second-${guest}` }] },
      { sendUpdates: 'none' },
    );
    console.log(JSON.stringify(patched.status === 'ok' ? patched.event.attendees : patched));
    await adapter().delete(ref, { sendUpdates: 'none' });
  });

  it('records what events.list returns on a freeBusyReader calendar', async () => {
    // Needs a calendar shared with the test account as "see only free/busy".
    const calendars = await adapter().listCalendars();
    const busyOnly = calendars.find((c) => c.accessRole === 'freeBusyReader');
    expect(busyOnly, 'a free/busy-only calendar').toBeDefined();
    const outcome = await adapter()
      .sync(busyOnly!, null)
      .then(
        (r) => r.upserts.slice(0, 3),
        (e: unknown) => (e instanceof ProviderError ? `${e.code} ${e.refusal?.reason}` : 'error'),
      );
    console.log(JSON.stringify(outcome));
  });

  it('records events.instances with originalStart for an all-day series', async () => {
    const primary = (await adapter().listCalendars()).find((c) => c.isPrimary)!;
    const date = new Date(start).toISOString().slice(0, 10);
    const next = new Date(start + 86_400_000).toISOString().slice(0, 10);
    const created = await adapter().insert(
      primary.providerId,
      {
        summary: 'All-day instances check',
        start: { date },
        end: { date: next },
        recurrence: { lines: ['RRULE:FREQ=DAILY;COUNT=3'], graph: null },
      },
      {
        clientId: `cev_${'1'.repeat(26)}`,
        providerEventId: `livecheckday${Date.now()}`,
        sendUpdates: 'none',
      },
    );
    const ref = { calendarProviderId: primary.providerId, providerId: created.event.providerId };
    const second = await adapter().resolveInstance(ref, { date: next });
    console.log(
      JSON.stringify(second && { id: second.providerId, originalStart: second.originalStart }),
    );
    await adapter().delete(ref, { sendUpdates: 'none' });
  });

  it('records which eventType patches Google refuses', async () => {
    // Needs a focusTime, an outOfOffice, a workingLocation, a birthday and a fromGmail event on
    // the test calendar (made in Google Calendar). Tries each field and prints the refusals.
    const calendars = await adapter().listCalendars();
    const primary = calendars.find((c) => c.isPrimary)!;
    const instances = await adapter().instancesInRange(
      primary,
      new Date(),
      new Date(start + 60 * 86_400_000),
    );
    const results: Record<string, Record<string, string>> = {};
    for (const event of instances.filter((e) => e.eventType !== 'default')) {
      const ref = { calendarProviderId: primary.providerId, providerId: event.providerId };
      const fields = {
        summary: { summary: event.summary },
        location: { location: event.location ?? '' },
        start: { start: event.start, end: event.end },
        reminders: { reminders: event.reminders },
        visibility: { visibility: event.visibility },
        transparency: { transparency: event.transparency },
      };
      results[event.eventType] = {};
      for (const [name, patch] of Object.entries(fields)) {
        const outcome = await adapter()
          .patch(ref, patch, { sendUpdates: 'none' })
          .then(
            (r) => r.status,
            (e: unknown) =>
              e instanceof ProviderError ? `${e.refusal?.status} ${e.refusal?.reason}` : 'error',
          );
        results[event.eventType]![name] = outcome;
      }
    }
    console.log(JSON.stringify(results, null, 2));
  });

  it('records whether events.import with an existing iCalUID updates or duplicates', async () => {
    const uid = `live-import-${Date.now()}@cophrase.test`;
    const ics = (sequence: number, summary: string) =>
      [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `SEQUENCE:${sequence}`,
        `SUMMARY:${summary}`,
        `DTSTART:${new Date(start)
          .toISOString()
          .replace(/[-:]/g, '')
          .replace(/\.\d{3}/, '')}`,
        `DTEND:${new Date(start + 3_600_000)
          .toISOString()
          .replace(/[-:]/g, '')
          .replace(/\.\d{3}/, '')}`,
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');
    const calendars = await adapter().listCalendars();
    const primary = calendars.find((c) => c.isPrimary)!;
    const first = await adapter().importIcs!(primary.providerId, ics(0, 'Import check'));
    // The adapter refuses an existing UID, so the second import goes to the API directly.
    const response = await fetch(
      `${DEFAULT_GOOGLE_CALENDAR_BASE_URL}calendars/${encodeURIComponent(primary.providerId)}/events/import`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(icsToGoogleEvent(ics(1, 'Import check (updated)'))),
      },
    );
    const second = (await response.json()) as { id: string };
    const secondId = second.id;
    console.log(secondId === first.providerId ? 'updates in place' : 'duplicates');
    await adapter().delete(
      { calendarProviderId: primary.providerId, providerId: first.providerId },
      { sendUpdates: 'none' },
    );
    if (secondId !== first.providerId) {
      await adapter().delete(
        { calendarProviderId: primary.providerId, providerId: secondId },
        { sendUpdates: 'none' },
      );
    }
  });
});
