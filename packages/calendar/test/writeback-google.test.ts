// SPDX-License-Identifier: AGPL-3.0-only

// Calendar write-back against the Google Calendar fake: create, update, delete, occurrence edits
// and deletes, responses, conflicts and the stale rule, Meet creation, permanent failures and
// their revert notices, retries and the 24-hour limit.
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { googleEventIdForClientId } from '@cophrase/mail-providers/google-calendar';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventOps } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';
import {
  C,
  DAY,
  HOUR,
  apply,
  command,
  expectInvariant,
  eventsOf,
  flush,
  iso,
  makeDue,
  notices,
  opsOf,
  rowOf,
  runWriteback,
} from './writeback-helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`Google write-back (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: MailboxFixture;
    let calendarId: string;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      h = await createHarness(handle, { calendar: { writeback: { random: () => 0.5 } } });
      mailbox = await h.addMailbox('gmail');
      await h.syncUntilIdle(mailbox);
      const [calendar] = await handle.db
        .execute(
          sql`select id from calendar.calendars where mailbox_id = ${mailbox.id} and is_primary`,
        )
        .then((r) => (r as { rows: Array<{ id: string }> }).rows);
      calendarId = calendar!.id;
    });
    afterEach(async () => {
      await expectInvariant(h, mailbox);
      await h.close();
    });

    const primary = () => h.google.address;
    const timed = (startMs: number, hours = 1) => ({
      start: { instant: iso(startMs), timeZone: 'UTC' },
      end: { instant: iso(startMs + hours * HOUR), timeZone: 'UTC' },
    });
    const create = (fields: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      apply(h, C.createEvent, {
        id: newId('cev'),
        calendarId,
        fields: { summary: 'Focus', ...timed(FIXED_NOW + DAY), ...fields },
        ...extra,
      });

    it('creates an event under the chosen id, once, and links its echo', async () => {
      const result = await create({});
      expect(result.dueInSeconds).toBe(2);
      const row = await rowOf(h, result.eventId);
      expect(row?.providerEventId).toBe(googleEventIdForClientId(result.eventId));
      expect(row?.pendingFields).toEqual(expect.arrayContaining(['summary', 'start', 'end']));
      expect((await h.get<{ count: number }>('/v1/calendar/pending')).body).toEqual({ count: 1 });
      // Not due yet: nothing is sent.
      await runWriteback(h, mailbox);
      expect(h.google.events(primary())).toHaveLength(0);
      await flush(h, mailbox);
      const stored = h.google.events(primary());
      expect(stored.map((e) => e.id)).toEqual([row!.providerEventId]);
      expect(stored[0]!.summary).toBe('Focus');
      const settled = await rowOf(h, result.eventId);
      expect(settled?.pendingFields).toEqual([]);
      expect(settled?.etag).toBe(stored[0]!.etag);
      expect(await opsOf(h, mailbox)).toEqual([]);
      expect((await h.get<{ count: number }>('/v1/calendar/pending')).body).toEqual({ count: 0 });
      // Sync after the settle shows it once.
      await h.syncUntilIdle(mailbox);
      expect((await eventsOf(h, mailbox)).filter((e) => e.summary === 'Focus')).toHaveLength(1);
    });

    it('updates only the patched fields with the current etag, and deletes', async () => {
      const result = await create({ location: 'Room 1' });
      await flush(h, mailbox);
      const providerId = (await rowOf(h, result.eventId))!.providerEventId!;
      // Another client changes the description meanwhile (sync brings the new etag).
      h.clock.now += 60_000;
      h.google.updateEvent(primary(), providerId, { description: 'From elsewhere' });
      await h.syncUntilIdle(mailbox);
      const etag = (await rowOf(h, result.eventId))!.etag;
      await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'Deep work' },
      });
      await flush(h, mailbox);
      const patch = h.google.requests.filter((r) => r.method === 'PATCH').at(-1)!;
      expect(patch.ifMatch).toBe(etag);
      expect(Object.keys(patch.body as object)).toEqual(['summary']);
      const provider = h.google.event(primary(), providerId)!;
      expect(provider.summary).toBe('Deep work');
      expect(provider.description).toBe('From elsewhere');
      expect(provider.location).toBe('Room 1');

      await apply(h, C.deleteEvent, { eventId: result.eventId, scope: 'all' });
      expect(await rowOf(h, result.eventId)).toBeUndefined();
      await flush(h, mailbox);
      expect(h.google.event(primary(), providerId)).toBeNull();
    });

    it('coalesces queued changes, and an undo inside the delay reaches nobody', async () => {
      const result = await create({});
      await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'A' },
      });
      await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'B' },
      });
      const ops = await opsOf(h, mailbox);
      expect(ops).toHaveLength(1);
      expect(ops[0]!.kind).toBe('create');
      await flush(h, mailbox);
      const providerId = (await rowOf(h, result.eventId))!.providerEventId!;
      expect(h.google.event(primary(), providerId)?.summary).toBe('B');

      const before = h.google.requests.length;
      const update = await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'C' },
      });
      const undo = await apply<{ undone: number }>(h, C.undo, { commandIds: [update.commandId] });
      expect(undo.undone).toBe(1);
      expect(await opsOf(h, mailbox)).toEqual([]);
      expect((await rowOf(h, result.eventId))?.summary).toBe('B');
      expect((await rowOf(h, result.eventId))?.pendingFields).toEqual([]);
      await flush(h, mailbox);
      expect(h.google.requests.length).toBe(before);

      // A delete of an unsent create sends nothing.
      const second = await create({ summary: 'Never' });
      await apply(h, C.deleteEvent, { eventId: second.eventId, scope: 'all' });
      expect(await opsOf(h, mailbox)).toEqual([]);
      await flush(h, mailbox);
      expect(h.google.events(primary()).map((e) => e.summary)).toEqual(['B']);
    });

    it('waits 10 s for a meeting update that emails guests', async () => {
      const result = await create(
        { attendees: [{ email: 'guest@example.com' }] },
        { sendUpdates: 'all' },
      );
      expect(result.dueInSeconds).toBe(10);
      const [op] = await opsOf(h, mailbox);
      const delay = await handle.db.execute(
        sql`select extract(epoch from (due_at - command_at)) as s from calendar.event_ops where id = ${op!.id}`,
      );
      expect(Number((delay as { rows: Array<{ s: string }> }).rows[0]!.s)).toBe(10);
      await flush(h, mailbox);
      expect(h.google.sentUpdates.filter((u) => u.endpoint === 'insert')).toEqual([
        expect.objectContaining({ value: 'all' }),
      ]);
    });

    it('reverts a refused create and tells the user', async () => {
      const result = await create({ summary: 'Refused' });
      h.google.injectFault({ status: 400, reason: 'invalid', match: 'POST' });
      await flush(h, mailbox);
      expect(await rowOf(h, result.eventId)).toBeUndefined();
      expect(await notices(h)).toEqual([
        expect.objectContaining({
          kind: 'calendar_write_failed',
          eventId: result.eventId,
          summary: 'Refused',
        }),
      ]);
    });

    it('backs off on throttling and gives up after 24 hours', async () => {
      const result = await create({});
      await flush(h, mailbox);
      await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'Later' },
      });
      h.google.throttleNext(1, 3000);
      await makeDue(h, mailbox);
      const run = await runWriteback(h, mailbox);
      expect(run.nextAt).not.toBeNull();
      const [op] = await opsOf(h, mailbox);
      expect(op!.state).toBe('queued');
      expect(op!.lastErrorCode).toBe('rate_limited');
      // A day later, still refused: reverted.
      await handle.db
        .update(eventOps)
        .set({ commandAt: sql`now() - interval '25 hours'` })
        .where(eq(eventOps.id, op!.id));
      h.google.injectFault({ status: 503, times: 5, match: 'PATCH' });
      await flush(h, mailbox);
      expect((await rowOf(h, result.eventId))?.summary).toBe('Focus');
      expect((await notices(h)).map((n) => n.kind)).toEqual(['calendar_write_failed']);
    });

    it('merges a stale etag and applies the stale rule', async () => {
      const result = await create({});
      await flush(h, mailbox);
      const providerId = (await rowOf(h, result.eventId))!.providerEventId!;
      // Young command: the user's edit wins a field both sides changed; other fields survive.
      await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'Mine', location: 'Here' },
      });
      h.clock.now += 1000;
      h.google.updateEvent(primary(), providerId, { summary: 'Theirs', description: 'Kept' });
      await flush(h, mailbox);
      let provider = h.google.event(primary(), providerId)!;
      expect(provider.summary).toBe('Mine');
      expect(provider.location).toBe('Here');
      expect(provider.description).toBe('Kept');
      expect(await notices(h)).toEqual([]);

      // Old command: the provider wins that field, the local value follows, the user is told.
      await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'Mine again', location: 'There' },
      });
      await handle.db
        .update(eventOps)
        .set({ commandAt: sql`now() - interval '11 minutes'` })
        .where(eq(eventOps.mailboxId, mailbox.id));
      h.clock.now += 1000;
      h.google.updateEvent(primary(), providerId, { summary: 'Theirs again' });
      await flush(h, mailbox);
      provider = h.google.event(primary(), providerId)!;
      expect(provider.summary).toBe('Theirs again');
      expect(provider.location).toBe('There');
      const row = await rowOf(h, result.eventId);
      expect(row?.summary).toBe('Theirs again');
      expect(row?.pendingFields).toEqual([]);
      expect(await notices(h)).toEqual([
        expect.objectContaining({ kind: 'calendar_write_failed', code: 'conflict' }),
      ]);
    });

    it('creates a Meet link: pending, then the link', async () => {
      const result = await create({}, { conference: 'meet' });
      expect((await rowOf(h, result.eventId))?.conference).toEqual({
        provider: 'meet',
        joinUrl: null,
        pending: true,
      });
      await flush(h, mailbox);
      const insert = h.google.requests.find((r) => r.method === 'POST')!;
      const body = insert.body as { conferenceData?: { createRequest?: { requestId?: string } } };
      expect(body.conferenceData?.createRequest?.requestId).toMatch(/^ceo_/);
      h.google.completeConferences();
      h.clock.now += 1000;
      await h.syncUntilIdle(mailbox);
      const row = await rowOf(h, result.eventId);
      expect(row?.conference?.pending).toBe(false);
      expect(row?.conference?.joinUrl).toMatch(/^https:/);
    });

    it('refuses edits the user may not make', async () => {
      const id = h.google.addEvent(primary(), {
        summary: 'Their meeting',
        ...{
          start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
        },
        organizer: { email: 'boss@example.com' },
        attendees: [
          { email: 'boss@example.com', organizer: true, responseStatus: 'accepted' },
          { email: h.google.address, responseStatus: 'needsAction' },
        ],
      });
      h.clock.now += 1000;
      await h.syncUntilIdle(mailbox);
      const row = (await eventsOf(h, mailbox)).find((e) => e.providerEventId === id);
      const refused = await command(h, C.updateEvent, {
        eventId: row!.id,
        scope: 'all',
        patch: { summary: 'Mine' },
      });
      expect(refused.status).toBe('rejected');
      expect(refused.error?.details?.reason).toBe('not_organizer');
      // Reminders are the attendee's own.
      const reminders = await command(h, C.updateEvent, {
        eventId: row!.id,
        scope: 'all',
        patch: { reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] } },
      });
      expect(reminders.status).toBe('applied');
      // Responding keeps every other attendee as it is.
      await apply(h, C.respond, {
        eventId: row!.id,
        scope: 'all',
        response: 'accepted',
        sendResponse: true,
      });
      await flush(h, mailbox);
      const provider = h.google.event(primary(), id)!;
      expect(provider.attendees?.find((a) => a.email === 'boss@example.com')?.responseStatus).toBe(
        'accepted',
      );
      expect(provider.attendees?.find((a) => a.email === h.google.address)?.responseStatus).toBe(
        'accepted',
      );
      expect((await rowOf(h, row!.id))?.selfResponse).toBe('accepted');
    });

    it('a sync page carrying an event whose delete is queued does not bring it back', async () => {
      const result = await create({ summary: 'Going' });
      await flush(h, mailbox);
      const providerId = (await rowOf(h, result.eventId))!.providerEventId!;
      await apply(h, C.deleteEvent, { eventId: result.eventId, scope: 'all' });
      h.clock.now += 1000;
      h.google.updateEvent(primary(), providerId, { location: 'Changed elsewhere' });
      await h.syncUntilIdle(mailbox);
      expect(await rowOf(h, result.eventId)).toBeUndefined();
      expect((await eventsOf(h, mailbox)).filter((e) => e.providerEventId === providerId)).toEqual(
        [],
      );
      await flush(h, mailbox);
      h.clock.now += 1000;
      await h.syncUntilIdle(mailbox);
      expect((await eventsOf(h, mailbox)).filter((e) => e.providerEventId === providerId)).toEqual(
        [],
      );
    });

    it('undo of an update emails guests as the update did', async () => {
      const meeting = await create(
        { summary: 'Quiet', attendees: [{ email: 'guest@example.com' }] },
        { sendUpdates: 'all' },
      );
      await flush(h, mailbox);
      const update = await apply(h, C.updateEvent, {
        eventId: meeting.eventId,
        scope: 'all',
        patch: { location: 'Room 3' },
        sendUpdates: 'none',
      });
      await flush(h, mailbox);
      await apply(h, C.undo, { commandIds: [update.commandId] });
      await flush(h, mailbox);
      const patches = h.google.sentUpdates.filter((u) => u.endpoint === 'patch');
      expect(patches.map((u) => u.value)).toEqual(['none', 'none']);
    });

    it('continuous edits postpone a queued op at most 30 s after it was first queued', async () => {
      const result = await create({ summary: 'Typing' });
      await handle.db
        .update(eventOps)
        .set({
          createdAt: sql`now() - interval '1 minute'`,
          dueAt: sql`now() - interval '58 seconds'`,
        })
        .where(eq(eventOps.mailboxId, mailbox.id));
      await apply(h, C.updateEvent, {
        eventId: result.eventId,
        scope: 'all',
        patch: { summary: 'Typing.' },
      });
      const due = await handle.db.execute(
        sql`select due_at <= now() as due from calendar.event_ops where mailbox_id = ${mailbox.id}`,
      );
      expect((due as { rows: Array<{ due: boolean }> }).rows).toEqual([{ due: true }]);
      await runWriteback(h, mailbox);
      expect(h.google.events(primary()).map((e) => e.summary)).toEqual(['Typing.']);
    });

    it('a 404 on create reverts with a notice; an update of an event gone elsewhere is reported', async () => {
      const result = await create({ summary: 'Nowhere' });
      h.google.injectFault({ status: 404, reason: 'notFound', match: 'POST' });
      await flush(h, mailbox);
      expect(await rowOf(h, result.eventId)).toBeUndefined();
      expect(await notices(h)).toEqual([
        expect.objectContaining({ eventId: result.eventId, code: 'calendar_unavailable' }),
      ]);

      const gone = await create({ summary: 'Gone elsewhere' });
      await flush(h, mailbox);
      const providerId = (await rowOf(h, gone.eventId))!.providerEventId!;
      await apply(h, C.updateEvent, {
        eventId: gone.eventId,
        scope: 'all',
        patch: { summary: 'X' },
      });
      h.google.deleteEvent(primary(), providerId);
      await flush(h, mailbox);
      expect(await rowOf(h, gone.eventId)).toBeUndefined();
      expect((await notices(h)).map((n) => (n as { code?: string }).code)).toEqual([
        'calendar_unavailable',
        'not_found',
      ]);
    });

    it('a refused delete puts the event back as the provider has it now', async () => {
      const result = await create({ summary: 'Kept' });
      await flush(h, mailbox);
      const providerId = (await rowOf(h, result.eventId))!.providerEventId!;
      await apply(h, C.deleteEvent, { eventId: result.eventId, scope: 'all' });
      // Changed elsewhere meanwhile: sync ignores it while the delete is pending.
      h.clock.now += 1000;
      h.google.updateEvent(primary(), providerId, { summary: 'Kept (renamed)' });
      await h.syncUntilIdle(mailbox);
      h.google.injectFault({ status: 403, reason: 'forbidden', match: 'DELETE' });
      await flush(h, mailbox);
      const row = await rowOf(h, result.eventId);
      expect(row?.summary).toBe('Kept (renamed)');
      expect(row?.etag).toBe(h.google.event(primary(), providerId)!.etag);
      expect(await notices(h)).toEqual([
        expect.objectContaining({ kind: 'calendar_write_failed', summary: 'Kept (renamed)' }),
      ]);
    });

    it('undo of a delete is idempotent: queued, in flight and applied', async () => {
      type Undo = { undone: number; skipped: Array<{ reason: string }> };
      // Queued: the second undo finds the event back.
      const queued = await create({ summary: 'Twice queued' });
      await flush(h, mailbox);
      const first = await apply(h, C.deleteEvent, { eventId: queued.eventId, scope: 'all' });
      expect((await apply<Undo>(h, C.undo, { commandIds: [first.commandId] })).undone).toBe(1);
      const again = await apply<Undo>(h, C.undo, { commandIds: [first.commandId] });
      expect(again.skipped.map((s) => s.reason)).toEqual(['superseded']);
      expect(await opsOf(h, mailbox)).toEqual([]);
      expect((await rowOf(h, queued.eventId))?.summary).toBe('Twice queued');

      // In flight: not offered.
      const second = await apply(h, C.deleteEvent, { eventId: queued.eventId, scope: 'all' });
      await handle.db
        .update(eventOps)
        .set({ state: 'in_flight', leaseToken: 'elsewhere' })
        .where(eq(eventOps.mailboxId, mailbox.id));
      const inFlight = await apply<Undo>(h, C.undo, { commandIds: [second.commandId] });
      expect(inFlight.skipped.map((s) => s.reason)).toEqual(['already_sent']);
      await flush(h, mailbox);

      // Applied: recreated once, however often undone.
      const third = await create({ summary: 'Recreate once' });
      await flush(h, mailbox);
      const deleted = await apply(h, C.deleteEvent, { eventId: third.eventId, scope: 'all' });
      await flush(h, mailbox);
      expect((await apply<Undo>(h, C.undo, { commandIds: [deleted.commandId] })).undone).toBe(1);
      const repeat = await apply<Undo>(h, C.undo, { commandIds: [deleted.commandId] });
      expect(repeat.skipped.map((s) => s.reason)).toEqual(['superseded']);
      await flush(h, mailbox);
      expect(h.google.events(primary()).filter((e) => e.summary === 'Recreate once')).toHaveLength(
        1,
      );
    });

    it('undo after the provider applied: a create is deleted, a delete without guests recreated', async () => {
      const created = await create({ summary: 'Undo me' });
      await flush(h, mailbox);
      const providerId = (await rowOf(h, created.eventId))!.providerEventId!;
      await apply(h, C.undo, { commandIds: [created.commandId] });
      await flush(h, mailbox);
      expect(h.google.event(primary(), providerId)).toBeNull();

      const solo = await create({ summary: 'Solo' });
      await flush(h, mailbox);
      const deleted = await apply(h, C.deleteEvent, { eventId: solo.eventId, scope: 'all' });
      await flush(h, mailbox);
      expect(h.google.events(primary()).filter((e) => e.summary === 'Solo')).toHaveLength(0);
      await apply(h, C.undo, { commandIds: [deleted.commandId] });
      await flush(h, mailbox);
      expect(h.google.events(primary()).filter((e) => e.summary === 'Solo')).toHaveLength(1);

      const meeting = await create(
        { summary: 'Meeting', attendees: [{ email: 'guest@example.com' }] },
        { sendUpdates: 'all' },
      );
      await flush(h, mailbox);
      const cancelled = await apply(h, C.deleteEvent, {
        eventId: meeting.eventId,
        scope: 'all',
        sendUpdates: 'all',
      });
      await flush(h, mailbox);
      const undo = await apply<{ undone: number; skipped: Array<{ reason: string }> }>(h, C.undo, {
        commandIds: [cancelled.commandId],
      });
      expect(undo.undone).toBe(0);
      expect(undo.skipped.map((s) => s.reason)).toEqual(['already_sent']);
    });

    it('responds to one occurrence of a series', async () => {
      const master = h.google.addEvent(primary(), {
        summary: 'Weekly sync',
        start: { dateTime: '2026-11-02T15:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-11-02T16:00:00Z', timeZone: 'UTC' },
        recurrence: ['RRULE:FREQ=WEEKLY'],
        organizer: { email: 'boss@example.com' },
        attendees: [
          { email: 'boss@example.com', organizer: true, responseStatus: 'accepted' },
          { email: h.google.address, responseStatus: 'needsAction' },
        ],
      });
      h.clock.now += 1000;
      await h.syncUntilIdle(mailbox);
      const row = (await eventsOf(h, mailbox)).find((e) => e.providerEventId === master);
      const key = `${row!.id}:2026-11-09T15:00:00.000Z`;
      const result = await apply(h, C.respond, {
        eventId: row!.id,
        instanceKey: key,
        scope: 'this',
        response: 'tentative',
        sendResponse: false,
      });
      expect(result.dueInSeconds).toBe(2);
      await flush(h, mailbox);
      const exception = h.google
        .events(primary())
        .find(
          (e) =>
            e.recurringEventId === master &&
            e.attendees?.some((a) => a.self && a.responseStatus === 'tentative'),
        );
      expect(exception).toBeDefined();
      expect((await rowOf(h, result.eventId))?.providerEventId).toBe(exception!.id);
      expect(
        h.google.event(primary(), master)?.attendees?.find((a) => a.self)?.responseStatus,
      ).toBe('needsAction');
    });
  });
}
