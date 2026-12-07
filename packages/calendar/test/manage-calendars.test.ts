// SPDX-License-Identifier: AGPL-3.0-only

// Calendar management (`calendar.calendar.create`, `.rename`, `.delete`) on the Google and Graph
// fakes through the real server and calendar sync: each write reaches the provider, the list
// refreshes at once, delete is refused for the primary calendar and one the user does not own,
// a grant without the full calendar scope is refused (also one narrowed at the provider later),
// and a change made while a sync run is listing still reaches the local list at once.
import { CALENDAR_COMMANDS, CommandResponse } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { mailboxes } from '@cophrase/mail/schema';
import { CalendarScopeError } from '@cophrase/mail-providers/google-calendar';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountStates, calendars } from '../src/schema.ts';
import {
  DRIVERS,
  createCalendarDatabase,
  createHarness,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar management (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;

    beforeAll(async () => {
      handle = await createCalendarDatabase(driver);
    });
    afterAll(async () => {
      await handle?.close();
    });
    beforeEach(async () => {
      h = await createHarness(handle);
    });
    afterEach(async () => {
      await h.close();
    });

    async function managed(provider: 'gmail' | 'microsoft', manage = true) {
      const mailbox = await h.addMailbox(provider);
      const [row] = await handle.db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
      await handle.db
        .update(mailboxes)
        .set({ capabilities: { ...row!.capabilities, calendarManage: manage } })
        .where(eq(mailboxes.id, mailbox.id));
      await h.syncUntilIdle(mailbox);
      return mailbox;
    }

    async function command(type: string, payload: unknown) {
      const response = await h.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: newId('cmd'), type, payload },
      });
      return CommandResponse.parse(response.json()) as {
        status: string;
        result?: Record<string, unknown>;
        error?: { code: string; details?: Record<string, unknown> };
      };
    }

    const live = (mailbox: MailboxFixture) =>
      handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), isNull(calendars.removedAt)));

    async function byProviderId(mailbox: MailboxFixture, providerId: string) {
      return (await live(mailbox)).find((row) => row.providerCalendarId === providerId);
    }

    for (const provider of ['gmail', 'microsoft'] as const) {
      const fake = () => (provider === 'gmail' ? h.google : h.graph);

      it(`creates, renames and deletes a calendar (${provider})`, async () => {
        const mailbox = await managed(provider);
        const created = await command(CALENDAR_COMMANDS.createCalendar, {
          mailboxId: mailbox.id,
          name: 'Projects',
        });
        expect(created.status).toBe('applied');
        const providerId = created.result!.providerCalendarId as string;
        expect(fake().calendarName(providerId)).toBe('Projects');

        await h.syncUntilIdle(mailbox);
        const row = await byProviderId(mailbox, providerId);
        expect(row).toMatchObject({ name: 'Projects', accessRole: 'owner', isPrimary: false });

        const renamed = await command(CALENDAR_COMMANDS.renameCalendar, {
          calendarId: row!.id,
          name: 'Side projects',
        });
        expect(renamed.status).toBe('applied');
        expect(fake().calendarName(providerId)).toBe('Side projects');
        await h.syncUntilIdle(mailbox);
        expect((await byProviderId(mailbox, providerId))?.name).toBe('Side projects');

        const deleted = await command(CALENDAR_COMMANDS.deleteCalendar, { calendarId: row!.id });
        expect(deleted.status).toBe('applied');
        expect(fake().calendarName(providerId)).toBeNull();
        await h.syncUntilIdle(mailbox);
        expect(await byProviderId(mailbox, providerId)).toBeUndefined();
      });

      it(`refuses deleting the primary calendar (${provider})`, async () => {
        const mailbox = await managed(provider);
        const primary = (await live(mailbox)).find((row) => row.isPrimary)!;
        const refused = await command(CALENDAR_COMMANDS.deleteCalendar, {
          calendarId: primary.id,
        });
        expect(refused.error).toMatchObject({
          code: 'forbidden',
          details: { reason: 'read_only' },
        });
        expect(fake().calendarName(primary.providerCalendarId)).not.toBeNull();
      });

      it(`refuses a grant without the full calendar scope (${provider})`, async () => {
        const mailbox = await managed(provider, false);
        const refused = await command(CALENDAR_COMMANDS.createCalendar, {
          mailboxId: mailbox.id,
          name: 'Nope',
        });
        expect(refused.error).toMatchObject({
          code: 'capability_unavailable',
          details: { reason: 'no_write_access' },
        });
      });

      it(`offers the reconnect when the provider refuses the calendar scope (${provider})`, async () => {
        // The capability was stored, then the grant was narrowed at the provider.
        const mailbox = await managed(provider);
        h.hooks.around = (method, _args, call) =>
          method === 'createCalendar'
            ? Promise.reject(new CalendarScopeError('insufficientPermissions'))
            : call();
        const refused = await command(CALENDAR_COMMANDS.createCalendar, {
          mailboxId: mailbox.id,
          name: 'Nope',
        });
        expect(refused.error).toMatchObject({
          code: 'capability_unavailable',
          details: { reason: 'no_write_access' },
        });
      });

      it(`lists again when a calendar is made while a run is listing (${provider})`, async () => {
        const mailbox = await managed(provider);
        // The next run lists; the calendar is made after the provider answered that list.
        await handle.db
          .update(accountStates)
          .set({ listSyncedAt: null })
          .where(eq(accountStates.mailboxId, mailbox.id));
        let providerId: string | undefined;
        h.hooks.afterList = async () => {
          h.hooks.afterList = undefined;
          const created = await command(CALENDAR_COMMANDS.createCalendar, {
            mailboxId: mailbox.id,
            name: 'Made mid-run',
          });
          providerId = created.result!.providerCalendarId as string;
        };
        await h.runSync(mailbox);
        expect(providerId).toBeDefined();
        expect(await byProviderId(mailbox, providerId!)).toBeUndefined();
        // The run applied the older list without taking the request as answered.
        const [state] = await handle.db
          .select()
          .from(accountStates)
          .where(eq(accountStates.mailboxId, mailbox.id));
        expect(state?.listRequestedAt).not.toBeNull();
        expect(state?.listSyncedAt).toBeNull();

        await h.syncUntilIdle(mailbox);
        expect((await byProviderId(mailbox, providerId!))?.name).toBe('Made mid-run');
        const [after] = await handle.db
          .select()
          .from(accountStates)
          .where(eq(accountStates.mailboxId, mailbox.id));
        expect(after?.listRequestedAt).toBeNull();
        expect(after?.listSyncedAt).not.toBeNull();
      });
    }

    it('refuses deleting a calendar the user does not own', async () => {
      const shared = h.google.addCalendar({ name: 'Team', accessRole: 'writer' });
      const mailbox = await managed('gmail');
      const row = await byProviderId(mailbox, shared);
      expect(row).toBeDefined();
      const refused = await command(CALENDAR_COMMANDS.deleteCalendar, { calendarId: row!.id });
      expect(refused.error).toMatchObject({ code: 'forbidden', details: { reason: 'read_only' } });
      expect(h.google.calendarName(shared)).toBe('Team');
    });

    it("refuses another user's account", async () => {
      const other = await createHarness(handle);
      try {
        const theirs = await other.addMailbox('gmail');
        const refused = await command(CALENDAR_COMMANDS.createCalendar, {
          mailboxId: theirs.id,
          name: 'Mine now',
        });
        expect(refused.error).toMatchObject({ code: 'not_found' });
      } finally {
        await other.close();
      }
    });
  });
}
