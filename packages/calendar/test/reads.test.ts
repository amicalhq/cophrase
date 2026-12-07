// SPDX-License-Identifier: AGPL-3.0-only

// The reads other modules consume and the inspector: availability (calendars used for it, declined,
// transparent, cancelled and event types, working hours and zone from settings), the thread
// context (invite UID and participants), the event detail, and the feed snapshot readers.
import type {
  CalendarAvailability,
  CalendarContext,
  CalendarEventDetail,
  SnapshotResponse,
} from '@cophrase/contracts';
import { userSettings, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { upsertMessages } from '@cophrase/mail';
import { messages } from '@cophrase/mail/schema';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { calendarPreferences, calendars, events, invites } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar reads (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: MailboxFixture;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      h = await createHarness(handle);
      mailbox = await h.addMailbox('gmail');
    });
    afterEach(async () => {
      await h.close();
    });

    const own = (providerId: string) =>
      and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, providerId));

    const timed = (summary: string, startMs: number, extra: Record<string, unknown> = {}) => ({
      summary,
      start: { dateTime: iso(startMs), timeZone: 'UTC' },
      end: { dateTime: iso(startMs + HOUR), timeZone: 'UTC' },
      ...extra,
    });
    const self = (response: string) => ({
      email: h.google.address,
      self: true,
      responseStatus: response,
    });

    it('answers availability from calendars used for it, leaving out what is not busy', async () => {
      await handle.db.insert(userSettings).values({
        organizationId: mailbox.organizationId,
        userId: h.identity.userId,
        key: 'calendar',
        value: {
          timeZone: 'Europe/Berlin',
          workingHours: { mon: [{ start: '08:00', end: '16:00' }] },
        },
      });
      const me = h.google.address;
      const team = h.google.addCalendar({ name: 'Team', accessRole: 'writer' });
      const base = FIXED_NOW + DAY;
      h.google.addEvent(me, timed('Busy', base));
      h.google.addEvent(me, timed('Free', base + HOUR, { transparency: 'transparent' }));
      h.google.addEvent(me, timed('Declined', base + 2 * HOUR, { attendees: [self('declined')] }));
      h.google.addEvent(me, timed('Maybe', base + 3 * HOUR, { attendees: [self('tentative')] }));
      h.google.addEvent(me, timed('Away', base + 4 * HOUR, { eventType: 'outOfOffice' }));
      h.google.addEvent(me, {
        summary: 'Holiday',
        start: { date: '2026-11-07' },
        end: { date: '2026-11-08' },
      });
      h.google.addEvent(team, timed('Team only', base + 5 * HOUR));
      await h.syncUntilIdle(mailbox);

      const url = `/v1/calendar/availability?from=${iso(FIXED_NOW)}&to=${iso(FIXED_NOW + 7 * DAY)}`;
      const first = await h.get<CalendarAvailability>(url);
      expect(first.status).toBe(200);
      expect(first.body.timeZone).toBe('Europe/Berlin');
      expect(first.body.workingHours).toEqual({ mon: [{ start: '08:00', end: '16:00' }] });
      expect(first.body.partial).toBe(false);
      expect(first.body.busy.map((b) => [b.start, b.status])).toEqual([
        [iso(base), 'busy'],
        [iso(base + 3 * HOUR), 'tentative'],
        [iso(base + 4 * HOUR), 'oof'],
        // All-day: midnight to midnight in the calendar zone (CET, UTC+1).
        ['2026-11-06T23:00:00.000Z', 'busy'],
      ]);

      // The writer calendar is off by default; the preference turns it on.
      const [teamRow] = await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.providerCalendarId, team)));
      await handle.db.insert(calendarPreferences).values({
        userId: h.identity.userId,
        calendarId: teamRow!.id,
        organizationId: mailbox.organizationId,
        useForAvailability: true,
      });
      const second = await h.get<CalendarAvailability>(url);
      expect(second.body.busy.some((b) => b.start === iso(base + 5 * HOUR))).toBe(true);
    });

    it("finds a thread's events by its invitation and by its participants", async () => {
      const me = h.google.address;
      const meeting = h.google.addEvent(
        me,
        timed('Kickoff', FIXED_NOW + 2 * DAY, {
          attendees: [
            { email: 'alice@partner.test', responseStatus: 'accepted' },
            self('accepted'),
          ],
        }),
      );
      h.google.addEvent(me, timed('Unrelated', FIXED_NOW + DAY));
      const later = h.google.addEvent(me, timed('Invited', FIXED_NOW + 60 * DAY));
      await h.syncUntilIdle(mailbox);
      await handle.db.transaction((tx) =>
        upsertMessages(tx, mailbox, [
          {
            providerMessageId: 'm-ctx',
            providerThreadId: 't-ctx',
            rfcMessageId: '<m-ctx@partner.test>',
            inReplyTo: null,
            references: [],
            from: { name: 'Alice', email: 'alice@partner.test' },
            to: [{ email: me }],
            cc: [],
            bcc: [],
            replyTo: [],
            subject: 'Next steps',
            snippet: '',
            internalDate: new Date(FIXED_NOW),
            unread: false,
            starred: false,
            draft: false,
            attachments: [],
            sizeEstimate: 100,
            providerVersion: null,
            placements: [{ folderProviderId: 'INBOX' }],
          },
        ]),
      );
      const [message] = await handle.db
        .select()
        .from(messages)
        .where(and(eq(messages.mailboxId, mailbox.id), eq(messages.providerMessageId, 'm-ctx')));
      const [invited] = await handle.db.select().from(events).where(own(later));
      await handle.db.insert(invites).values({
        id: newId('civ'),
        organizationId: mailbox.organizationId,
        mailboxId: mailbox.id,
        messageId: message!.id,
        state: 'parsed',
        method: 'REQUEST',
        uid: invited!.icalUid,
      });
      const context = await h.get<CalendarContext>(
        `/v1/calendar/context?threadId=${message!.threadId}`,
      );
      expect(context.status).toBe(200);
      expect(context.body.items.map((item) => [item.match, item.instance.summary])).toEqual([
        ['invite', 'Invited'],
        ['participants', 'Kickoff'],
      ]);
      expect(meeting).toBeTruthy();
      const missing = await h.get(`/v1/calendar/context?threadId=${newId('thr')}`);
      expect(missing.status).toBe(404);
    });

    it('serves the event detail with text from an HTML description, and the feed snapshots', async () => {
      const id = h.google.addEvent(
        h.google.address,
        timed('Review', FIXED_NOW + DAY, { description: '<p>Agenda &amp; <b>notes</b></p>' }),
      );
      await h.syncUntilIdle(mailbox);
      const [row] = await handle.db.select().from(events).where(own(id));
      const detail = await h.get<CalendarEventDetail>(`/v1/calendar/events/${row!.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body.event.summary).toBe('Review');
      expect(detail.body.descriptionText).toBe('Agenda & notes');
      expect(detail.body.descriptionHtml).toBeNull();
      expect((await h.get(`/v1/calendar/events/${newId('cev')}`)).status).toBe(404);

      const snapshot = await h.get<SnapshotResponse>(
        `/v1/snapshot?entity=calendar_event&scopeType=mailbox&scopeId=${mailbox.id}`,
      );
      expect(snapshot.status).toBe(200);
      expect(snapshot.body.rows.map((r) => (r.data as { summary: string }).summary)).toContain(
        'Review',
      );
      const cals = await h.get<SnapshotResponse>(
        `/v1/snapshot?entity=calendar&scopeType=mailbox&scopeId=${mailbox.id}`,
      );
      expect(cals.body.rows).toHaveLength(1);
      // Calendar off: the snapshots answer nothing for the mailbox.
      await h.setServices(mailbox, ['mail']);
      const after = await h.get<SnapshotResponse>(
        `/v1/snapshot?entity=calendar&scopeType=mailbox&scopeId=${mailbox.id}`,
      );
      expect(after.body.rows).toEqual([]);
    });

    it('reads one instance by (eventId, instanceKey) for other modules', async () => {
      const me = h.google.address;
      const ctx = { organizationId: mailbox.organizationId, userId: h.identity.userId };
      const reader = h.calendar.reader;
      const attendees = [
        { email: 'alice@partner.test', responseStatus: 'accepted' },
        self('accepted'),
      ];
      const master = h.google.addEvent(me, {
        summary: 'Standup',
        description: 'Daily notes',
        start: { dateTime: '2026-10-05T09:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-10-05T09:30:00Z', timeZone: 'UTC' },
        recurrence: ['RRULE:FREQ=WEEKLY'],
        attendees,
      });
      h.google.editOccurrence(me, master, Date.parse('2026-11-02T09:00:00Z'), {
        summary: 'Standup (moved)',
        start: { dateTime: '2026-11-02T11:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-11-02T11:30:00Z', timeZone: 'UTC' },
      });
      h.google.cancelOccurrence(me, master, Date.parse('2026-11-09T09:00:00Z'));
      const single = h.google.addEvent(me, timed('Kickoff', FIXED_NOW + DAY, { attendees }));
      await h.syncUntilIdle(mailbox);
      const [masterRow] = await handle.db.select().from(events).where(own(master));
      const [singleRow] = await handle.db.select().from(events).where(own(single));
      const [exceptionRow] = await handle.db
        .select()
        .from(events)
        .where(and(eq(events.recurringEventId, masterRow!.id), eq(events.kind, 'exception')));
      const key = (original: string) => `${masterRow!.id}:${original}`;

      // An expanded occurrence: the master's detail with the instance's own times.
      const occurrence = await reader.event(ctx, masterRow!.id, key('2026-11-16T09:00:00.000Z'));
      expect(occurrence?.event).toMatchObject({
        id: masterRow!.id,
        summary: 'Standup',
        status: 'confirmed',
        start: { instant: '2026-11-16T09:00:00.000Z' },
        end: { instant: '2026-11-16T09:30:00.000Z' },
        originalStart: { instant: '2026-11-16T09:00:00.000Z' },
      });
      expect(occurrence?.event.attendees.map((a) => a.email)).toContain('alice@partner.test');
      expect(occurrence?.descriptionText).toBe('Daily notes');
      expect(occurrence?.series?.id).toBe(masterRow!.id);
      // The instance list and the instance read agree on the key.
      const listed = await reader.instances(ctx, {
        from: new Date('2026-11-16T00:00:00Z'),
        to: new Date('2026-11-17T00:00:00Z'),
      });
      expect(listed.map((i) => [i.eventId, i.instanceKey])).toContainEqual([
        masterRow!.id,
        key('2026-11-16T09:00:00.000Z'),
      ]);

      // A moved occurrence is its exception row, by the master's key or its own id.
      for (const eventId of [masterRow!.id, exceptionRow!.id]) {
        const moved = await reader.event(ctx, eventId, key('2026-11-02T09:00:00.000Z'));
        expect(moved?.event).toMatchObject({
          id: exceptionRow!.id,
          summary: 'Standup (moved)',
          start: { instant: '2026-11-02T11:00:00.000Z' },
        });
        // Both shapes carry the series.
        expect(moved?.series?.id).toBe(masterRow!.id);
      }
      // The exception row under a key naming another original start reads as null.
      expect(await reader.event(ctx, exceptionRow!.id, key('2026-11-16T09:00:00.000Z'))).toBeNull();
      expect(await reader.event(ctx, exceptionRow!.id, key('2026-11-02'))).toBeNull();
      // A cancelled occurrence reads as cancelled; a time that is no occurrence reads as null.
      expect(
        (await reader.event(ctx, masterRow!.id, key('2026-11-09T09:00:00.000Z')))?.event.status,
      ).toBe('cancelled');
      expect(await reader.event(ctx, masterRow!.id, key('2026-11-17T09:00:00.000Z'))).toBeNull();
      expect(await reader.event(ctx, masterRow!.id, 'garbage:not-a-time')).toBeNull();

      // A single event is its own instance; keys of other events and unknown ids read as null.
      const kickoff = await reader.event(ctx, singleRow!.id, singleRow!.id);
      expect(kickoff?.event).toMatchObject({ id: singleRow!.id, summary: 'Kickoff' });
      expect(await reader.event(ctx, singleRow!.id, masterRow!.id)).toBeNull();
      expect(await reader.event(ctx, masterRow!.id, singleRow!.id)).toBeNull();
      expect(await reader.event(ctx, newId('cev'), newId('cev'))).toBeNull();
      // Another organization never reads it.
      expect(
        await reader.event({ ...ctx, organizationId: newId('org') }, singleRow!.id, singleRow!.id),
      ).toBeNull();
    });
  });
}
