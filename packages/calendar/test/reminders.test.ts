// SPDX-License-Identifier: AGPL-3.0-only

// Event reminders: due on time (fake clock), exactly once across runners and restarts, recurring
// instances, provider and default reminder times, the missed-reminder rule, declined events,
// calendars switched off, quiet hours both ways, calendar off, and the job's own scheduling.
// Calendar tests run one file at a time.
import type { NotificationData } from '@cophrase/contracts';
import {
  jobs,
  notifications as notificationRows,
  userSettings,
  type DatabaseHandle,
  members,
  users,
} from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { createMailbox } from '@cophrase/mail';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCalendarReminders, ExpansionCache, ReadThroughCache } from '../src/index.ts';
import { calendars, events, reminderLog } from '../src/schema.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';
import { C, DAY, HOUR, apply, iso, notices } from './writeback-helpers.ts';

const MINUTE = 60_000;

type Reminder = Extract<NotificationData, { kind: 'event_reminder' }>;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar reminders (${driver.name})`, () => {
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

    const timed = (summary: string, startMs: number, extra: Record<string, unknown> = {}) => ({
      summary,
      start: { dateTime: iso(startMs), timeZone: 'UTC' },
      end: { dateTime: iso(startMs + HOUR), timeZone: 'UTC' },
      ...extra,
    });
    const run = () => h.calendar.reminders.run(handle.db, mailbox.organizationId);
    const sent = async (): Promise<Reminder[]> =>
      (await notices(h)).filter((n): n is Reminder => n.kind === 'event_reminder');
    const logRows = () =>
      handle.db
        .select()
        .from(reminderLog)
        .where(eq(reminderLog.organizationId, mailbox.organizationId));
    const rowFor = async (providerId: string) => {
      const [row] = await handle.db
        .select()
        .from(events)
        .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, providerId)));
      return row!;
    };
    const setSetting = (key: string, value: Record<string, unknown>) =>
      handle.db.insert(userSettings).values({
        organizationId: mailbox.organizationId,
        userId: h.identity.userId,
        key,
        value,
      });

    it("fires at the calendar's default time, once, and schedules itself at the next one", async () => {
      await setSetting('calendar', { timeZone: 'UTC' });
      const id = h.google.addEvent(h.google.address, timed('Planning', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);

      // The primary calendar's default is a popup 10 minutes before: due at +20 minutes.
      const early = await run();
      expect(await sent()).toEqual([]);
      expect(early.next.getTime()).toBe(FIXED_NOW + 20 * MINUTE);

      h.clock.now = FIXED_NOW + 20 * MINUTE;
      const due = await run();
      expect(due.notified).toBe(1);
      const row = await rowFor(id);
      expect(await sent()).toEqual([
        {
          kind: 'event_reminder',
          eventId: row.id,
          instanceKey: row.id,
          summary: 'Planning',
          startsAt: iso(FIXED_NOW + 30 * MINUTE),
          date: '2026-11-04',
        },
      ]);
      expect(await logRows()).toHaveLength(1);

      // Again, a minute later and after the event began: nothing more.
      h.clock.now = FIXED_NOW + 21 * MINUTE;
      expect((await run()).notified).toBe(0);
      h.clock.now = FIXED_NOW + 31 * MINUTE;
      expect((await run()).notified).toBe(0);
      expect(await sent()).toHaveLength(1);
    });

    it('notifies exactly once across two runners and a restart', async () => {
      h.google.addEvent(h.google.address, timed('Standup', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);
      h.clock.now = FIXED_NOW + 21 * MINUTE;

      const second = createCalendarReminders({
        deps: h.calendar.caches,
        now: () => h.clock.now,
      });
      await Promise.all([run(), second.run(handle.db, mailbox.organizationId), run()]);
      expect(await sent()).toHaveLength(1);

      // A restarted process (fresh caches, no memory of the run) meets the log and stays quiet.
      const restarted = createCalendarReminders({
        deps: { expansions: new ExpansionCache(), readThrough: new ReadThroughCache() },
        now: () => h.clock.now,
      });
      expect((await restarted.run(handle.db, mailbox.organizationId)).notified).toBe(0);
      expect(await sent()).toHaveLength(1);
    });

    it('reminds for each instance of a recurring series, once per instance', async () => {
      const first = FIXED_NOW - 7 * DAY + 30 * MINUTE;
      const id = h.google.addEvent(
        h.google.address,
        timed('Weekly sync', first, { recurrence: ['RRULE:FREQ=WEEKLY'] }),
      );
      await h.syncUntilIdle(mailbox);
      const master = await rowFor(id);

      // This week's instance starts in 30 minutes; the earlier one is long over.
      h.clock.now = FIXED_NOW + 20 * MINUTE;
      await run();
      await run();
      let found = await sent();
      expect(found).toHaveLength(1);
      expect(found[0]!.eventId).toBe(master.id);
      expect(found[0]!.startsAt).toBe(iso(FIXED_NOW + 30 * MINUTE));
      expect(found[0]!.instanceKey.startsWith(`${master.id}:`)).toBe(true);
      expect(found[0]!.instanceKey).not.toBe(found[1]?.instanceKey);

      // Next week's instance is its own reminder.
      h.clock.now = FIXED_NOW + 7 * DAY + 20 * MINUTE;
      await run();
      found = await sent();
      expect(found.map((n) => n.startsAt)).toEqual([
        iso(FIXED_NOW + 30 * MINUTE),
        iso(FIXED_NOW + 7 * DAY + 30 * MINUTE),
      ]);
      expect(new Set(found.map((n) => n.instanceKey)).size).toBe(2);
    });

    it("follows the event's own popup reminders and ignores email ones", async () => {
      h.google.addEvent(
        h.google.address,
        timed('Review', FIXED_NOW + 2 * HOUR, {
          reminders: {
            useDefault: false,
            overrides: [
              { method: 'popup', minutes: 60 },
              { method: 'popup', minutes: 5 },
              { method: 'email', minutes: 30 },
            ],
          },
        }),
      );
      await h.syncUntilIdle(mailbox);

      const scheduled = await run();
      expect(scheduled.next.getTime()).toBe(FIXED_NOW + HOUR);
      h.clock.now = FIXED_NOW + HOUR;
      await run();
      expect(await sent()).toHaveLength(1);
      // The email reminder's time passes silently.
      h.clock.now = FIXED_NOW + 90 * MINUTE;
      expect((await run()).notified).toBe(0);
      h.clock.now = FIXED_NOW + 115 * MINUTE;
      await run();
      expect(await sent()).toHaveLength(2);
      expect((await logRows()).map((r) => r.offsetMinutes).sort((a, b) => a - b)).toEqual([5, 60]);
    });

    it('sends one reminder when several offsets are due together, and logs them all', async () => {
      h.google.addEvent(
        h.google.address,
        timed('Offsite', FIXED_NOW + 3 * HOUR, {
          reminders: {
            useDefault: false,
            overrides: [
              { method: 'popup', minutes: 120 },
              { method: 'popup', minutes: 30 },
            ],
          },
        }),
      );
      await h.syncUntilIdle(mailbox);
      // The app was closed through both reminder times.
      h.clock.now = FIXED_NOW + 3 * HOUR - 5 * MINUTE;
      expect((await run()).notified).toBe(1);
      expect((await logRows()).map((r) => r.offsetMinutes).sort((a, b) => a - b)).toEqual([
        30, 120,
      ]);
    });

    it('shows a missed reminder only while the event began at most 10 minutes ago', async () => {
      h.google.addEvent(h.google.address, timed('Began 5 min ago', FIXED_NOW + 30 * MINUTE));
      h.google.addEvent(h.google.address, timed('Began 15 min ago', FIXED_NOW + 20 * MINUTE));
      await h.syncUntilIdle(mailbox);

      // Opened again 35 minutes later.
      h.clock.now = FIXED_NOW + 35 * MINUTE;
      await run();
      expect((await sent()).map((n) => n.summary)).toEqual(['Began 5 min ago']);
      // The stale one is not logged either: it is simply not news.
      expect(await logRows()).toHaveLength(1);
    });

    it('stays silent for declined and cancelled events and for a calendar switched off', async () => {
      const me = h.google.address;
      h.google.addEvent(
        me,
        timed('Declined', FIXED_NOW + 30 * MINUTE, {
          attendees: [{ email: me, self: true, responseStatus: 'declined' }],
        }),
      );
      h.google.addEvent(me, timed('Cancelled', FIXED_NOW + 30 * MINUTE, { status: 'cancelled' }));
      const team = h.google.addCalendar({ name: 'Team', accessRole: 'writer' });
      // A secondary calendar has no default reminders: this event carries its own.
      h.google.addEvent(
        team,
        timed('Team call', FIXED_NOW + 30 * MINUTE, {
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 10 }] },
        }),
      );
      await h.syncUntilIdle(mailbox);
      const [teamRow] = await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.providerCalendarId, team)));

      await apply(h, C.setPreference, { calendarId: teamRow!.id, notifications: 'off' });
      h.clock.now = FIXED_NOW + 21 * MINUTE;
      await run();
      expect(await sent()).toEqual([]);

      // Back on: the reminder (still before the start) goes out.
      await apply(h, C.setPreference, { calendarId: teamRow!.id, notifications: 'provider' });
      await run();
      expect((await sent()).map((n) => n.summary)).toEqual(['Team call']);
    });

    it('reminds during quiet hours by default and stays silent when the setting is off', async () => {
      await setSetting('notifications', {
        quietHours: { start: '11:00', end: '13:00', timeZone: 'UTC' },
      });
      h.google.addEvent(h.google.address, timed('Noon call', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);
      h.clock.now = FIXED_NOW + 21 * MINUTE;

      // `remindDuringQuietHours` defaults on: quiet hours are for mail.
      await run();
      expect(await sent()).toHaveLength(1);

      // Off: a reminder inside quiet hours is silent, and logged so it does not come later.
      await handle.db
        .delete(reminderLog)
        .where(eq(reminderLog.organizationId, mailbox.organizationId));
      await handle.db
        .delete(notificationRows)
        .where(eq(notificationRows.organizationId, mailbox.organizationId));
      await setSetting('calendar', { remindDuringQuietHours: false });
      await run();
      expect(await sent()).toEqual([]);
      expect(await logRows()).toHaveLength(1);
      h.clock.now = FIXED_NOW + 26 * MINUTE;
      await run();
      expect(await sent()).toEqual([]);
    });

    it('stops with the account: calendar off, no reminders', async () => {
      h.google.addEvent(h.google.address, timed('Gone', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);
      await h.setServices(mailbox, ['mail']);
      h.clock.now = FIXED_NOW + 21 * MINUTE;
      const result = await run();
      expect(result.notified).toBe(0);
      expect(await sent()).toEqual([]);
    });

    it('skips an instance whose row changed since it was read', async () => {
      const id = h.google.addEvent(h.google.address, timed('Moved', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);
      h.clock.now = FIXED_NOW + 21 * MINUTE;
      const row = await rowFor(id);
      // A change lands between the pass's read and its notification transaction.
      let raced = false;
      const racing = new Proxy(handle.db, {
        get(target, property) {
          const value = Reflect.get(target, property) as unknown;
          if (property !== 'transaction') {
            return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
          }
          return async (...args: unknown[]) => {
            if (!raced) {
              raced = true;
              await target
                .update(events)
                .set({ revision: sql`${events.revision} + 1` })
                .where(eq(events.id, row.id));
            }
            return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        },
      });
      // Stale data is not notified from: nothing sent or logged, and the job looks again soon.
      const stale = await h.calendar.reminders.run(racing, mailbox.organizationId);
      expect(stale.notified).toBe(0);
      expect(await logRows()).toEqual([]);
      expect(stale.next.getTime()).toBe(h.clock.now + 5_000);
      // The next pass reads the current row and notifies.
      expect((await run()).notified).toBe(1);
      expect(await sent()).toHaveLength(1);
    });

    it('names a moved occurrence by its series and opens the day in the calendar zone', async () => {
      await setSetting('calendar', { timeZone: 'Pacific/Auckland' });
      const master = h.google.addEvent(
        h.google.address,
        timed('Standup', Date.parse('2026-10-28T13:00:00Z'), { recurrence: ['RRULE:FREQ=WEEKLY'] }),
      );
      // Nov 4's occurrence moved 20 minutes earlier: it has a row of its own.
      h.google.editOccurrence(h.google.address, master, Date.parse('2026-11-04T13:00:00Z'), {
        summary: 'Standup (moved)',
        start: { dateTime: '2026-11-04T12:40:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-11-04T13:40:00Z', timeZone: 'UTC' },
      });
      await h.syncUntilIdle(mailbox);
      const masterRow = await rowFor(master);
      const [exception] = await handle.db
        .select()
        .from(events)
        .where(and(eq(events.mailboxId, mailbox.id), eq(events.kind, 'exception')));

      h.clock.now = FIXED_NOW + 30 * MINUTE;
      await run();
      const [reminder] = await sent();
      expect(reminder).toMatchObject({
        summary: 'Standup (moved)',
        eventId: exception!.id,
        instanceKey: `${masterRow.id}:2026-11-04T13:00:00.000Z`,
        startsAt: iso(FIXED_NOW + 40 * MINUTE),
        // 12:40 UTC is 01:40 the next day in Auckland.
        date: '2026-11-05',
      });
      expect(reminder!.eventId).not.toBe(masterRow.id);
      expect(reminder!.instanceKey.startsWith(reminder!.eventId)).toBe(false);
    });

    it('reminds all-day events at local midnight across a DST change, once whatever the zone', async () => {
      await setSetting('calendar', { timeZone: 'America/New_York' });
      const allDay = (summary: string, date: string, next: string) =>
        h.google.addEvent(h.google.address, {
          summary,
          start: { date },
          end: { date: next },
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 60 }] },
        });
      allDay('Fall back day', '2026-11-01', '2026-11-02');
      allDay('After', '2026-11-02', '2026-11-03');
      await h.syncUntilIdle(mailbox);

      // Midnight Nov 1 is EDT (UTC-4): 04:00Z; the reminder is an hour before.
      h.clock.now = Date.parse('2026-11-01T02:59:00Z');
      expect((await run()).notified).toBe(0);
      h.clock.now = Date.parse('2026-11-01T03:00:00Z');
      expect((await run()).notified).toBe(1);
      // Midnight Nov 2 is EST (UTC-5): 05:00Z, reminder at 04:00Z, not 03:00Z.
      h.clock.now = Date.parse('2026-11-02T03:59:00Z');
      expect((await run()).notified).toBe(0);
      h.clock.now = Date.parse('2026-11-02T04:00:00Z');
      expect((await run()).notified).toBe(1);
      expect(await sent()).toMatchObject([
        { summary: 'Fall back day', startsAt: '2026-11-01T04:00:00.000Z', date: '2026-11-01' },
        { summary: 'After', startsAt: '2026-11-02T05:00:00.000Z', date: '2026-11-02' },
      ]);

      // The log key is the date, not the zone's midnight: a zone change cannot fire it again.
      await handle.db
        .update(userSettings)
        .set({ value: { timeZone: 'America/Halifax' } })
        .where(and(eq(userSettings.userId, h.identity.userId), eq(userSettings.key, 'calendar')));
      expect((await run()).notified).toBe(0);
      expect((await logRows()).map((r) => r.instanceStart.toISOString()).sort()).toEqual([
        '2026-11-01T00:00:00.000Z',
        '2026-11-02T00:00:00.000Z',
      ]);
    });

    it('reads as far ahead as the longest reminder in use', async () => {
      h.google.addEvent(
        h.google.address,
        timed('Trip', FIXED_NOW + 4 * DAY, {
          reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 3 * 24 * 60 }] },
        }),
      );
      await h.syncUntilIdle(mailbox);
      // The reminder is due a day from now: the 3-day lead puts the event inside the read.
      h.clock.now = FIXED_NOW + DAY;
      expect((await run()).notified).toBe(1);
    });

    it('wakes the reminders only for a sync that changed something', async () => {
      const queued = () =>
        handle.db
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.kind, 'calendar.reminders'),
              eq(jobs.organizationId, mailbox.organizationId),
            ),
          );
      h.google.addEvent(h.google.address, timed('Soon', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);
      expect(await queued()).toHaveLength(1);

      await handle.db.delete(jobs).where(eq(jobs.kind, 'calendar.reminders'));
      await h.runSync(mailbox);
      expect(await queued()).toHaveLength(0);

      h.google.addEvent(h.google.address, timed('Added', FIXED_NOW + 50 * MINUTE));
      await h.runSync(mailbox);
      expect(await queued()).toHaveLength(1);
    });

    it('does not fail the sync when waking the reminders fails', async () => {
      await handle.db.execute(sql`
        create or replace function public.calendar_test_block_reminders() returns trigger
        language plpgsql as $$ begin raise exception 'reminders blocked'; end $$`);
      await handle.db.execute(sql`
        create trigger calendar_test_block_reminders before insert on public.jobs
        for each row when (new.kind = 'calendar.reminders')
        execute function public.calendar_test_block_reminders()`);
      try {
        h.google.addEvent(h.google.address, timed('Synced anyway', FIXED_NOW + DAY));
        await h.syncUntilIdle(mailbox);
        const stored = await handle.db
          .select()
          .from(events)
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.summary, 'Synced anyway')));
        expect(stored).toHaveLength(1);
        expect(h.warnings.map((w) => w.message)).toContain('calendar sync follow-up failed');
      } finally {
        await handle.db.execute(
          sql`drop trigger if exists calendar_test_block_reminders on public.jobs`,
        );
        await handle.db.execute(
          sql`drop function if exists public.calendar_test_block_reminders()`,
        );
      }
    });

    it("keeps one user's failure from stopping the others, and still schedules the next pass", async () => {
      // A second user of the organization with their own account on the same fake provider.
      const otherId = newId('usr');
      await handle.db.insert(users).values({
        id: otherId,
        name: 'Other',
        email: `${otherId}@example.com`,
        emailVerified: true,
      });
      await handle.db.insert(members).values({
        id: newId('mem'),
        organizationId: mailbox.organizationId,
        userId: otherId,
        role: 'member',
        createdAt: new Date(),
      });
      const otherMailbox = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: mailbox.organizationId,
          ownerUserId: otherId,
          provider: 'gmail',
          address: `other-${otherId}@example.com`,
          capabilities: {
            multiLabel: true,
            categories: false,
            folders: false,
            serverSearch: true,
            write: true,
            calendar: { read: true, write: true, conference: null, sendUpdatesChoice: true },
          },
          services: ['mail', 'calendar'],
          authMethod: 'oauth',
          status: 'ready',
        }),
      );
      h.credentials.setOAuth(otherMailbox);
      h.google.addEvent(h.google.address, timed('Shared', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);
      await h.syncUntilIdle({ id: otherMailbox, organizationId: mailbox.organizationId });

      // Notifications for the first user cannot be written.
      await handle.db.execute(sql`
        create or replace function public.calendar_test_block_user() returns trigger
        language plpgsql as $$ begin
          if new.user_id = '${sql.raw(h.identity.userId)}' then raise exception 'blocked user'; end if;
          return new;
        end $$`);
      await handle.db.execute(sql`
        create trigger calendar_test_block_user before insert on public.notifications
        for each row execute function public.calendar_test_block_user()`);
      try {
        h.clock.now = FIXED_NOW + 21 * MINUTE;
        const failures: string[] = [];
        const result = await h.calendar.reminders.run(handle.db, mailbox.organizationId, {
          onError: (_error, who) => failures.push(who.userId),
        });
        expect(failures).toEqual([h.identity.userId]);
        expect(result.notified).toBe(1);
        const delivered = await handle.db
          .select({ userId: notificationRows.userId })
          .from(notificationRows)
          .where(eq(notificationRows.organizationId, mailbox.organizationId));
        expect(delivered.map((r) => r.userId)).toEqual([otherId]);
        // The failed user is looked at again soon.
        expect(result.next.getTime()).toBeLessThanOrEqual(h.clock.now + 60_000);

        // The job itself logs it and reschedules.
        await handle.db.delete(jobs).where(eq(jobs.kind, 'calendar.reminders'));
        await h.calendar.reminders.handle({
          db: handle.db,
          job: {
            id: newId('job'),
            kind: 'calendar.reminders',
            payload: { organizationId: mailbox.organizationId },
            attempts: 0,
          },
          signal: new AbortController().signal,
          notifyChanges: () => {},
          log: {
            debug() {},
            info() {},
            warn: (_obj: object, message?: string) =>
              h.warnings.push({ obj: {}, ...(message ? { message } : {}) }),
            error() {},
          },
          modules: [],
          runCommand: () => Promise.reject(new Error('no command runner in this test')),
          publish: () => {},
          deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
        } as never);
        expect(h.warnings.map((w) => w.message)).toContain('calendar reminders failed');
        const next = await handle.db
          .select()
          .from(jobs)
          .where(and(eq(jobs.kind, 'calendar.reminders'), eq(jobs.status, 'queued')));
        expect(next).toHaveLength(1);
      } finally {
        await handle.db.execute(
          sql`drop trigger if exists calendar_test_block_user on public.notifications`,
        );
        await handle.db.execute(sql`drop function if exists public.calendar_test_block_user()`);
      }
    });

    it("surfaces a pass's own error when rescheduling fails too", async () => {
      const broken = new Proxy(handle.db, {
        get(target, property) {
          if (property === 'execute') {
            return () => Promise.reject(new Error('pass failed'));
          }
          if (property === 'transaction') {
            return () => Promise.reject(new Error('reschedule failed'));
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
        },
      });
      const warnings: string[] = [];
      await expect(
        h.calendar.reminders.handle({
          db: broken,
          job: {
            id: newId('job'),
            kind: 'calendar.reminders',
            payload: { organizationId: mailbox.organizationId },
            attempts: 0,
          },
          signal: new AbortController().signal,
          notifyChanges: () => {},
          log: {
            debug() {},
            info() {},
            warn: (_obj: object, message?: string) => warnings.push(message ?? ''),
            error() {},
          },
          modules: [],
          runCommand: () => Promise.reject(new Error('no command runner in this test')),
          publish: () => {},
          deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
        } as never),
      ).rejects.toThrow('pass failed');
      expect(warnings).toContain('calendar reminders reschedule failed');
    });

    it('wakes after a sync, recreates a lost job and reschedules itself', async () => {
      h.google.addEvent(h.google.address, timed('Soon', FIXED_NOW + 30 * MINUTE));
      await h.syncUntilIdle(mailbox);
      const queued = () =>
        handle.db
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.kind, 'calendar.reminders'),
              eq(jobs.status, 'queued'),
              eq(jobs.organizationId, mailbox.organizationId),
            ),
          );
      // The sync asked for a recompute at once.
      const afterSync = await queued();
      expect(afterSync).toHaveLength(1);
      expect(afterSync[0]!.runAt.getTime()).toBeLessThanOrEqual(FIXED_NOW);

      // The job's own run: reminds, and queues its successor at the next fire time.
      await handle.db.delete(jobs).where(eq(jobs.id, afterSync[0]!.id));
      expect(
        (await h.calendar.reminders.orphaned(handle.db, new Date(FIXED_NOW))).map(
          (o) => o.key.value,
        ),
      ).toContain(mailbox.organizationId);
      await h.calendar.reminders.handle({
        db: handle.db,
        job: {
          id: newId('job'),
          kind: 'calendar.reminders',
          payload: { organizationId: mailbox.organizationId },
          attempts: 0,
        },
        signal: new AbortController().signal,
        notifyChanges: () => {},
        log: { debug() {}, info() {}, warn() {}, error() {} },
        modules: [],
        runCommand: () => Promise.reject(new Error('no command runner in this test')),
        publish: () => {},
        deriveCommandId: () => Promise.reject(new Error('no command ids in this test')),
      } as never);
      const next = await queued();
      expect(next).toHaveLength(1);
      expect(next[0]!.runAt.getTime()).toBe(FIXED_NOW + 20 * MINUTE);
      expect(
        (await h.calendar.reminders.orphaned(handle.db, new Date(FIXED_NOW))).map(
          (o) => o.key.value,
        ),
      ).not.toContain(mailbox.organizationId);
    });
  });
}
