// SPDX-License-Identifier: AGPL-3.0-only

// An IMAP mailbox with a CalDAV calendar (iCloud), through the calendar module against the fake
// CalDAV server: the first sync lists calendars and events, polls apply only what changed (an
// override another client reverted and a deleted series take their stored members along), our
// own create is written as a resource named after it and its echo links to the local row, and a
// refused calendar login stops only the calendar.
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { createMailbox } from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountStates, calendars, events } from '../src/schema.ts';
import { FakeCalDav } from './caldav-fake.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';
import { apply, C, flush } from './writeback-helpers.ts';

const DAY = 86_400_000;
const address = 'me@icloud.test';
const login = { username: 'apple-account@example.test', password: 'abcd-efgh-ijkl-mnop', address };
const iso = (ms: number) => new Date(ms).toISOString();
const stamp = (ms: number) =>
  iso(ms)
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

function seriesIcs(withOverride: boolean): string {
  const start = FIXED_NOW + DAY;
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:series-1',
    `DTSTAMP:${stamp(FIXED_NOW)}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(start + 3_600_000)}`,
    'RRULE:FREQ=DAILY;COUNT=5',
    'SUMMARY:Standup',
    'END:VEVENT',
    ...(withOverride
      ? [
          'BEGIN:VEVENT',
          'UID:series-1',
          `DTSTAMP:${stamp(FIXED_NOW)}`,
          `RECURRENCE-ID:${stamp(start + DAY)}`,
          `DTSTART:${stamp(start + DAY + 7_200_000)}`,
          `DTEND:${stamp(start + DAY + 10_800_000)}`,
          'SUMMARY:Standup (late)',
          'END:VEVENT',
        ]
      : []),
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`CalDAV calendar sync (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let fake: FakeCalDav;
    let h: Harness;
    let mailbox: MailboxFixture;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
      fake = new FakeCalDav({ ...login });
      await fake.start();
    });
    afterAll(async () => {
      await fake?.stop();
      await handle?.close();
    });
    beforeEach(async () => {
      fake.reset();
      h = await createHarness(handle, {
        calendar: { adapters: { caldav: { allowHttp: true } }, writeback: { random: () => 0.5 } },
        mailSync: {
          calendarBuckets: {
            gmail: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
            caldav: { capacity: 1_000_000, refillPerSecond: 1_000_000 },
          },
        },
      });
      const id = await handle.db.transaction((tx) =>
        createMailbox(tx, {
          organizationId: h.identity.organizationId,
          ownerUserId: h.identity.userId,
          provider: 'imap',
          address,
          capabilities: {
            multiLabel: false,
            categories: false,
            folders: true,
            serverSearch: true,
            write: true,
            calendar: { read: true, write: true, conference: null, sendUpdatesChoice: false },
          },
          services: ['mail', 'calendar'],
          authMethod: 'password',
          status: 'ready',
          providerConfig: {
            imap: { host: 'imap.mail.me.com', port: 993, security: 'tls' },
            username: 'me',
            caldav: { url: fake.url, username: login.username },
          },
        }),
      );
      h.credentials.current.set(id, {
        kind: 'password',
        username: 'me',
        password: login.password,
        imap: { host: 'imap.mail.me.com', port: 993, security: 'tls' },
      });
      mailbox = { id, organizationId: h.identity.organizationId };
    });
    afterEach(async () => {
      await h.close();
    });

    const rows = () =>
      handle.db
        .select()
        .from(events)
        .where(eq(events.mailboxId, mailbox.id))
        .orderBy(events.providerEventId);
    const home = () => fake.calendarUrl('home');

    it('syncs calendars and events, then polls only what changed', async () => {
      fake.putRaw(home(), 'series-1.ics', seriesIcs(true));
      fake.putRaw(
        home(),
        'lunch.ics',
        `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:lunch\r\nDTSTAMP:${stamp(FIXED_NOW)}\r\nDTSTART:${stamp(FIXED_NOW + 2 * DAY)}\r\nDTEND:${stamp(FIXED_NOW + 2 * DAY + 3_600_000)}\r\nSUMMARY:Lunch\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
      );
      await h.syncUntilIdle(mailbox);
      const [calendar] = await handle.db
        .select()
        .from(calendars)
        .where(eq(calendars.mailboxId, mailbox.id));
      expect(calendar).toMatchObject({
        name: 'Home',
        isPrimary: true,
        providerCalendarId: home(),
        status: 'ready',
      });
      expect((await rows()).map((r) => [r.providerEventId, r.kind, r.summary])).toEqual([
        ['lunch.ics', 'single', 'Lunch'],
        ['series-1.ics', 'master', 'Standup'],
        [`series-1.ics#${iso(FIXED_NOW + 2 * DAY)}`, 'exception', 'Standup (late)'],
      ]);

      // Read model: the series expanded locally with its override laid over.
      const response = await h.get<{
        instances: Array<{ summary: string; start: { instant?: string } }>;
      }>(`/v1/calendar/instances?from=${iso(FIXED_NOW)}&to=${iso(FIXED_NOW + 7 * DAY)}`);
      expect(response.status).toBe(200);
      const standups = response.body.instances.filter((i) => i.summary.startsWith('Standup'));
      expect(standups).toHaveLength(5);
      expect(standups.find((i) => i.summary === 'Standup (late)')?.start.instant).toBe(
        iso(FIXED_NOW + 2 * DAY + 7_200_000),
      );

      // Another client reverts the override and deletes lunch; a poll applies only that.
      fake.putRaw(home(), 'series-1.ics', seriesIcs(false));
      await fake.driver().deleteEvent(home(), 'lunch.ics');
      h.clock.now += 3 * 60_000;
      await h.syncUntilIdle(mailbox);
      expect((await rows()).map((r) => r.providerEventId)).toEqual(['series-1.ics']);

      // A quiet poll is one sync-collection request.
      fake.requests.length = 0;
      h.clock.now += 3 * 60_000;
      await h.runSync(mailbox);
      expect(fake.requests.filter((m) => m !== 'PROPFIND')).toEqual(['REPORT']);

      // Deleting the series takes its rows along.
      fake.putRaw(home(), 'series-1.ics', seriesIcs(true));
      h.clock.now += 3 * 60_000;
      await h.syncUntilIdle(mailbox);
      expect(await rows()).toHaveLength(2);
      await fake.driver().deleteEvent(home(), 'series-1.ics');
      h.clock.now += 3 * 60_000;
      await h.syncUntilIdle(mailbox);
      expect(await rows()).toEqual([]);
    });

    it('writes our own create as a resource named after it and links its echo', async () => {
      await h.syncUntilIdle(mailbox);
      const [calendar] = await handle.db
        .select()
        .from(calendars)
        .where(eq(calendars.mailboxId, mailbox.id));
      const created = await apply<{ eventId: string }>(h, C.createEvent, {
        id: newId('cev'),
        calendarId: calendar!.id,
        fields: {
          summary: 'Focus',
          start: { instant: iso(FIXED_NOW + DAY), timeZone: 'Europe/Berlin' },
          end: { instant: iso(FIXED_NOW + DAY + 3_600_000), timeZone: 'Europe/Berlin' },
        },
      });
      await flush(h, mailbox);
      const [row] = await rows();
      expect(row).toMatchObject({ id: created.eventId, summary: 'Focus', pendingFields: [] });
      expect(row!.providerEventId).toMatch(/^[0-9a-v]{26}\.ics$/);
      const raw = fake.rawOf(home(), row!.providerEventId!)!;
      expect(raw).toContain('SUMMARY:Focus');
      expect(raw).toContain('DTSTART;TZID=Europe/Berlin:');
      h.clock.now += 3 * 60_000;
      await h.syncUntilIdle(mailbox);
      expect((await rows()).map((r) => r.id)).toEqual([created.eventId]);
    });

    it('stops only the calendar when the CalDAV server refuses the login', async () => {
      await h.syncUntilIdle(mailbox);
      fake.options.password = 'revoked';
      h.clock.now += 3 * 60_000;
      await h.runSync(mailbox);
      const [state] = await handle.db
        .select()
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id));
      expect(state).toMatchObject({ status: 'error', errorCode: 'auth_failed' });
      const [box] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
      expect(box).toMatchObject({ status: 'ready', services: ['mail', 'calendar'] });
      expect(h.credentials.invalid.has(mailbox.id)).toBe(false);
      const due: unknown = await handle.db.execute(
        sql`select run_at from public.jobs where kind = 'calendar.sync' and status = 'queued'
          and payload->>'mailboxId' = ${mailbox.id}`,
      );
      const runAt = new Date(
        (due as { rows: Array<{ run_at: string }> }).rows[0]!.run_at,
      ).getTime();
      expect(runAt - h.clock.now).toBe(30 * 60_000);
      fake.options.password = login.password;
      h.clock.now += 31 * 60_000;
      await h.runSync(mailbox);
      const [after] = await handle.db
        .select()
        .from(accountStates)
        .where(and(eq(accountStates.mailboxId, mailbox.id)));
      expect(after).toMatchObject({ status: 'idle', errorCode: null });
    });
  });
}
