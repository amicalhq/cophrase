// SPDX-License-Identifier: AGPL-3.0-only

import {
  CALENDAR_COMMANDS,
  CALENDAR_ENTITIES,
  Calendar,
  CalendarEvent,
  CalendarEventDetail,
  CalendarInstancesResponse,
  MAIL_COMMANDS,
  type CalendarContext,
  type CalendarInviteDetail,
  type ChangesResponse,
  type CommandResponse,
  type SnapshotResponse,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import { FakeServer } from './fake-server.ts';

const NOW = Date.parse('2026-11-04T08:00:00Z');
const DAY = 86_400_000;

function setup(options: { seedEvents?: boolean } = {}) {
  const server = new FakeServer({ mail: { threads: 4, fixtures: false }, calendar: options });
  server.clock = () => NOW;
  const transport = server.transport();
  const get = async <T>(path: string) => {
    const response = await transport.request({ method: 'GET', path });
    return { status: response.status, body: response.body as T };
  };
  const command = async (type: string, payload: unknown, id: Id<'cmd'> = newId('cmd')) => {
    const response = await transport.request({
      method: 'POST',
      path: '/v1/commands',
      body: { id, type, payload },
    });
    return response.body as CommandResponse;
  };
  const gmail = server.mail!.mailboxes.find((box) => box.provider === 'gmail')!;
  const snapshot = async <T>(entity: string, scopeType: string, scopeId: string) =>
    (
      await get<SnapshotResponse>(
        `/v1/snapshot?entity=${entity}&scopeType=${scopeType}&scopeId=${scopeId}`,
      )
    ).body.rows.map((row) => row.data as T);
  const instances = async (from: number, to: number) =>
    CalendarInstancesResponse.parse(
      (
        await get(
          `/v1/calendar/instances?from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}`,
        )
      ).body,
    ).instances;
  return { server, transport, get, command, gmail, snapshot, instances };
}

describe('fake calendar', () => {
  it('reports the capability and serves calendars per Google and Outlook mailbox', async () => {
    const { server, get, gmail, snapshot } = setup();
    const caps = await get<{ capabilities: Record<string, unknown> }>('/v1/capabilities');
    expect(caps.body.capabilities.calendar).toEqual({ version: 1 });
    const calendars = await snapshot<Calendar>(CALENDAR_ENTITIES.calendar, 'mailbox', gmail.id);
    expect(calendars).toHaveLength(1);
    expect(Calendar.parse(calendars[0])).toMatchObject({ isPrimary: true, accessRole: 'owner' });
    const providers = new Set(
      server.calendar!.calendars.map(
        (c) => server.mail!.mailboxes.find((box) => box.id === c.mailboxId)!.provider,
      ),
    );
    expect(providers).toEqual(new Set(['gmail', 'microsoft']));
    const events = await snapshot<CalendarEvent>(
      CALENDAR_ENTITIES.calendarEvent,
      'mailbox',
      gmail.id,
    );
    expect(events.map((e) => CalendarEvent.parse(e).summary).sort()).toEqual([
      'Design review',
      'Offsite',
      'Standup',
    ]);
  });

  it('expands daily and weekly series into instances, with exceptions and cancellations', async () => {
    const { server, instances } = setup();
    const week = await instances(NOW - DAY, NOW + 6 * DAY);
    const standups = week.filter(
      (i) => i.summary === 'Standup' && i.mailboxId === server.calendar!.calendars[0]!.mailboxId,
    );
    expect(standups.length).toBe(6);
    expect(standups.every((i) => i.recurring && i.seriesEditable)).toBe(true);
    expect(standups[0]!.instanceKey).toMatch(/^cev_[0-9a-z]{26}:2026-11-04T09:00:00\.000Z$/);
    expect(week.some((i) => i.summary === 'Offsite' && 'date' in i.start)).toBe(true);

    // An unsupported rule shows its first instance only.
    const calendar = server.calendar!.calendars[0]!;
    server.calendar!.seedEvent(calendar.id, {
      summary: 'Monthly',
      start: { instant: '2026-11-05T12:00:00.000Z', timeZone: 'UTC' },
      end: { instant: '2026-11-05T13:00:00.000Z', timeZone: 'UTC' },
      recurrence: ['RRULE:FREQ=MONTHLY;BYDAY=1TH'],
    });
    const monthly = (await instances(NOW, NOW + 60 * DAY)).filter((i) => i.summary === 'Monthly');
    expect(monthly).toHaveLength(1);
    expect(monthly[0]!.seriesEditable).toBe(false);
  });

  it('accepts commands, echoes them on the feed with pending fields, and settles', async () => {
    const { server, command, get, gmail, instances } = setup({ seedEvents: false });
    const calendar = server.calendar!.calendars.find((c) => c.mailboxId === gmail.id)!;
    const id = newId('cev');
    const created = await command(CALENDAR_COMMANDS.createEvent, {
      id,
      calendarId: calendar.id,
      fields: {
        summary: 'Lunch',
        description: 'Bring <notes>',
        start: { instant: '2026-11-04T12:00:00Z', timeZone: 'UTC' },
        end: { instant: '2026-11-04T13:00:00Z', timeZone: 'UTC' },
        attendees: [{ email: 'bo@example.test' }],
      },
      sendUpdates: 'all',
    });
    expect(created).toMatchObject({
      status: 'applied',
      result: { eventId: id, instanceKey: null, dueInSeconds: 10, undoable: true },
    });
    const changes = await get<ChangesResponse>('/v1/changes?cursor=0');
    expect(
      changes.body.changes.some(
        (c) => c.entity === CALENDAR_ENTITIES.calendarEvent && c.entityId === id && c.commandId,
      ),
    ).toBe(true);
    const event = server.calendar!.event(id)!;
    expect(event.providerEventId).toBeNull();
    expect(event.pendingFields).toEqual(
      expect.arrayContaining(['summary', 'description', 'start', 'end', 'attendees']),
    );
    const detail = CalendarEventDetail.parse((await get(`/v1/calendar/events/${id}`)).body);
    expect(detail.descriptionText).toBe('Bring <notes>');
    expect(detail.descriptionHtml).not.toContain('<notes>');

    expect(
      await command(CALENDAR_COMMANDS.updateEvent, {
        eventId: id,
        scope: 'all',
        patch: { summary: 'Group lunch' },
        sendUpdates: 'none',
      }),
    ).toMatchObject({ status: 'applied', result: { dueInSeconds: 2 } });
    expect((await instances(NOW, NOW + DAY)).map((i) => i.summary)).toEqual(['Group lunch']);

    server.calendar!.settle(id);
    expect(server.calendar!.event(id)).toMatchObject({ pendingFields: [], summary: 'Group lunch' });
    expect(server.calendar!.event(id)!.providerEventId).not.toBeNull();
  });

  it('edits and deletes one occurrence, responds, undoes and sets preferences', async () => {
    const { server, command, gmail, instances, snapshot } = setup();
    const standup = server.calendar!.events.find(
      (e) => e.summary === 'Standup' && e.mailboxId === gmail.id,
    )!;
    const day2 = `${standup.id}:2026-11-05T09:00:00.000Z`;
    const moved = await command(CALENDAR_COMMANDS.updateEvent, {
      eventId: standup.id,
      instanceKey: day2,
      scope: 'this',
      patch: {
        start: { instant: '2026-11-05T10:00:00Z', timeZone: 'UTC' },
        end: { instant: '2026-11-05T10:15:00Z', timeZone: 'UTC' },
      },
    });
    expect(moved.status).toBe('applied');
    const day3 = `${standup.id}:2026-11-06T09:00:00.000Z`;
    const deleteId = newId('cmd');
    expect(
      (
        await command(
          CALENDAR_COMMANDS.deleteEvent,
          { eventId: standup.id, instanceKey: day3, scope: 'this' },
          deleteId,
        )
      ).status,
    ).toBe('applied');
    let shown = (await instances(NOW, NOW + 3 * DAY)).filter(
      (i) => i.summary === 'Standup' && i.mailboxId === gmail.id,
    );
    expect(shown.map((i) => i.instanceKey)).toEqual([
      `${standup.id}:2026-11-04T09:00:00.000Z`,
      day2,
    ]);
    expect(shown[1]!.start).toEqual({ instant: '2026-11-05T10:00:00Z', timeZone: 'UTC' });

    // Undo brings the occurrence back.
    expect(
      await command(CALENDAR_COMMANDS.undo, { commandIds: [deleteId, newId('cmd')] }),
    ).toMatchObject({
      status: 'applied',
      result: { undone: 1, skipped: [{ reason: 'not_found' }] },
    });
    shown = (await instances(NOW, NOW + 3 * DAY)).filter(
      (i) => i.summary === 'Standup' && i.mailboxId === gmail.id,
    );
    expect(shown.map((i) => i.instanceKey)).toContain(day3);

    // RSVP on an invitation; refusals for events the user cannot change.
    const review = server.calendar!.events.find(
      (e) => e.summary === 'Design review' && e.mailboxId === gmail.id,
    )!;
    expect(
      await command(CALENDAR_COMMANDS.respond, {
        eventId: review.id,
        scope: 'all',
        response: 'accepted',
        sendResponse: true,
      }),
    ).toMatchObject({ status: 'applied', result: { dueInSeconds: 10 } });
    expect(server.calendar!.event(review.id)).toMatchObject({
      selfResponse: 'accepted',
      pendingFields: ['response'],
    });
    expect(
      await command(CALENDAR_COMMANDS.updateEvent, {
        eventId: review.id,
        scope: 'all',
        patch: { summary: 'Mine now' },
      }),
    ).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
    expect(
      await command(CALENDAR_COMMANDS.deleteEvent, { eventId: newId('cev'), scope: 'all' }),
    ).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });

    const calendar = server.calendar!.calendars.find((c) => c.mailboxId === gmail.id)!;
    expect(
      await command(CALENDAR_COMMANDS.setPreference, { calendarId: calendar.id, visible: false }),
    ).toMatchObject({ status: 'applied', result: { visible: false, revision: 1 } });
    const preferences = await snapshot<{ calendarId: string; visible: boolean }>(
      CALENDAR_ENTITIES.calendarPreference,
      'user',
      server.userId,
    );
    expect(preferences).toEqual([
      expect.objectContaining({ calendarId: calendar.id, visible: false }),
    ]);
  });

  it('numbers an undone delete past its tombstone on the feed', async () => {
    const { server, command, get, gmail } = setup();
    const offsite = server.calendar!.events.find(
      (e) => e.summary === 'Offsite' && e.mailboxId === gmail.id,
    )!;
    const deleteId = newId('cmd');
    expect(
      (
        await command(
          CALENDAR_COMMANDS.deleteEvent,
          { eventId: offsite.id, scope: 'all' },
          deleteId,
        )
      ).status,
    ).toBe('applied');
    expect((await command(CALENDAR_COMMANDS.undo, { commandIds: [deleteId] })).status).toBe(
      'applied',
    );
    const feed = (await get<ChangesResponse>('/v1/changes?cursor=0')).body.changes.filter(
      (c) => c.entityId === offsite.id,
    );
    expect(feed.map((c) => c.op)).toEqual(['delete', 'upsert']);
    expect(feed[1]!.revision).toBeGreaterThan(feed[0]!.revision);
    expect(server.calendar!.event(offsite.id)!.revision).toBe(feed[1]!.revision);
  });

  it('splits a series for "this and following" and refuses what the server refuses', async () => {
    const { server, command, gmail, instances } = setup();
    const standup = server.calendar!.events.find(
      (e) => e.summary === 'Standup' && e.mailboxId === gmail.id,
    )!;
    const day3 = `${standup.id}:2026-11-06T09:00:00.000Z`;
    const refusedDelete = await command(CALENDAR_COMMANDS.deleteEvent, {
      eventId: standup.id,
      instanceKey: day3,
      scope: 'following',
    });
    expect(refusedDelete).toMatchObject({
      status: 'rejected',
      error: { details: { reason: 'series_not_editable' } },
    });
    // "This" on the series without the occurrence's original start is refused.
    expect(
      await command(CALENDAR_COMMANDS.updateEvent, {
        eventId: standup.id,
        instanceKey: standup.id,
        scope: 'this',
        patch: { summary: 'x' },
      }),
    ).toMatchObject({ status: 'rejected' });

    const splitResult = await command(CALENDAR_COMMANDS.updateEvent, {
      eventId: standup.id,
      instanceKey: day3,
      scope: 'following',
      patch: {
        start: { instant: '2026-11-06T10:00:00.000Z', timeZone: 'UTC' },
        end: { instant: '2026-11-06T10:15:00.000Z', timeZone: 'UTC' },
      },
    });
    expect(splitResult.status).toBe('applied');
    const newSeries = (splitResult as { result: { eventId: typeof standup.id } }).result.eventId;
    expect(newSeries).not.toBe(standup.id);
    expect(server.calendar!.event(standup.id)!.recurrence).toEqual([
      'RRULE:FREQ=DAILY;UNTIL=20261106T085959Z',
    ]);
    expect(server.calendar!.event(newSeries)!.recurrence).toEqual(['RRULE:FREQ=DAILY;COUNT=28']);
    const shown = (await instances(NOW, NOW + 4 * DAY)).filter(
      (i) => i.summary === 'Standup' && i.mailboxId === gmail.id,
    );
    expect(shown.map((i) => (i.start as { instant: string }).instant)).toEqual([
      '2026-11-04T09:00:00.000Z',
      '2026-11-05T09:00:00.000Z',
      '2026-11-06T10:00:00.000Z',
      '2026-11-07T10:00:00.000Z',
    ]);
  });

  it('keys an orphaned exception by its series and allows only "this"', async () => {
    const { server, command, instances } = setup();
    const calendar = server.calendar!.calendars[0]!;
    const orphan = server.calendar!.seedEvent(calendar.id, {
      summary: 'Moved retro',
      kind: 'exception',
      recurringEventId: newId('cev'),
      originalStart: { instant: '2026-11-05T15:00:00.000Z', timeZone: 'UTC' },
      start: { instant: '2026-11-05T16:00:00.000Z', timeZone: 'UTC' },
      end: { instant: '2026-11-05T17:00:00.000Z', timeZone: 'UTC' },
    });
    const row = (await instances(NOW, NOW + 2 * DAY)).find((i) => i.summary === 'Moved retro')!;
    expect(row).toMatchObject({
      instanceKey: `${orphan.recurringEventId}:2026-11-05T15:00:00.000Z`,
      eventId: orphan.id,
      recurring: true,
    });
    const update = (scope: string) =>
      command(CALENDAR_COMMANDS.updateEvent, {
        eventId: orphan.id,
        instanceKey: row.instanceKey,
        scope,
        patch: { summary: 'Retro' },
      });
    expect(await update('all')).toMatchObject({
      status: 'rejected',
      error: { details: { reason: 'series_not_editable' } },
    });
    expect((await update('this')).status).toBe('applied');
    expect(server.calendar!.event(orphan.id)!.summary).toBe('Retro');
  });

  it('is off unless asked for, and needs mail', () => {
    expect(new FakeServer({ mail: true }).calendar).toBeUndefined();
    expect(() => new FakeServer({ calendar: true })).toThrow();
  });

  describe('beside mail', () => {
    /** An invite on the newest message of a Gmail thread. */
    function invited(
      ctx: ReturnType<typeof setup>,
      extra: Partial<Parameters<NonNullable<FakeServer['calendar']>['seedInvite']>[0]> = {},
    ) {
      const thread = ctx.server.mail!.view('inbox', ctx.gmail.id)[0]!;
      const message = ctx.server.mail!.threadMessages(thread.id)!.at(-1)!;
      const invite = ctx.server.calendar!.seedInvite({
        mailboxId: ctx.gmail.id,
        messageId: message.id,
        state: 'parsed',
        method: 'REQUEST',
        uid: 'uid-design',
        recurrenceId: null,
        sequence: 0,
        dtstamp: null,
        organizer: { email: 'ana@example.test', name: 'Ana', self: false },
        summary: 'Design review',
        location: null,
        start: { instant: new Date(NOW + DAY).toISOString(), timeZone: 'UTC' },
        end: { instant: new Date(NOW + DAY + 3_600_000).toISOString(), timeZone: 'UTC' },
        attendees: [],
        selfResponse: 'needsAction',
        verified: true,
        unverifiedReasons: [],
        eventId: null,
        ...extra,
      });
      return { thread, message, invite };
    }

    it('answers a linked invite through the event, undoable by the invite command', async () => {
      const ctx = setup();
      const design = ctx.server.calendar!.events.find((e) => e.summary === 'Design review')!;
      ctx.server.calendar!.seedEvent(design.calendarId, { ...design, icalUid: 'uid-design' });
      const { invite } = invited(ctx);
      const card = await ctx.get<CalendarInviteDetail>(`/v1/calendar/invites/${invite.id}`);
      expect(card.body).toMatchObject({ state: 'invitation', actions: { respond: 'event' } });
      const id = newId('cmd');
      const answered = await ctx.command(
        CALENDAR_COMMANDS.respondToInvite,
        { inviteId: invite.id, response: 'accepted' },
        id,
      );
      expect(answered).toMatchObject({ status: 'applied', result: { route: 'event' } });
      const linked = ctx.server.calendar!.events.find((e) => e.icalUid === 'uid-design')!;
      expect(linked.selfResponse).toBe('accepted');
      await ctx.command(CALENDAR_COMMANDS.undo, { commandIds: [id] });
      expect(ctx.server.calendar!.event(linked.id)?.selfResponse).toBe('needsAction');
    });

    it('refuses what the card refuses for an unverified invite', async () => {
      const ctx = setup();
      const { invite } = invited(ctx, {
        verified: false,
        unverifiedReasons: ['organizer_not_sender'],
      });
      const card = await ctx.get<CalendarInviteDetail>(`/v1/calendar/invites/${invite.id}`);
      expect(card.body.actions).toEqual({
        respond: null,
        respondRefusal: 'unverified',
        remove: false,
        addToCalendar: false,
      });
      const answered = await ctx.command(CALENDAR_COMMANDS.respondToInvite, {
        inviteId: invite.id,
        response: 'accepted',
      });
      expect(answered).toMatchObject({
        status: 'rejected',
        error: { details: { reason: 'unverified' } },
      });
      const added = await ctx.command(CALENDAR_COMMANDS.addInvite, {
        inviteId: invite.id,
        calendarId: ctx.server.calendar!.calendars[0]!.id,
      });
      expect(added).toMatchObject({ status: 'rejected' });
    });

    it('adds an unlinked invite once, then shows cancelled from the provider only', async () => {
      const ctx = setup();
      const { invite } = invited(ctx, { uid: 'uid-new' });
      const calendar = ctx.server.calendar!.calendars.find((c) => c.mailboxId === ctx.gmail.id)!;
      const added = await ctx.command(CALENDAR_COMMANDS.addInvite, {
        inviteId: invite.id,
        calendarId: calendar.id,
      });
      expect(added).toMatchObject({ status: 'applied', result: { created: true } });
      const again = await ctx.command(CALENDAR_COMMANDS.addInvite, {
        inviteId: invite.id,
        calendarId: calendar.id,
      });
      expect(again).toMatchObject({
        status: 'rejected',
        error: { details: { reason: 'already_linked' } },
      });
      const event = ctx.server.calendar!.events.find((e) => e.icalUid === 'uid-new')!;
      ctx.server.calendar!.cancelAtProvider(event.id);
      const card = await ctx.get<CalendarInviteDetail>(`/v1/calendar/invites/${invite.id}`);
      expect(card.body.state).toBe('cancelled');
    });

    it('serves the thread context, the default calendar and turns calendar off and on', async () => {
      const ctx = setup();
      const { thread } = invited(ctx);
      const design = ctx.server.calendar!.events.find((e) => e.summary === 'Design review')!;
      ctx.server.calendar!.seedEvent(design.calendarId, { ...design, icalUid: 'uid-design' });
      const context = await ctx.get<CalendarContext>(`/v1/calendar/context?threadId=${thread.id}`);
      expect(context.body.items.map((i) => [i.match, i.instance.summary])).toContainEqual([
        'invite',
        'Design review',
      ]);
      const primary = await ctx.get<{ calendarId: string | null }>('/v1/calendar/default-calendar');
      expect(primary.body.calendarId).toBe(ctx.server.calendar!.calendars[0]!.id);
      const off = await ctx.command(MAIL_COMMANDS.setServices, {
        mailboxId: ctx.gmail.id,
        services: ['mail'],
      });
      expect(off.status).toBe('applied');
      expect(ctx.server.calendar!.calendars.some((c) => c.mailboxId === ctx.gmail.id)).toBe(false);
      await ctx.command(MAIL_COMMANDS.setServices, {
        mailboxId: ctx.gmail.id,
        services: ['mail', 'calendar'],
      });
      expect(ctx.server.calendar!.calendars.some((c) => c.mailboxId === ctx.gmail.id)).toBe(true);
    });
  });

  it('creates, renames and deletes a calendar; the primary one cannot be deleted', async () => {
    const { command, gmail, snapshot } = setup({ seedEvents: false });
    const created = await command(CALENDAR_COMMANDS.createCalendar, {
      mailboxId: gmail.id,
      name: 'Projects',
    });
    expect(created).toMatchObject({ status: 'applied' });
    const list = () => snapshot<Calendar>(CALENDAR_ENTITIES.calendar, 'mailbox', gmail.id);
    const made = (await list()).find((c) => c.name === 'Projects')!;
    expect(made).toMatchObject({ isPrimary: false, accessRole: 'owner' });
    await command(CALENDAR_COMMANDS.renameCalendar, { calendarId: made.id, name: 'Side' });
    expect((await list()).find((c) => c.id === made.id)?.name).toBe('Side');
    const primary = (await list()).find((c) => c.isPrimary)!;
    expect(
      await command(CALENDAR_COMMANDS.deleteCalendar, { calendarId: primary.id }),
    ).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
    expect(await command(CALENDAR_COMMANDS.deleteCalendar, { calendarId: made.id })).toMatchObject({
      status: 'applied',
    });
    expect((await list()).map((c) => c.id)).toEqual([primary.id]);
  });
});
