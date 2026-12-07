// SPDX-License-Identifier: AGPL-3.0-only

// The calendar schema migration (and mail's `messages.calendar_method`) apply on PGlite and, when
// TEST_DATABASE_URL is set, on Postgres; constraints hold.
import { migrationStatus, type DatabaseHandle } from '@cophrase/db';
import {
  createTestPglite,
  createTestPostgres,
  testPostgresUrl,
  type TestDatabaseOptions,
} from '@cophrase/db/testing';
import { newId } from '@cophrase/ids';
import mailModule from '@cophrase/mail';
import { moduleMigrations } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { calendarMigrations } from '../src/index.ts';

const DRIVERS = [
  { name: 'pglite', enabled: true, create: createTestPglite },
  { name: 'postgres', enabled: testPostgresUrl() !== undefined, create: createTestPostgres },
] satisfies Array<{
  name: string;
  enabled: boolean;
  create: (options?: TestDatabaseOptions) => Promise<DatabaseHandle>;
}>;

const modules = [...moduleMigrations([mailModule]), calendarMigrations];

function rows<T>(result: unknown): T[] {
  return (result as { rows: T[] }).rows;
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar migrations (${driver.name})`, () => {
    let handle: DatabaseHandle;
    const org = newId('org');
    const mailbox = newId('mbx');
    const calendar = newId('cal');

    const exec = (query: ReturnType<typeof sql>) => handle.db.execute(query);
    const fails = async (query: ReturnType<typeof sql>) => {
      const outcome = await exec(query).then(
        () => 'applied',
        () => 'refused',
      );
      expect(outcome).toBe('refused');
    };

    beforeAll(async () => {
      handle = await driver.create({ modules });
      await exec(sql`
        insert into mail.mailboxes (id, organization_id, owner_type, provider, address, capabilities, auth_method)
        values (${mailbox}, ${org}, 'organization', 'gmail', 'me@example.com', '{}'::jsonb, 'oauth')`);
      await exec(sql`
        insert into calendar.calendars (id, organization_id, mailbox_id, provider_calendar_id, name, access_role, is_primary)
        values (${calendar}, ${org}, ${mailbox}, 'primary', 'Me', 'owner', true)`);
    });
    afterAll(async () => {
      await handle?.close();
    });

    it('applies the migrations of mail and calendar', async () => {
      const status = await migrationStatus(handle.db, modules);
      const calendarStatus = status.find((s) => s.id === 'calendar');
      expect(calendarStatus).toMatchObject({ applied: 1, pending: [], changed: [] });
      expect(status.find((s) => s.id === 'mail')?.pending).toEqual([]);
      const tables = rows<{ table_name: string }>(
        await exec(sql`
          select table_name from information_schema.tables
          where table_schema = 'calendar' order by table_name`),
      ).map((r) => r.table_name);
      expect(tables).toEqual([
        'account_states',
        'calendar_preferences',
        'calendars',
        'event_ops',
        'events',
        'invites',
        'reminder_log',
      ]);
    });

    it('indexes series windows and exception originals for window reads', async () => {
      const indexes = rows<{ indexname: string }>(
        await exec(sql`
          select indexname from pg_indexes
          where schemaname = 'calendar' and tablename = 'events' and indexname like '%window%'
          order by indexname`),
      ).map((r) => r.indexname);
      expect(indexes).toEqual([
        'events_date_window_idx',
        'events_original_date_window_idx',
        'events_original_window_idx',
        'events_series_window_idx',
        'events_timed_window_idx',
      ]);
    });

    it('adds messages.calendar_method with its value check', async () => {
      const column = rows<{ data_type: string; is_nullable: string }>(
        await exec(sql`
          select data_type, is_nullable from information_schema.columns
          where table_schema = 'mail' and table_name = 'messages' and column_name = 'calendar_method'`),
      );
      expect(column).toEqual([{ data_type: 'text', is_nullable: 'YES' }]);
      const constraint = rows<{ conname: string }>(
        await exec(
          sql`select conname from pg_constraint where conname = 'messages_calendar_method_check'`,
        ),
      );
      expect(constraint).toHaveLength(1);
    });

    it('stores timed and all-day events and refuses mixed or malformed rows', async () => {
      await exec(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, provider_event_id, start_at, end_at, time_zone, pending_fields)
        values (${newId('cev')}, ${org}, ${mailbox}, ${calendar}, 'single', 'g1',
          '2026-12-07T10:00:00Z', '2026-12-07T11:00:00Z', 'Europe/London', array['summary', 'start'])`);
      await exec(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, provider_event_id, start_date, end_date, recurrence)
        values (${newId('cev')}, ${org}, ${mailbox}, ${calendar}, 'master', 'g2',
          '2026-12-10', '2026-12-11', array['RRULE:FREQ=YEARLY'])`);
      // Both instants and dates.
      await fails(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, start_at, end_at, start_date, end_date)
        values (${newId('cev')}, ${org}, ${mailbox}, ${calendar}, 'single',
          '2026-12-07T10:00:00Z', '2026-12-07T11:00:00Z', '2026-12-07', '2026-12-08')`);
      // Unknown pending field, kind and event type.
      await fails(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, start_date, end_date, pending_fields)
        values (${newId('cev')}, ${org}, ${mailbox}, ${calendar}, 'single', '2026-12-07', '2026-12-08', array['colour'])`);
      await fails(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, start_date, end_date)
        values (${newId('cev')}, ${org}, ${mailbox}, ${calendar}, 'instance', '2026-12-07', '2026-12-08')`);
      await fails(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, event_type, start_date, end_date)
        values (${newId('cev')}, ${org}, ${mailbox}, ${calendar}, 'single', 'task', '2026-12-07', '2026-12-08')`);
      // A provider id is unique per calendar.
      await fails(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, provider_event_id, start_date, end_date)
        values (${newId('cev')}, ${org}, ${mailbox}, ${calendar}, 'single', 'g1', '2026-12-07', '2026-12-08')`);
      // TypeID prefixes are checked.
      await fails(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, start_date, end_date)
        values (${newId('msg')}, ${org}, ${mailbox}, ${calendar}, 'single', '2026-12-07', '2026-12-08')`);
    });

    it('checks ops, preferences, windows and the op sequence', async () => {
      const event = newId('cev');
      await exec(sql`
        insert into calendar.event_ops (id, organization_id, mailbox_id, calendar_id, event_id, seq, command_at, kind, scope, fields, due_at)
        values (${newId('ceo')}, ${org}, ${mailbox}, ${calendar}, ${event}, 1, now(), 'update', 'all', array['summary'], now())`);
      await fails(sql`
        insert into calendar.event_ops (id, organization_id, mailbox_id, calendar_id, event_id, seq, command_at, kind, due_at)
        values (${newId('ceo')}, ${org}, ${mailbox}, ${calendar}, ${event}, 1, now(), 'update', now())`);
      await fails(sql`
        insert into calendar.event_ops (id, organization_id, mailbox_id, calendar_id, event_id, seq, command_at, kind, due_at, step)
        values (${newId('ceo')}, ${org}, ${mailbox}, ${calendar}, ${event}, 2, now(), 'split', now(), 3)`);
      const user = newId('usr');
      await exec(sql`
        insert into calendar.calendar_preferences (user_id, calendar_id, organization_id, color, use_for_availability)
        values (${user}, ${calendar}, ${org}, 'teal', true)`);
      await fails(sql`
        insert into calendar.calendar_preferences (user_id, calendar_id, organization_id, color, use_for_availability)
        values (${newId('usr')}, ${calendar}, ${org}, '#ff0000', true)`);
      await fails(sql`
        update calendar.calendars set window_start = '2027-01-01T00:00:00Z', window_end = '2026-01-01T00:00:00Z'
        where id = ${calendar}`);
      await exec(sql`
        insert into calendar.account_states (mailbox_id, organization_id) values (${mailbox}, ${org})`);
      const [state] = rows<{ last_op_seq: string | number; status: string }>(
        await exec(
          sql`select last_op_seq, status from calendar.account_states where mailbox_id = ${mailbox}`,
        ),
      );
      expect(Number(state?.last_op_seq)).toBe(0);
      expect(state?.status).toBe('idle');
    });

    it('removes calendar rows with their mailbox', async () => {
      const otherMailbox = newId('mbx');
      const otherCalendar = newId('cal');
      await exec(sql`
        insert into mail.mailboxes (id, organization_id, owner_type, provider, address, capabilities, auth_method)
        values (${otherMailbox}, ${org}, 'organization', 'microsoft', 'other@example.com', '{}'::jsonb, 'oauth')`);
      await exec(sql`
        insert into calendar.calendars (id, organization_id, mailbox_id, provider_calendar_id, name, access_role, window_start, window_end)
        values (${otherCalendar}, ${org}, ${otherMailbox}, 'AAMk', 'Calendar', 'owner', '2026-06-01T00:00:00Z', '2027-12-01T00:00:00Z')`);
      await exec(sql`
        insert into calendar.events (id, organization_id, mailbox_id, calendar_id, kind, start_date, end_date)
        values (${newId('cev')}, ${org}, ${otherMailbox}, ${otherCalendar}, 'occurrence', '2026-12-07', '2026-12-08')`);
      await exec(sql`delete from mail.mailboxes where id = ${otherMailbox}`);
      const [left] = rows<{ count: string | number }>(
        await exec(
          sql`select count(*) as count from calendar.events where mailbox_id = ${otherMailbox}`,
        ),
      );
      expect(Number(left?.count)).toBe(0);
    });
  });
}
