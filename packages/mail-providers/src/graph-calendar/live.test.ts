// SPDX-License-Identifier: AGPL-3.0-only

// Live checks against a real Outlook calendar (Microsoft Graph v1.0). Skipped: they write to a
// real calendar and may send real meeting email, so they run only on the user's approved test
// accounts, on explicit request. To run one, replace `describe.skip` with `describe` locally and
// set:
//   GRAPH_CALENDAR_LIVE_TOKEN    an access token with `Calendars.ReadWrite` (test account)
//   GRAPH_CALENDAR_LIVE_GUEST    a second approved test address (receives invitations)
// When an answer differs from what the fake does, update the fake to match.
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../adapter.ts';
import type { ProviderCalendar, ProviderEventInput } from '../calendar/adapter.ts';
import { createGraphCalendarAdapter, graphSyncWindow } from './adapter.ts';
import { DEFAULT_GRAPH_CALENDAR_BASE_URL } from './http.ts';

const token = process.env.GRAPH_CALENDAR_LIVE_TOKEN ?? '';
const guest = process.env.GRAPH_CALENDAR_LIVE_GUEST ?? '';
const DAY = 86_400_000;
const start = Date.now() + 7 * DAY;
const auth = { kind: 'oauth' as const, getAccessToken: () => Promise.resolve(token) };

function adapter(options: Parameters<typeof createGraphCalendarAdapter>[1] = {}) {
  return createGraphCalendarAdapter({ credentials: auth }, options);
}

