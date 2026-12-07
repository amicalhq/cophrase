// SPDX-License-Identifier: AGPL-3.0-only

// Turning calendar off and on, a calendar refused for missing scopes, and a mailbox removal:
// queued ops are cancelled, in-flight ones finish first, rows are purged in chunks, clients drop
// the calendars, mail is never paused.
import type { CalendarInstancesResponse } from '@cophrase/contracts';
import { type DatabaseHandle, jobs, users } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { CALENDAR_JOBS, purgeMailbox, setMailboxStatus } from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountStates, calendars, eventOps, events } from '../src/schema.ts';
import { calendarLifecycle } from '../src/lifecycle.ts';
import { calendarPurgeHook, requestPurgeWhenOff } from '../src/sync/purge.ts';
import {
  DRIVERS,
  FIXED_NOW,
  changesSince,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar services and purge (${driver.name})`, () => {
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

    const eventRows = () => handle.db.select().from(events).where(eq(events.mailboxId, mailbox.id));
    const calendarRows = () =>
      handle.db.select().from(calendars).where(eq(calendars.mailboxId, mailbox.id));
    const account = async () =>
      (
        await handle.db.select().from(accountStates).where(eq(accountStates.mailboxId, mailbox.id))
      )[0];
    const mailboxRow = async () =>
      (await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id)))[0]!;

    async function seed(count = 3): Promise<string[]> {
      const ids = Array.from({ length: count }, (_, i) =>
        h.google.addEvent(h.google.address, {
          summary: `E${i}`,
          start: { dateTime: iso(FIXED_NOW + (i + 1) * DAY), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + (i + 1) * DAY + 3_600_000), timeZone: 'UTC' },
        }),
      );
      await h.syncUntilIdle(mailbox);
      return ids;
    }

    /** An op as write-back stores one, with the event's field pending. */
    async function addOp(eventId: Id<'cev'>, state: 'queued' | 'in_flight', seq: number) {
      const [row] = await handle.db.select().from(events).where(eq(events.id, eventId));
      await handle.db.insert(eventOps).values({
        id: newId('ceo'),
        organizationId: mailbox.organizationId,
        mailboxId: mailbox.id,
        calendarId: row!.calendarId,
        eventId,
        seq,
        commandAt: new Date(),
        kind: 'update',
        fields: ['summary'],
        state,
        dueAt: new Date(),
      });
      await handle.db
        .update(events)
        .set({ pendingFields: ['summary'] })
        .where(eq(events.id, eventId));
    }

    it('turning calendar off cancels queued ops, waits for in-flight ones, purges, then can turn on again', async () => {
      await seed(3);
      const rows = await eventRows();
      const [queuedEvent, flyingEvent] = [rows[0]!.id, rows[1]!.id];
      await addOp(queuedEvent, 'queued', 1);
      await addOp(flyingEvent, 'in_flight', 2);
      const cursor = '0';

      await h.setServices(mailbox, ['mail']);
      // The services transaction only queues the sync job; reads drop the account at once.
      expect((await account())?.purgeRequestedAt).toBeNull();
      const read = await h.get<CalendarInstancesResponse>(
        `/v1/calendar/instances?from=${iso(FIXED_NOW)}&to=${iso(FIXED_NOW + 7 * DAY)}`,
      );
      expect(read.body.instances).toEqual([]);

      // The job requests the purge: queued op gone, its field no longer pending, clients told;
      // the purge waits for the in-flight op's row.
      await h.runSync(mailbox);
      expect((await account())?.purgeRequestedAt).not.toBeNull();
      const ops = await handle.db.select().from(eventOps).where(eq(eventOps.mailboxId, mailbox.id));
      expect(ops.map((op) => op.state)).toEqual(['in_flight']);
      const changes = await changesSince(handle, mailbox.organizationId, cursor, [
        { type: 'mailbox', id: mailbox.id },
      ]);
      expect(changes.some((c) => c.entity === 'calendar' && c.op === 'delete')).toBe(true);
      expect((await eventRows()).map((r) => r.id)).toEqual([flyingEvent]);
      expect(await handle.db.select().from(events).where(eq(events.id, queuedEvent))).toEqual([]);
      // The op completes (write-back deletes it and clears the field): the purge finishes.
      await handle.db.delete(eventOps).where(eq(eventOps.mailboxId, mailbox.id));
      await handle.db.update(events).set({ pendingFields: [] }).where(eq(events.id, flyingEvent));
      await h.runSync(mailbox);
      expect(await eventRows()).toEqual([]);
      expect(await calendarRows()).toEqual([]);
      expect(await account()).toBeUndefined();
      expect((await mailboxRow()).status).toBe('ready');

      // On again: a fresh sync.
      await h.setServices(mailbox, ['mail', 'calendar']);
      await h.syncUntilIdle(mailbox);
      expect(await eventRows()).toHaveLength(3);
      expect((await account())?.purgeRequestedAt).toBeNull();
    });

    it('a mailbox handed to someone else with calendar turned off purges the previous owner’s calendar', async () => {
      await seed(2);
      const successor = newId('usr');
      await handle.db
        .insert(users)
        .values({ id: successor, name: 'Successor', email: `${successor}@example.com` });
      // What a transfer does: calendar off and the new owner, then the modules are told.
      await handle.db.transaction(async (tx) => {
        await tx
          .update(mailboxes)
          .set({ ownerUserId: successor, services: ['mail'] })
          .where(eq(mailboxes.id, mailbox.id));
        await calendarLifecycle.mailboxOwnerChanged!(tx, {
          organizationId: mailbox.organizationId,
          mailboxId: mailbox.id,
          previousOwner: h.identity.userId,
          newOwner: successor,
        });
      });
      expect(await mailboxRow()).toMatchObject({ ownerUserId: successor, services: ['mail'] });
      // The hook queued the calendar sync, which sees calendar off and purges.
      const queued = await handle.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, CALENDAR_JOBS.sync),
            sql`${jobs.payload}->>'mailboxId' = ${mailbox.id}`,
          ),
        );
      expect(queued.length).toBeGreaterThan(0);
      await h.runSync(mailbox);
      await h.runSync(mailbox);
      expect(await eventRows()).toEqual([]);
      expect(await calendarRows()).toEqual([]);
    });

    it('the purge request re-checks services under the account lock (on again after the job loaded the mailbox)', async () => {
      await seed(2);
      const rows = await eventRows();
      await addOp(rows[0]!.id, 'queued', 1);
      // The job loaded the mailbox while calendar was off; it is on again by the request.
      const notified: string[] = [];
      expect(
        await requestPurgeWhenOff(handle.db, mailbox, (_org, seq) => notified.push(seq)),
      ).toBeNull();
      expect((await account())?.purgeRequestedAt).toBeNull();
      expect(await eventRows()).toHaveLength(2);
      expect(
        await handle.db.select().from(eventOps).where(eq(eventOps.mailboxId, mailbox.id)),
      ).toHaveLength(1);
      expect(notified).toEqual([]);
      // Off for real: the request goes through.
      await h.setServices(mailbox, ['mail']);
      expect(await requestPurgeWhenOff(handle.db, mailbox, () => {})).not.toBeNull();
      expect((await account())?.purgeRequestedAt).not.toBeNull();
    });

    it('a services change queues the next sync beside a running one', async () => {
      await seed(1);
      const syncJobs = () =>
        handle.db
          .select({ status: jobs.status })
          .from(jobs)
          .where(
            and(
              eq(jobs.kind, CALENDAR_JOBS.sync),
              sql`${jobs.payload}->>'mailboxId' = ${mailbox.id}`,
            ),
          );
      // A run in progress (it may be past its services check already).
      await handle.db
        .update(jobs)
        .set({ status: 'running', leaseExpiresAt: new Date(Date.now() + 60_000) })
        .where(
          and(
            eq(jobs.kind, CALENDAR_JOBS.sync),
            sql`${jobs.payload}->>'mailboxId' = ${mailbox.id}`,
          ),
        );
      expect((await syncJobs()).map((j) => j.status)).toEqual(['running']);
      await h.setServices(mailbox, ['mail']);
      expect((await syncJobs()).map((j) => j.status).sort()).toEqual(['queued', 'running']);
    });

    it('off and on again before the job ran: nothing is purged', async () => {
      await seed(2);
      await h.setServices(mailbox, ['mail']);
      await h.setServices(mailbox, ['mail', 'calendar']);
      await h.syncUntilIdle(mailbox);
      expect((await account())?.purgeRequestedAt).toBeNull();
      expect(await eventRows()).toHaveLength(2);
    });

    it('on again while a purge waits: the purge finishes, then the account re-syncs', async () => {
      await seed(2);
      const [held] = await eventRows();
      await addOp(held!.id, 'in_flight', 1);
      await h.setServices(mailbox, ['mail']);
      await h.runSync(mailbox);
      expect((await eventRows()).map((r) => r.id)).toEqual([held!.id]);
      await h.setServices(mailbox, ['mail', 'calendar']);
      await handle.db.delete(eventOps).where(eq(eventOps.mailboxId, mailbox.id));
      await handle.db.update(events).set({ pendingFields: [] }).where(eq(events.id, held!.id));
      await h.syncUntilIdle(mailbox);
      expect((await account())?.purgeRequestedAt).toBeNull();
      expect(await eventRows()).toHaveLength(2);
      expect((await calendarRows()).every((c) => c.status === 'ready')).toBe(true);
    });

    it('a calendar refused for missing scopes turns calendar off without pausing mail', async () => {
      await seed(1);
      h.google.injectFault({ status: 403, reason: 'insufficientPermissions', times: 5 });
      h.clock.now += 31 * 60_000; // List refresh due.
      await h.runSync(mailbox);
      const row = await mailboxRow();
      expect(row.services).toEqual(['mail']);
      expect(row.capabilities.calendar).toBeUndefined();
      expect(row.status).toBe('ready');
      expect(h.credentials.invalid.size).toBe(0);
      // The next run (queued at once) purges.
      await h.runSync(mailbox);
      expect(await eventRows()).toEqual([]);
      expect(await account()).toBeUndefined();
    });

    it('a calendar leaving the list cancels its queued ops, waits for in-flight ones, then purges', async () => {
      const team = h.google.addCalendar({ name: 'Team' });
      for (let i = 0; i < 3; i += 1) {
        h.google.addEvent(team, {
          summary: `T${i}`,
          start: { dateTime: iso(FIXED_NOW + (i + 1) * DAY), timeZone: 'UTC' },
          end: { dateTime: iso(FIXED_NOW + (i + 1) * DAY + 3_600_000), timeZone: 'UTC' },
        });
      }
      await seed(1);
      const teamRow = (await calendarRows()).find((c) => c.providerCalendarId === team)!;
      const teamEvents = (await eventRows()).filter((r) => r.calendarId === teamRow.id);
      expect(teamEvents).toHaveLength(3);
      const own = (await eventRows()).find((r) => r.calendarId !== teamRow.id)!;
      const [queuedEvent, flyingEvent] = [teamEvents[0]!.id, teamEvents[1]!.id];
      await addOp(queuedEvent, 'queued', 1);
      await addOp(flyingEvent, 'in_flight', 2);
      await addOp(own.id, 'queued', 3);

      h.hooks.hidden.add(team);
      h.clock.now += 31 * 60_000; // The list refresh is due.
      await h.runSync(mailbox);
      // Its queued op is cancelled; the in-flight one and the other calendar's op stay.
      const ops = await handle.db.select().from(eventOps).where(eq(eventOps.mailboxId, mailbox.id));
      expect(ops.map((op) => [op.eventId, op.state]).sort()).toEqual(
        [
          [flyingEvent, 'in_flight'],
          [own.id, 'queued'],
        ].sort(),
      );
      // Reads (and reminders, which read through them) no longer show the calendar's events.
      const read = await h.get<CalendarInstancesResponse>(
        `/v1/calendar/instances?from=${iso(FIXED_NOW)}&to=${iso(FIXED_NOW + 7 * DAY)}`,
      );
      expect(read.body.instances.map((i) => i.summary)).toEqual(['E0']);
      // The in-flight op completes; the next runs purge the rest.
      await handle.db.delete(eventOps).where(eq(eventOps.eventId, flyingEvent));
      await handle.db.update(events).set({ pendingFields: [] }).where(eq(events.id, flyingEvent));
      await h.syncUntilIdle(mailbox);
      expect((await eventRows()).filter((r) => r.calendarId === teamRow.id)).toEqual([]);
      expect((await eventRows()).map((r) => r.id)).toEqual([own.id]);
    });

    it("mailbox removal deletes the calendar rows through mail's purge hook", async () => {
      await seed(3);
      await handle.db.transaction((tx) => setMailboxStatus(tx, mailbox, 'removing'));
      // A sync run during removal writes nothing.
      await h.runSync(mailbox);
      expect(await purgeMailbox(handle.db, mailbox.id, { credentials: h.credentials })).toBe(true);
      expect(await eventRows()).toEqual([]);
      expect(await calendarRows()).toEqual([]);
      expect(await account()).toBeUndefined();
      expect(
        await handle.db
          .select()
          .from(mailboxes)
          .where(and(eq(mailboxes.id, mailbox.id))),
      ).toEqual([]);
    });

    it('a retried purge hook announces the calendar deletes once', async () => {
      await seed(2);
      const [held] = await eventRows();
      await addOp(held!.id, 'in_flight', 1);
      const hook = calendarPurgeHook({ waitMs: 0 });
      const context = {
        db: handle.db,
        mailbox,
        batchSize: 100,
        late: () => false,
      };
      expect(await hook(context)).toBe(false); // Waits for the in-flight op.
      expect(await hook(context)).toBe(false);
      await handle.db.delete(eventOps).where(eq(eventOps.mailboxId, mailbox.id));
      expect(await hook(context)).toBe(true);
      const changes = await changesSince(handle, mailbox.organizationId, '0', [
        { type: 'mailbox', id: mailbox.id },
      ]);
      const deletes = changes.filter((c) => c.entity === 'calendar' && c.op === 'delete');
      expect(deletes).toHaveLength(1);
      expect(await eventRows()).toEqual([]);
    });
  });
}
