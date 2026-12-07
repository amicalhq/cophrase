// SPDX-License-Identifier: AGPL-3.0-only

// Recurring series write-back: "this occurrence" edits and deletes on both providers (Google
// occurrences without a row get a placeholder linked to the provider's instance), "this and
// following" as a two-step split that carries post-split exceptions and cancellations, a crash
// between the steps, a refused truncation that removes the new series, and Graph responses.
import type { CalendarInstancesResponse } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { calendars, eventOps, events } from '../src/schema.ts';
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
  callsOver,
  crash,
  eventsOf,
  expectInvariant,
  flush,
  iso,
  makeDue,
  notices,
  opsOf,
  rowOf,
  runWriteback,
} from './writeback-helpers.ts';

const wall = (ms: number) => iso(ms).slice(0, 19);
const MON = (date: string) => Date.parse(`${date}T09:00:00Z`);

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`series write-back (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: MailboxFixture;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    afterEach(async () => {
      await expectInvariant(h, mailbox);
      await h.close();
    });

    const instances = async (from: number, to: number) => {
      const response = await h.get<CalendarInstancesResponse>(
        `/v1/calendar/instances?from=${iso(from)}&to=${iso(to)}`,
      );
      expect(response.status).toBe(200);
      return response.body.instances;
    };
    const rowFor = async (providerId: string) =>
      (await eventsOf(h, mailbox)).find((e) => e.providerEventId === providerId)!;

    describe('Google', () => {
      let master: string;
      beforeEach(async () => {
        h = await createHarness(handle, { calendar: { writeback: { random: () => 0.5 } } });
        mailbox = await h.addMailbox('gmail');
        master = h.google.addEvent(h.google.address, {
          summary: 'Standup',
          start: { dateTime: iso(MON('2026-10-05')), timeZone: 'UTC' },
          end: { dateTime: iso(MON('2026-10-05') + HOUR), timeZone: 'UTC' },
          recurrence: ['RRULE:FREQ=WEEKLY'],
        });
        await h.syncUntilIdle(mailbox);
      });

      it('edits one occurrence through a placeholder linked to the provider instance', async () => {
        const row = await rowFor(master);
        const key = `${row.id}:${iso(MON('2026-11-09'))}`;
        const result = await apply(h, C.updateEvent, {
          eventId: row.id,
          instanceKey: key,
          scope: 'this',
          patch: { summary: 'Standup (demo)' },
        });
        expect(result.instanceKey).toBe(key);
        let shown = await instances(MON('2026-11-09') - DAY, MON('2026-11-09') + DAY);
        expect(shown.map((i) => [i.instanceKey, i.summary])).toEqual([[key, 'Standup (demo)']]);
        await flush(h, mailbox);
        const exception = h.google
          .events(h.google.address)
          .find((e) => e.recurringEventId === master && e.summary === 'Standup (demo)');
        expect(exception).toBeDefined();
        expect((await rowOf(h, result.eventId))?.providerEventId).toBe(exception!.id);
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        shown = await instances(MON('2026-11-09') - DAY, MON('2026-11-09') + DAY);
        expect(shown.map((i) => i.summary)).toEqual(['Standup (demo)']);
        expect((await eventsOf(h, mailbox)).filter((e) => e.kind === 'exception')).toHaveLength(1);
      });

      it('deletes one occurrence (a cancelled occurrence hides it)', async () => {
        const row = await rowFor(master);
        const key = `${row.id}:${iso(MON('2026-11-16'))}`;
        await apply(h, C.deleteEvent, { eventId: row.id, instanceKey: key, scope: 'this' });
        expect(await instances(MON('2026-11-16') - DAY, MON('2026-11-16') + DAY)).toEqual([]);
        await flush(h, mailbox);
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        expect(await instances(MON('2026-11-16') - DAY, MON('2026-11-16') + DAY)).toEqual([]);
        expect(await instances(MON('2026-11-23') - DAY, MON('2026-11-23') + DAY)).toHaveLength(1);
        expect((await eventsOf(h, mailbox)).filter((e) => e.kind === 'cancelled')).toHaveLength(1);
      });

      const prepareSplit = async () => {
        h.google.editOccurrence(h.google.address, master, MON('2026-11-23'), {
          summary: 'Standup (late)',
        });
        h.google.cancelOccurrence(h.google.address, master, MON('2026-11-30'));
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        const row = await rowFor(master);
        return apply(h, C.updateEvent, {
          eventId: row.id,
          instanceKey: `${row.id}:${iso(MON('2026-11-16'))}`,
          scope: 'following',
          patch: { summary: 'Sync' },
        });
      };

      const expectSplitDone = async () => {
        const old = h.google.event(h.google.address, master)!;
        expect(old.recurrence?.[0]).toMatch(/UNTIL=20261116T085959Z/);
        const series = h.google
          .events(h.google.address)
          .filter((e) => e.summary === 'Sync' && e.recurrence);
        expect(series).toHaveLength(1);
        expect(series[0]!.recurrence!.join('\n')).toMatch(/EXDATE.*20261130T090000/);
        const carried = h.google
          .events(h.google.address)
          .filter((e) => e.recurringEventId === series[0]!.id && e.status !== 'cancelled');
        expect(carried.map((e) => e.summary)).toEqual(['Standup (late)']);
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        const shown = await instances(MON('2026-11-02') - HOUR, MON('2026-12-07') + DAY);
        const day = (time: (typeof shown)[number]['start']) =>
          ('instant' in time ? time.instant : time.date).slice(0, 10);
        expect(shown.map((i) => `${day(i.start)} ${i.summary}`)).toEqual([
          '2026-11-02 Standup',
          '2026-11-09 Standup',
          '2026-11-16 Sync',
          '2026-11-23 Standup (late)',
          '2026-12-07 Sync',
        ]);
      };

      it('splits "this and following", carrying the exception and the cancellation', async () => {
        const result = await prepareSplit();
        // Locally at once: the old series ends before the split, the new one starts there.
        const local = await instances(MON('2026-11-02') - HOUR, MON('2026-12-07') + DAY);
        expect(local.map((i) => i.summary)).toEqual([
          'Standup',
          'Standup',
          'Sync',
          'Standup (late)',
          'Sync',
        ]);
        expect(result.eventId).not.toBe((await rowFor(master)).id);
        await flush(h, mailbox);
        expect(await opsOf(h, mailbox)).toEqual([]);
        await expectSplitDone();
      });

      it('a crash between the steps redoes neither the new series nor the exception', async () => {
        await prepareSplit();
        h.hooks.around = async (method, args, call) => {
          if (method === 'patch' && (args[0] as { providerId: string }).providerId === master) {
            h.hooks.around = undefined;
            throw crash();
          }
          return call();
        };
        await makeDue(h, mailbox);
        await expect(runWriteback(h, mailbox, { token: 'dead' })).rejects.toThrow('process killed');
        const [op] = await opsOf(h, mailbox);
        expect(op?.step).toBe(1);
        const insertsBefore = h.google.requests.filter((r) => r.method === 'POST').length;
        const patchesBefore = h.google.requests.filter((r) => r.method === 'PATCH').length;
        await callsOver(h, mailbox);
        await runWriteback(h, mailbox, { token: 'next' });
        expect(h.google.requests.filter((r) => r.method === 'POST').length).toBe(insertsBefore);
        // Only the truncation is sent again.
        expect(h.google.requests.filter((r) => r.method === 'PATCH').length).toBe(
          patchesBefore + 1,
        );
        await expectSplitDone();
      });

      it('a refused truncation removes the new series and reverts', async () => {
        await prepareSplit();
        h.google.injectFault({
          status: 400,
          reason: 'invalid',
          match: (r) => r.method === 'PATCH' && r.path.endsWith(master),
        });
        await flush(h, mailbox);
        expect(h.google.events(h.google.address).filter((e) => e.summary === 'Sync')).toHaveLength(
          0,
        );
        expect(h.google.event(h.google.address, master)?.recurrence).toEqual(['RRULE:FREQ=WEEKLY']);
        const local = await instances(MON('2026-11-16') - HOUR, MON('2026-12-07') + DAY);
        expect(local.map((i) => i.summary)).toEqual(['Standup', 'Standup (late)', 'Standup']);
        expect((await notices(h)).map((n) => n.kind)).toEqual(['calendar_write_failed']);
      });

      it('a split that gives up after step 1 removes the new series before reverting', async () => {
        await prepareSplit();
        h.google.injectFault({
          status: 503,
          times: 100,
          match: (r) => r.method === 'PATCH' && r.path.endsWith(master),
        });
        await makeDue(h, mailbox);
        await runWriteback(h, mailbox);
        const [op] = await opsOf(h, mailbox);
        expect(op?.step).toBe(1);
        expect(h.google.events(h.google.address).filter((e) => e.summary === 'Sync')).toHaveLength(
          1,
        );
        // A day later the truncation is still refused: the split gives up.
        await handle.db
          .update(eventOps)
          .set({ commandAt: sql`now() - interval '25 hours'` })
          .where(eq(eventOps.id, op!.id));
        await flush(h, mailbox);
        expect(await opsOf(h, mailbox)).toEqual([]);
        expect(h.google.events(h.google.address).filter((e) => e.summary === 'Sync')).toHaveLength(
          0,
        );
        const local = await instances(MON('2026-11-16') - HOUR, MON('2026-12-07') + DAY);
        expect(local.map((i) => i.summary)).toEqual(['Standup', 'Standup (late)', 'Standup']);
        expect((await notices(h)).map((n) => n.kind)).toEqual(['calendar_write_failed']);
      });

      it('an old split whose series rule changed elsewhere loses (stale rule) and is undone', async () => {
        await prepareSplit();
        await handle.db
          .update(eventOps)
          .set({ commandAt: sql`now() - interval '11 minutes'` })
          .where(eq(eventOps.mailboxId, mailbox.id));
        h.hooks.around = async (method, args, call) => {
          if (method === 'patch' && (args[0] as { providerId: string }).providerId === master) {
            h.hooks.around = undefined;
            h.clock.now += 1000;
            h.google.updateEvent(h.google.address, master, {
              recurrence: ['RRULE:FREQ=WEEKLY;INTERVAL=2'],
            });
          }
          return call();
        };
        await flush(h, mailbox);
        expect(await opsOf(h, mailbox)).toEqual([]);
        expect(h.google.events(h.google.address).filter((e) => e.summary === 'Sync')).toHaveLength(
          0,
        );
        expect(h.google.event(h.google.address, master)?.recurrence).toEqual([
          'RRULE:FREQ=WEEKLY;INTERVAL=2',
        ]);
        expect(await notices(h)).toEqual([expect.objectContaining({ code: 'conflict' })]);
      });

      it('undoes a queued split without reaching the provider', async () => {
        const result = await prepareSplit();
        const requests = h.google.requests.length;
        const undo = await apply<{ undone: number }>(h, C.undo, { commandIds: [result.commandId] });
        expect(undo.undone).toBe(1);
        expect(await opsOf(h, mailbox)).toEqual([]);
        await flush(h, mailbox);
        expect(h.google.requests.length).toBe(requests);
        const local = await instances(MON('2026-11-16') - HOUR, MON('2026-12-07') + DAY);
        expect(local.map((i) => i.summary)).toEqual(['Standup', 'Standup (late)', 'Standup']);
      });

      it('undo after the provider applied an update restores the fields', async () => {
        const row = await rowFor(master);
        const update = await apply(h, C.updateEvent, {
          eventId: row.id,
          scope: 'all',
          patch: { location: 'Room 2' },
        });
        await flush(h, mailbox);
        expect(h.google.event(h.google.address, master)?.location).toBe('Room 2');
        await apply(h, C.undo, { commandIds: [update.commandId] });
        await flush(h, mailbox);
        // Google stores a cleared location as an empty string.
        expect(h.google.event(h.google.address, master)?.location || null).toBeNull();
        expect((await rowOf(h, row.id))?.location).toBeNull();
      });

      it("refuses read-only event types and the user's own reminders pass", async () => {
        const id = h.google.addEvent(h.google.address, {
          summary: 'Birthday',
          start: { date: '2026-11-20' },
          end: { date: '2026-11-21' },
        });
        h.google.setEventProperties(h.google.address, id, { eventType: 'birthday' });
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        const row = await rowFor(id);
        const refused = await command(h, C.updateEvent, {
          eventId: row.id,
          scope: 'all',
          patch: { summary: 'X' },
        });
        expect(refused.error?.details?.reason).toBe('read_only');
        const deleted = await command(h, C.deleteEvent, { eventId: row.id, scope: 'all' });
        expect(deleted.error?.details?.reason).toBe('read_only');
      });
    });

    describe('Graph', () => {
      let master: string;
      beforeEach(async () => {
        h = await createHarness(handle, {
          calendar: { writeback: { random: () => 0.5 } },
          graph: { declineRemoves: true },
        });
        mailbox = await h.addMailbox('microsoft');
        master = h.graph.addEvent(h.graph.primaryCalendarId, {
          subject: 'Review',
          start: { dateTime: wall(MON('2026-11-02')), timeZone: 'UTC' },
          end: { dateTime: wall(MON('2026-11-02') + HOUR), timeZone: 'UTC' },
          recurrence: {
            pattern: {
              type: 'weekly',
              interval: 1,
              daysOfWeek: ['monday'],
              firstDayOfWeek: 'monday',
            },
            range: { type: 'noEnd', startDate: '2026-11-02' },
          },
        });
        await h.syncUntilIdle(mailbox);
      });

      const occurrenceAt = async (ms: number) =>
        (await eventsOf(h, mailbox)).find((e) => e.originalStartAt?.getTime() === ms)!;

      it('edits and deletes stored occurrences', async () => {
        const occurrence = await occurrenceAt(MON('2026-11-09'));
        const key = `${occurrence.recurringEventId}:${iso(MON('2026-11-09'))}`;
        await apply(h, C.updateEvent, {
          eventId: occurrence.id,
          instanceKey: key,
          scope: 'this',
          patch: {
            summary: 'Review (moved)',
            ...{
              start: { instant: iso(MON('2026-11-09') + 2 * HOUR), timeZone: 'UTC' },
              end: { instant: iso(MON('2026-11-09') + 3 * HOUR), timeZone: 'UTC' },
            },
          },
        });
        const other = await occurrenceAt(MON('2026-11-16'));
        await apply(h, C.deleteEvent, {
          eventId: other.id,
          instanceKey: `${other.recurringEventId}:${iso(MON('2026-11-16'))}`,
          scope: 'this',
        });
        expect(await rowOf(h, other.id)).toBeUndefined();
        await flush(h, mailbox);
        expect(h.graph.event(occurrence.providerEventId!)?.subject).toBe('Review (moved)');
        expect(h.graph.event(other.providerEventId!)).toBeNull();
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        const shown = await instances(MON('2026-11-09') - HOUR, MON('2026-11-23') + DAY);
        expect(shown.map((i) => i.summary)).toEqual(['Review (moved)', 'Review']);
      });

      it('refuses a split before the series pattern is known; a split refused later removes the new series', async () => {
        const occurrence = await occurrenceAt(MON('2026-11-16'));
        const masterRow = await rowFor(master);
        const state = masterRow.providerState;
        const split = {
          eventId: occurrence.id,
          instanceKey: `${occurrence.recurringEventId}:${iso(MON('2026-11-16'))}`,
          scope: 'following',
          patch: { summary: 'Retro' },
        };
        await handle.db
          .update(events)
          .set({ providerState: {} })
          .where(eq(events.id, masterRow.id));
        const refused = await command(h, C.updateEvent, split);
        expect(refused.error?.details?.reason).toBe('series_not_editable');
        await handle.db
          .update(events)
          .set({ providerState: state })
          .where(eq(events.id, masterRow.id));
        await apply(h, C.updateEvent, split);
        // The pattern goes missing before step 2 (step 1 already made the new series).
        let created: string | null = null;
        h.hooks.around = async (method, _args, call) => {
          const out = await call();
          if (method === 'insert') {
            created = (out as { event: { providerId: string } }).event.providerId;
            await handle.db
              .update(events)
              .set({ providerState: {} })
              .where(eq(events.id, masterRow.id));
          }
          return out;
        };
        await flush(h, mailbox);
        expect(created).not.toBeNull();
        expect(h.graph.event(created!)).toBeNull();
        expect(await opsOf(h, mailbox)).toEqual([]);
        expect((await notices(h)).map((n) => n.kind)).toEqual(['calendar_write_failed']);
      });

      it('a delete of the new series queued behind its split reaches Outlook', async () => {
        const occurrence = await occurrenceAt(MON('2026-11-16'));
        const split = await apply(h, C.updateEvent, {
          eventId: occurrence.id,
          instanceKey: `${occurrence.recurringEventId}:${iso(MON('2026-11-16'))}`,
          scope: 'following',
          patch: { summary: 'Retro' },
        });
        await apply(h, C.deleteEvent, { eventId: split.eventId, scope: 'all' });
        let created: string | null = null;
        h.hooks.around = async (method, _args, call) => {
          const out = await call();
          if (method === 'insert')
            created = (out as { event: { providerId: string } }).event.providerId;
          return out;
        };
        await flush(h, mailbox);
        expect(await opsOf(h, mailbox)).toEqual([]);
        expect(created).not.toBeNull();
        expect(h.graph.event(created!)).toBeNull();
        expect(h.graph.event(master)?.recurrence?.range).toMatchObject({ endDate: '2026-11-15' });
      });

      it('splits "this and following" into two Outlook series', async () => {
        const occurrence = await occurrenceAt(MON('2026-11-16'));
        await apply(h, C.updateEvent, {
          eventId: occurrence.id,
          instanceKey: `${occurrence.recurringEventId}:${iso(MON('2026-11-16'))}`,
          scope: 'following',
          patch: { summary: 'Retro' },
        });
        await flush(h, mailbox);
        expect(await opsOf(h, mailbox)).toEqual([]);
        const old = h.graph.event(master)!;
        expect(old.recurrence?.range).toMatchObject({ type: 'endDate', endDate: '2026-11-15' });
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        const shown = await instances(MON('2026-11-02') - HOUR, MON('2026-11-30') + DAY);
        expect(shown.map((i) => i.summary)).toEqual([
          'Review',
          'Review',
          'Retro',
          'Retro',
          'Retro',
        ]);
      });

      it('a decline Outlook answers by removing the meeting keeps the answer', async () => {
        const invite = h.graph.addEvent(
          h.graph.primaryCalendarId,
          {
            subject: 'Invite',
            start: { dateTime: wall(FIXED_NOW + DAY), timeZone: 'UTC' },
            end: { dateTime: wall(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
            attendees: [{ emailAddress: { address: h.graph.address }, type: 'required' }],
          },
          { organizer: 'boss@example.com' },
        );
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        const row = await rowFor(invite);
        await apply(h, C.respond, {
          eventId: row.id,
          scope: 'all',
          response: 'declined',
          sendResponse: true,
        });
        await flush(h, mailbox);
        expect(h.graph.responses).toHaveLength(1);
        expect((await rowOf(h, row.id))?.selfResponse).toBe('declined');
        expect(await notices(h)).toEqual([]);
        h.clock.now += 1000;
        await h.syncUntilIdle(mailbox);
        expect(await rowOf(h, row.id)).toBeUndefined();
      });

      it('creates Teams meetings only where the calendar allows them', async () => {
        const [calendar] = await handle.db
          .select()
          .from(calendars)
          .where(eq(calendars.mailboxId, mailbox.id));
        const refused = await command(h, C.createEvent, {
          id: newId('cev'),
          calendarId: calendar!.id,
          fields: {
            summary: 'Call',
            start: { instant: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
            end: { instant: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
          },
          conference: 'teams',
        });
        expect(refused.error?.details?.reason).toBe('conference_unavailable');
        // A meeting change on Graph always emails attendees: 10 s.
        const result = await apply(h, C.createEvent, {
          id: newId('cev'),
          calendarId: calendar!.id,
          fields: {
            summary: 'Meeting',
            start: { instant: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
            end: { instant: iso(FIXED_NOW + DAY + HOUR), timeZone: 'UTC' },
            attendees: [{ email: 'guest@example.com' }],
          },
        });
        expect(result.dueInSeconds).toBe(10);
        await flush(h, mailbox);
        const row = await handle.db.select().from(events).where(eq(events.id, result.eventId));
        expect(row[0]?.providerEventId).not.toBeNull();
      });
    });
  });
}