/** A raw Graph call with the adapter's preferences, for answers the adapter does not expose. */
async function raw(path: string, init: RequestInit = {}, prefer = 'outlook.timezone="UTC"') {
  return fetch(`${DEFAULT_GRAPH_CALENDAR_BASE_URL}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      prefer: `IdType="ImmutableId", ${prefer}`,
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

async function errorOf(response: Response): Promise<unknown> {
  const body = (await response.json()) as { error?: unknown };
  return body.error ?? null;
}

async function calendars(): Promise<{ primary: ProviderCalendar; secondary?: ProviderCalendar }> {
  const list = await adapter().listCalendars();
  const primary = list.find((c) => c.isPrimary)!;
  const secondary = list.find((c) => !c.isPrimary && c.accessRole === 'owner');
  return secondary ? { primary, secondary } : { primary };
}

const event = (summary: string, offsetDays = 0): ProviderEventInput => ({
  summary,
  start: { instant: new Date(start + offsetDays * DAY).toISOString(), zone: 'Europe/Berlin' },
  end: {
    instant: new Date(start + offsetDays * DAY + 3_600_000).toISOString(),
    zone: 'Europe/Berlin',
  },
});

const cev = (n: number) => `cev_01jc8x9w4qf3t7r2m5k6n8p${String(n).padStart(3, '0')}`.slice(0, 30);

describe.skip('Graph calendar live checks', () => {
  it('records whether per-calendar calendarView delta works on v1.0', async () => {
    // Needs a secondary calendar the account owns. Without `perCalendarDelta: false` the adapter
    // tries `/me/calendars/{id}/calendarView/delta` first: a `poll:`/`pollnext:` cursor means it
    // was refused and the status/code below say how.
    const { secondary } = await calendars();
    expect(secondary, 'a secondary calendar').toBeDefined();
    const window = graphSyncWindow(new Date());
    const response = await raw(
      `/me/calendars/${encodeURIComponent(secondary!.providerId)}/calendarView/delta?startDateTime=${window.start.toISOString()}&endDateTime=${window.end.toISOString()}`,
    );
    console.log(
      'per-calendar delta',
      response.status,
      JSON.stringify((await errorOf(response)) ?? 'ok'),
    );
    const result = await adapter().sync(secondary!, null, window);
    console.log('cursor kind', result.cursor.split(':')[0]);
  });

  it('records whether Outlook honours If-Match on event PATCH', async () => {
    const { primary } = await calendars();
    const created = await adapter().insert(primary.providerId, event('If-Match check'), {
      clientId: cev(1),
      sendUpdates: 'none',
    });
    const ref = { calendarProviderId: primary.providerId, providerId: created.event.providerId };
    const stale = created.event.etag!;
    await adapter().patch(ref, { location: 'Room 1' }, { sendUpdates: 'none' });
    // With `ifMatch: true` no changeKey read precedes the PATCH: 412 (or 409) means honoured.
    const result = await adapter({ ifMatch: true }).patch(
      ref,
      { summary: 'If-Match check (stale)' },
      { ifMatch: stale, sendUpdates: 'none' },
    );
    console.log('stale If-Match →', result.status);
    await adapter().delete(ref, { sendUpdates: 'none' });
  });

  it('records the status and code of an expired or invalid delta link', async () => {
    const { primary } = await calendars();
    const full = await adapter().sync(primary, null, graphSyncWindow(new Date()));
    const link = full.cursor.replace(/^delta:/, '');
    const broken = link.replace(/(\$deltatoken=)[^&]+/, '$1AAAAinvalid');
    const response = await raw(broken.replace(DEFAULT_GRAPH_CALENDAR_BASE_URL, ''));
    console.log('invalid delta token', response.status, JSON.stringify(await errorOf(response)));
    // A real expiry needs an old link (days); keep one from an earlier run in the env to test it.
  });

  it('records whether all-day events shift under the UTC preference', async () => {
    const { primary } = await calendars();
    const created = await adapter().insert(
      primary.providerId,
      { summary: 'All-day check', start: { date: '2027-01-12' }, end: { date: '2027-01-13' } },
      { clientId: cev(2), sendUpdates: 'none' },
    );
    const response = await raw(
      `/me/events/${encodeURIComponent(created.event.providerId)}?$select=start,end,isAllDay,originalStartTimeZone`,
    );
    console.log('all-day under UTC', JSON.stringify(await response.json()));
    // Also create one in Outlook on the web with a non-UTC mailbox zone and read it the same way.
    expect(created.event.start).toEqual({ date: '2027-01-12' });
    await adapter().delete(
      { calendarProviderId: primary.providerId, providerId: created.event.providerId },
      { sendUpdates: 'none' },
    );
  });

  it('records whether occurrence ids stay the same across delta rounds', async () => {
    const { primary } = await calendars();
    const created = await adapter().insert(
      primary.providerId,
      {
        ...event('Occurrence id check'),
        recurrence: {
          lines: [],
          graph: {
            pattern: { type: 'daily', interval: 1 },
            range: {
              type: 'numbered',
              startDate: new Date(start).toISOString().slice(0, 10),
              numberOfOccurrences: 3,
            },
          },
        },
      },
      { clientId: cev(3), sendUpdates: 'none' },
    );
    const window = graphSyncWindow(new Date());
    const ids = async () => {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 50; page += 1) {
        const result = await adapter().sync(primary, cursor, window);
        ids.push(
          ...result.upserts
            .filter((e) => e.seriesProviderId === created.event.providerId)
            .map((e) => e.providerId),
        );
        if (!result.more) break;
        cursor = result.cursor;
      }
      return ids.sort();
    };
    const first = await ids();
    const second = await ids();
    console.log('occurrence ids stable', JSON.stringify(first) === JSON.stringify(second));
    await adapter().delete(
      { calendarProviderId: primary.providerId, providerId: created.event.providerId },
      { sendUpdates: 'none' },
    );
  });

  it('records what absoluteMonthly on day 31 does in shorter months (clamp or skip)', async () => {
    const { primary } = await calendars();
    const created = await adapter().insert(
      primary.providerId,
      {
        summary: 'Month-end check',
        start: { instant: '2027-01-31T09:00:00.000Z', zone: 'UTC' },
        end: { instant: '2027-01-31T10:00:00.000Z', zone: 'UTC' },
        recurrence: {
          lines: [],
          graph: {
            pattern: { type: 'absoluteMonthly', interval: 1, dayOfMonth: 31 },
            range: { type: 'numbered', startDate: '2027-01-31', numberOfOccurrences: 4 },
          },
        },
      },
      { clientId: cev(4), sendUpdates: 'none' },
    );
    const ref = { calendarProviderId: primary.providerId, providerId: created.event.providerId };
    const instances = await adapter().seriesInstances(
      ref,
      new Date('2027-01-01T00:00:00Z'),
      new Date('2027-08-01T00:00:00Z'),
    );
    console.log('day-31 instances', JSON.stringify(instances.map((e) => e.start)));
    await adapter().delete(ref, { sendUpdates: 'none' });
  });

  it('records how range.recurrenceTimeZone comes back for IANA and Windows names', async () => {
    const { primary } = await calendars();
    for (const [n, zone] of [
      [5, 'America/New_York'],
      [6, 'Eastern Standard Time'],
    ] as const) {
      const response = await raw(`/me/calendars/${encodeURIComponent(primary.providerId)}/events`, {
        method: 'POST',
        body: JSON.stringify({
          subject: `recurrenceTimeZone ${zone}`,
          start: { dateTime: '2027-03-08T10:00:00', timeZone: zone },
          end: { dateTime: '2027-03-08T11:00:00', timeZone: zone },
          transactionId: cev(n),
          recurrence: {
            pattern: {
              type: 'weekly',
              interval: 1,
              daysOfWeek: ['monday'],
              firstDayOfWeek: 'sunday',
            },
            range: {
              type: 'numbered',
              startDate: '2027-03-08',
              numberOfOccurrences: 2,
              recurrenceTimeZone: zone,
            },
          },
        }),
      });
      const body = (await response.json()) as {
        id: string;
        recurrence?: unknown;
        originalStartTimeZone?: string;
      };
      console.log(zone, JSON.stringify(body.recurrence), body.originalStartTimeZone);
      await adapter().delete(
        { calendarProviderId: primary.providerId, providerId: body.id },
        { sendUpdates: 'none' },
      );
    }
  });

  it('records what a repeated transactionId returns, and the cancelledOccurrences format', async () => {
    const { primary } = await calendars();
    const body = JSON.stringify({
      subject: 'transactionId check',
      transactionId: cev(7),
      start: { dateTime: '2027-02-01T09:00:00', timeZone: 'UTC' },
      end: { dateTime: '2027-02-01T10:00:00', timeZone: 'UTC' },
    });
    const path = `/me/calendars/${encodeURIComponent(primary.providerId)}/events`;
    const first = await raw(path, { method: 'POST', body });
    const second = await raw(path, { method: 'POST', body });
    const a = (await first.json()) as { id?: string };
    const b = (await second.json()) as { id?: string; error?: unknown };
    console.log(
      'repeat transactionId',
      first.status,
      second.status,
      a.id === b.id,
      JSON.stringify(b.error ?? null),
    );
    for (const id of new Set([a.id, b.id].filter(Boolean) as string[])) {
      await adapter().delete(
        { calendarProviderId: primary.providerId, providerId: id },
        { sendUpdates: 'none' },
      );
    }
  });

  it('records the eventMessage expand and the event calendar read (needs an invite from the guest)', async () => {
    expect(guest, 'GRAPH_CALENDAR_LIVE_GUEST').not.toBe('');
    const response = await raw(
      `/me/messages?$filter=from/emailAddress/address eq '${guest}'&$top=5&$select=id,meetingMessageType`,
    );
    const messages = (await response.json()) as {
      value?: Array<{ id: string; meetingMessageType?: string }>;
    };
    const invite = messages.value?.find((m) => m.meetingMessageType === 'meetingRequest');
    expect(invite, 'a meeting request from the guest').toBeDefined();
    console.log('eventForMessage', JSON.stringify(await adapter().eventForMessage(invite!.id)));
  });

  it('records that per-calendar calendarView delta returns that calendar’s events, not the default’s', async () => {
    const { primary, secondary } = await calendars();
    expect(secondary, 'a secondary calendar').toBeDefined();
    const mine = await adapter().insert(secondary!.providerId, event('Secondary only'), {
      clientId: cev(8),
      sendUpdates: 'none',
    });
    const other = await adapter().insert(primary.providerId, event('Primary only'), {
      clientId: cev(9),
      sendUpdates: 'none',
    });
    const window = graphSyncWindow(new Date());
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const result = await adapter().sync(secondary!, cursor, window);
      ids.push(...result.upserts.map((e) => e.providerId));
      if (!result.more) break;
      cursor = result.cursor;
    }
    console.log('secondary listing has its event', ids.includes(mine.event.providerId));
    console.log('secondary listing has the primary event', ids.includes(other.event.providerId));
    await adapter().delete(
      { calendarProviderId: secondary!.providerId, providerId: mine.event.providerId },
      { sendUpdates: 'none' },
    );
    await adapter().delete(
      { calendarProviderId: primary.providerId, providerId: other.event.providerId },
      { sendUpdates: 'none' },
    );
  });

  it('records whether delta rows carry transactionId (the echo key on delta)', async () => {
    const { primary } = await calendars();
    const window = graphSyncWindow(new Date());
    let cursor = (await adapter().sync(primary, null, window)).cursor;
    while (!cursor.startsWith('delta:'))
      cursor = (await adapter().sync(primary, cursor, window)).cursor;
    const created = await adapter().insert(primary.providerId, event('transactionId on delta'), {
      clientId: cev(10),
      sendUpdates: 'none',
    });
    const delta = await adapter().sync(primary, cursor, window);
    const row = delta.upserts.find((e) => e.providerId === created.event.providerId);
    console.log(
      'delta row transactionId',
      row?.transactionId ?? null,
      'clientId',
      row?.clientId ?? null,
    );
    await adapter().delete(
      { calendarProviderId: primary.providerId, providerId: created.event.providerId },
      { sendUpdates: 'none' },
    );
  });

  it('records whether a declined meeting leaves the calendar (needs an invite from the guest)', async () => {
    // Needs a fresh invitation from GRAPH_CALENDAR_LIVE_GUEST on the primary calendar. Declines it
    // without telling the organizer, then reads it back: 404 means Outlook removed it (the
    // adapter answers success, `wasRemovedOnDecline`).
    expect(guest, 'GRAPH_CALENDAR_LIVE_GUEST').not.toBe('');
    const { primary } = await calendars();
    const instances = await adapter().instancesInRange(
      primary,
      new Date(),
      new Date(start + 60 * DAY),
    );
    const invite = instances.find((e) => e.organizer?.email.toLowerCase() === guest.toLowerCase());
    expect(invite, 'an invitation from the guest').toBeDefined();
    const ref = { calendarProviderId: primary.providerId, providerId: invite!.providerId };
    const answered = await adapter().respond(ref, 'declined', { sendResponse: false });
    console.log(
      'declined; still there',
      (await adapter().getEvent(ref)) !== null,
      answered.selfResponse,
    );
  });

  it('records whether PATCHing a master’s start/end drops its exceptions', async () => {
    const { primary } = await calendars();
    const created = await adapter().insert(
      primary.providerId,
      {
        ...event('Exceptions check'),
        recurrence: {
          lines: [],
          graph: {
            pattern: { type: 'daily', interval: 1 },
            range: {
              type: 'numbered',
              startDate: new Date(start).toISOString().slice(0, 10),
              numberOfOccurrences: 4,
            },
          },
        },
      },
      { clientId: cev(11), sendUpdates: 'none' },
    );
    const ref = { calendarProviderId: primary.providerId, providerId: created.event.providerId };
    const second = await adapter().resolveInstance(ref, {
      instant: new Date(start + DAY).toISOString(),
      zone: 'Europe/Berlin',
    });
    await adapter().patch(
      { ...ref, providerId: second!.providerId },
      { summary: 'Exception' },
      { sendUpdates: 'none' },
    );
    await adapter().patch(
      ref,
      {
        start: { instant: new Date(start + 3_600_000).toISOString(), zone: 'Europe/Berlin' },
        end: { instant: new Date(start + 7_200_000).toISOString(), zone: 'Europe/Berlin' },
      },
      { sendUpdates: 'none' },
    );
    const series = await adapter().getSeries(ref);
    console.log('exceptions after a start/end patch', series?.exceptions.length);
    await adapter().delete(ref, { sendUpdates: 'none' });
  });

  it('records how UTC- and zone-written all-day events show in Outlook desktop and web', async () => {
    // Creates one all-day event written in UTC and one in the mailbox's own zone (set
    // GRAPH_CALENDAR_LIVE_ZONE, IANA); check by eye in Outlook desktop and on the web which one
    // shows on its date (and not spanning two days), then delete both.
    const zone = process.env.GRAPH_CALENDAR_LIVE_ZONE ?? 'Europe/Berlin';
    const { primary } = await calendars();
    const day = { start: { date: '2027-01-20' }, end: { date: '2027-01-21' } } as const;
    const utc = await adapter().insert(
      primary.providerId,
      { summary: 'All-day written in UTC', ...day },
      { clientId: cev(12), sendUpdates: 'none' },
    );
    const local = await adapter({ allDayTimeZone: zone }).insert(
      primary.providerId,
      { summary: `All-day written in ${zone}`, ...day },
      { clientId: cev(13), sendUpdates: 'none' },
    );
    console.log('created', utc.event.providerId, local.event.providerId);
  });

  it('records calendar ownership on a personal account (canShare, isRemovable, owner)', async () => {
    const response = await raw(
      '/me/calendars?$select=name,isDefaultCalendar,canEdit,canShare,isRemovable,owner',
    );
    const me = await raw('/me?$select=mail,userPrincipalName');
    console.log(JSON.stringify(await me.json()), JSON.stringify(await response.json()));
    console.log(
      JSON.stringify(
        (await adapter().listCalendars()).map((c) => [
          c.name,
          c.accessRole,
          c.unavailable ?? false,
        ]),
      ),
    );
  });

  it('records what throttling looks like (429 body and Retry-After) without forcing it', async () => {
    // Not forced (it would hammer the test mailbox): when a run hits 429 or 503, the adapter's
    // refusal carries the status, code, Retry-After and whether the message named MailboxConcurrency.
    const result = await adapter()
      .listCalendars()
      .catch((error: unknown) => error);
    if (result instanceof ProviderError) console.log(JSON.stringify(result.refusal));
  });
});
