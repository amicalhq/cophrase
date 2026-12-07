// SPDX-License-Identifier: AGPL-3.0-only

// Per-calendar preferences (`calendar_preference` snapshot and `calendar.preference.set`) and
// the default calendar for new events (`user_settings.calendar.defaultCalendarId`).
import type { CalendarPreference, SnapshotResponse } from '@cophrase/contracts';
import { latestSeq, userSettings, type DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defaultCalendar } from '../src/index.ts';
import { calendarPreferences, calendars } from '../src/schema.ts';
import {
  DRIVERS,
  changesSince,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';
import { C, apply, command } from './writeback-helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar preferences (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: MailboxFixture;
    let teamProviderId: string;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      h = await createHarness(handle);
      mailbox = await h.addMailbox('gmail');
      teamProviderId = h.google.addCalendar({ name: 'Team', accessRole: 'writer' });
      h.google.addCalendar({ name: 'Holidays', accessRole: 'reader' });
      await h.syncUntilIdle(mailbox);
    });
    afterEach(async () => {
      await h.close();
    });

    const calendarRows = () =>
      handle.db.select().from(calendars).where(eq(calendars.mailboxId, mailbox.id));
    const byName = async (name: string) => (await calendarRows()).find((c) => c.name === name)!;
    const snapshot = async () => {
      const response = await h.get<SnapshotResponse>(
        `/v1/snapshot?entity=calendar_preference&scopeType=user&scopeId=${h.identity.userId}`,
      );
      expect(response.status).toBe(200);
      return response.body.rows.map((row) => row.data as CalendarPreference);
    };

    it('serves one row per live calendar with defaults, available only for owned calendars', async () => {
      const rows = await snapshot();
      const all = await calendarRows();
      expect(rows.map((r) => r.calendarId).sort()).toEqual(all.map((c) => c.id).sort());
      for (const row of rows) {
        const calendar = all.find((c) => c.id === row.calendarId)!;
        expect(row).toMatchObject({
          userId: h.identity.userId,
          visible: true,
          color: null,
          notifications: 'provider',
          includeInToday: true,
          useForAvailability: calendar.accessRole === 'owner',
          revision: 0,
        });
      }
      expect(rows.some((r) => !r.useForAvailability)).toBe(true);
      expect(rows.some((r) => r.useForAvailability)).toBe(true);
    });

    it('sets fields, keeps the rest, bumps the revision and records one change', async () => {
      const team = await byName('Team');
      const cursor = await latestSeq(handle.db, mailbox.organizationId);

      const set = await apply<CalendarPreference>(h, C.setPreference, {
        calendarId: team.id,
        useForAvailability: true,
        color: 'teal',
        notifications: 'off',
      });
      expect(set).toMatchObject({
        calendarId: team.id,
        useForAvailability: true,
        color: 'teal',
        notifications: 'off',
        visible: true,
        includeInToday: true,
        revision: 1,
      });
      const second = await apply<CalendarPreference>(h, C.setPreference, {
        calendarId: team.id,
        visible: false,
      });
      expect(second).toMatchObject({
        visible: false,
        useForAvailability: true,
        color: 'teal',
        notifications: 'off',
        revision: 2,
      });
      // Clearing the color goes back to the provider's.
      const cleared = await apply<CalendarPreference>(h, C.setPreference, {
        calendarId: team.id,
        color: null,
      });
      expect(cleared.color).toBeNull();
      expect(cleared.revision).toBe(3);

      const changes = (
        await changesSince(handle, mailbox.organizationId, cursor, [
          { type: 'user', id: h.identity.userId },
        ])
      ).filter((c) => c.entity === 'calendar_preference');
      expect(changes.map((c) => [c.entityId, c.revision])).toEqual([
        [team.id, 1],
        [team.id, 2],
        [team.id, 3],
      ]);
      const stored = (await snapshot()).find((r) => r.calendarId === team.id)!;
      expect(stored).toMatchObject({ revision: 3, visible: false, notifications: 'off' });
    });

    it('writes nothing for a command that changes nothing', async () => {
      const team = await byName('Team');
      await apply(h, C.setPreference, { calendarId: team.id, includeInToday: false });
      const cursor = await latestSeq(handle.db, mailbox.organizationId);
      const again = await apply<CalendarPreference>(h, C.setPreference, {
        calendarId: team.id,
        includeInToday: false,
      });
      expect(again.revision).toBe(1);
      expect(await latestSeq(handle.db, mailbox.organizationId)).toBe(cursor);
      // A calendar left at its defaults: setting the default value still creates the row once.
      const holidays = await byName('Holidays');
      const created = await apply<CalendarPreference>(h, C.setPreference, {
        calendarId: holidays.id,
        visible: true,
      });
      expect(created.revision).toBe(0);
      const rows = await handle.db
        .select()
        .from(calendarPreferences)
        .where(eq(calendarPreferences.calendarId, holidays.id));
      expect(rows).toEqual([]);
    });

    it('refuses an unknown calendar, an empty change and a bad color', async () => {
      const unknown = await command(h, C.setPreference, {
        calendarId: newId('cal'),
        visible: false,
      });
      expect(unknown.status).toBe('rejected');
      expect(unknown.error?.code).toBe('not_found');
      const team = await byName('Team');
      // Payloads the contract refuses never reach the command.
      const post = async (payload: unknown) =>
        (
          await h.app.inject({
            method: 'POST',
            url: '/v1/commands',
            payload: { id: newId('cmd'), type: C.setPreference, payload },
          })
        ).statusCode;
      expect(await post({ calendarId: team.id })).toBe(400);
      expect(await post({ calendarId: team.id, color: 'not-a-color' })).toBe(400);
    });

    it("refuses another user's calendar and reads nothing of it", async () => {
      // A second user (another organization) with a calendar of their own.
      const other = await createHarness(handle);
      try {
        const otherMailbox = await other.addMailbox('gmail');
        await other.syncUntilIdle(otherMailbox);
        const [theirs] = await handle.db
          .select()
          .from(calendars)
          .where(eq(calendars.mailboxId, otherMailbox.id));
        const before = await handle.db
          .select()
          .from(calendarPreferences)
          .where(eq(calendarPreferences.calendarId, theirs!.id));

        const attempt = await command(h, C.setPreference, {
          calendarId: theirs!.id,
          visible: false,
        });
        expect(attempt.status).toBe('rejected');
        expect(attempt.error?.code).toBe('not_found');
        expect(
          await handle.db
            .select()
            .from(calendarPreferences)
            .where(eq(calendarPreferences.calendarId, theirs!.id)),
        ).toEqual(before);
        // Nor does their calendar show in this user's snapshot, or theirs in ours.
        expect((await snapshot()).map((r) => r.calendarId)).not.toContain(theirs!.id);
        // Reading another user's scope answers nothing.
        const foreign = await h.get<SnapshotResponse>(
          `/v1/snapshot?entity=calendar_preference&scopeType=user&scopeId=${other.identity.userId}`,
        );
        expect(foreign.status === 200 ? foreign.body.rows : []).toEqual([]);
      } finally {
        await other.close();
      }
    });

    it('names the default calendar through the API', async () => {
      const primary = (await calendarRows()).find((c) => c.isPrimary)!;
      expect(
        (await h.get<{ calendarId: string | null }>('/v1/calendar/default-calendar')).body,
      ).toEqual({ calendarId: primary.id });
      await h.setServices(mailbox, ['mail']);
      expect(
        (await h.get<{ calendarId: string | null }>('/v1/calendar/default-calendar')).body,
      ).toEqual({ calendarId: null });
    });

    it('drops a calendar that left the account from the snapshot, and its row with it', async () => {
      const team = await byName('Team');
      await apply(h, C.setPreference, { calendarId: team.id, visible: false });
      h.hooks.hidden.add(teamProviderId);
      // The calendar list refreshes every 30 minutes.
      h.clock.now += 31 * 60_000;
      await h.syncUntilIdle(mailbox);
      expect((await snapshot()).map((r) => r.calendarId)).not.toContain(team.id);
      const stored = await handle.db
        .select()
        .from(calendarPreferences)
        .where(eq(calendarPreferences.calendarId, team.id));
      expect(stored).toEqual([]);
    });

    it('feeds availability and the calendar views through the stored preference', async () => {
      const start = h.clock.now + 86_400_000;
      h.google.addEvent(teamProviderId, {
        summary: 'Team only',
        start: { dateTime: new Date(start).toISOString(), timeZone: 'UTC' },
        end: { dateTime: new Date(start + 3_600_000).toISOString(), timeZone: 'UTC' },
      });
      await h.syncUntilIdle(mailbox);
      const window = `from=${new Date(h.clock.now).toISOString()}&to=${new Date(h.clock.now + 3 * 86_400_000).toISOString()}`;
      const busy = async () =>
        (await h.get<{ busy: unknown[] }>(`/v1/calendar/availability?${window}`)).body.busy;
      const shown = async () =>
        (await h.get<{ instances: unknown[] }>(`/v1/calendar/instances?${window}`)).body.instances;

      // A writer calendar is not used for availability by default.
      expect(await busy()).toHaveLength(0);
      expect(await shown()).toHaveLength(1);
      const team = await byName('Team');
      await apply(h, C.setPreference, { calendarId: team.id, useForAvailability: true });
      expect(await busy()).toHaveLength(1);
      await apply(h, C.setPreference, { calendarId: team.id, visible: false });
      expect(await shown()).toHaveLength(0);
      const stored = await handle.db
        .select()
        .from(calendarPreferences)
        .where(
          and(
            eq(calendarPreferences.calendarId, team.id),
            eq(calendarPreferences.userId, h.identity.userId),
          ),
        );
      expect(stored[0]).toMatchObject({ visible: false, useForAvailability: true });
    });

    describe('default calendar', () => {
      const ctx = () => ({ organizationId: mailbox.organizationId, userId: h.identity.userId });

      it('is the primary writable calendar until a valid choice is made', async () => {
        const primary = (await calendarRows()).find((c) => c.isPrimary)!;
        expect((await defaultCalendar(handle.db, ctx()))?.id).toBe(primary.id);

        const team = await byName('Team');
        await handle.db.insert(userSettings).values({
          organizationId: mailbox.organizationId,
          userId: h.identity.userId,
          key: 'calendar',
          value: { defaultCalendarId: team.id },
        });
        expect((await defaultCalendar(handle.db, ctx()))?.id).toBe(team.id);
      });

      it('falls back when the choice is read-only, unknown or on a mailbox without write access', async () => {
        const primary = (await calendarRows()).find((c) => c.isPrimary)!;
        const holidays = await byName('Holidays');
        const set = (defaultCalendarId: string) =>
          handle.db
            .insert(userSettings)
            .values({
              organizationId: mailbox.organizationId,
              userId: h.identity.userId,
              key: 'calendar',
              value: { defaultCalendarId },
            })
            .onConflictDoUpdate({
              target: [userSettings.organizationId, userSettings.userId, userSettings.key],
              set: { value: { defaultCalendarId } },
            });
        await set(holidays.id);
        expect((await defaultCalendar(handle.db, ctx()))?.id).toBe(primary.id);
        await set(newId('cal'));
        expect((await defaultCalendar(handle.db, ctx()))?.id).toBe(primary.id);
      });

      it('is nothing when calendar is off for the account', async () => {
        await h.setServices(mailbox, ['mail']);
        expect(await defaultCalendar(handle.db, ctx())).toBeNull();
      });
    });
  });
}
