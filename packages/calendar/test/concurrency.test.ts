// SPDX-License-Identifier: AGPL-3.0-only

// Concurrency of the sync paths: a page in flight while calendar is turned off or the mailbox
// is removed writes nothing; a command that makes a field pending mid-round keeps its row
// through the sweep; a create that lands mid-round survives the re-checked sweep; and, on
// Postgres, the real lock order: the account gate against the services hook, and the
// reconciler against a command holding the event row.
import type { DatabaseHandle } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import { purgeMailbox, setMailboxStatus } from '@cophrase/mail';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { newChangeBuffer, applyProviderBatch } from '../src/reconcile.ts';
import { accountStates, calendars, events } from '../src/schema.ts';
import { CalendarStopped, holdAccount } from '../src/sync/account.ts';
import {
  DRIVERS,
  FIXED_NOW,
  createCalendarDatabase,
  createHarness,
  deferred,
  type Harness,
  type MailboxFixture,
} from './helpers.ts';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`calendar sync concurrency (${driver.name})`, () => {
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
      h = await createHarness(handle, { google: { pageSize: 2 } });
      mailbox = await h.addMailbox('gmail');
    });
    afterEach(async () => {
      await h.close();
    });

    const eventRows = () => handle.db.select().from(events).where(eq(events.mailboxId, mailbox.id));
    const add = (summary: string, offsetDays: number) =>
      h.google.addEvent(h.google.address, {
        summary,
        start: { dateTime: iso(FIXED_NOW + offsetDays * DAY), timeZone: 'UTC' },
        end: { dateTime: iso(FIXED_NOW + offsetDays * DAY + 3_600_000), timeZone: 'UTC' },
      });

    it('a page in flight while calendar is turned off writes nothing', async () => {
      await h.syncUntilIdle(mailbox); // Calendars listed.
      for (let i = 0; i < 3; i += 1) add(`E${i}`, i + 1);
      h.hooks.afterSync = async () => {
        h.hooks.afterSync = undefined;
        // The provider answered; before the page is written, calendar goes off.
        await h.setServices(mailbox, ['mail']);
      };
      await h.runSync(mailbox);
      expect(await eventRows()).toEqual([]);
      await h.runSync(mailbox); // The purge.
      expect(await eventRows()).toEqual([]);
      expect(
        await handle.db.select().from(calendars).where(eq(calendars.mailboxId, mailbox.id)),
      ).toEqual([]);
    });

    it('a page in flight while the mailbox is removed writes nothing after the purge', async () => {
      await h.syncUntilIdle(mailbox);
      for (let i = 0; i < 3; i += 1) add(`E${i}`, i + 1);
      h.hooks.afterSync = async () => {
        h.hooks.afterSync = undefined;
        await handle.db.transaction((tx) => setMailboxStatus(tx, mailbox, 'removing'));
        expect(await purgeMailbox(handle.db, mailbox.id, { credentials: h.credentials })).toBe(
          true,
        );
      };
      await h.runSync(mailbox);
      expect(await eventRows()).toEqual([]);
      expect(
        await handle.db.select().from(accountStates).where(eq(accountStates.mailboxId, mailbox.id)),
      ).toEqual([]);
    });

    it('a field made pending mid-round keeps its row through the sweep', async () => {
      const ids = Array.from({ length: 5 }, (_, i) => add(`E${i}`, i + 1));
      await h.syncUntilIdle(mailbox);
      const target = ids[4]!; // Listed on the round's last page, so unseen once deleted.
      h.google.deleteEvent(h.google.address, target);
      h.google.expireSyncTokens();
      let marked = false;
      h.hooks.afterSync = async (_calendar, cursor) => {
        if (marked || cursor !== null) return;
        marked = true;
        // A command (write-back) makes a field pending while the round runs.
        await handle.db
          .update(events)
          .set({ pendingFields: ['summary'], summary: 'Edited' })
          .where(and(eq(events.mailboxId, mailbox.id), eq(events.providerEventId, target)));
      };
      await h.syncUntilIdle(mailbox);
      h.hooks.afterSync = undefined;
      expect(marked).toBe(true);
      const [row] = await eventRows().then((rows) =>
        rows.filter((r) => r.providerEventId === target),
      );
      expect(row?.summary).toBe('Edited');
    });

    it('a create that lands mid-round survives the re-checked sweep', async () => {
      Array.from({ length: 4 }, (_, i) => add(`E${i}`, i + 1));
      await h.syncUntilIdle(mailbox);
      const [cal] = await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.isPrimary, true)));
      h.google.expireSyncTokens();
      let created: string | null = null;
      h.hooks.afterSync = async (_calendar, cursor) => {
        if (created || cursor !== null) return;
        // Write-back's create completes after the listing began: its row is linked, nothing pending.
        created = add('Created', 9);
        await handle.db.insert(events).values({
          id: newId('cev'),
          organizationId: mailbox.organizationId,
          mailboxId: mailbox.id,
          calendarId: cal!.id,
          kind: 'single',
          providerEventId: created,
          summary: 'Created',
          startAt: new Date(FIXED_NOW + 9 * DAY),
          endAt: new Date(FIXED_NOW + 9 * DAY + 3_600_000),
          revision: 1,
        });
      };
      await h.syncUntilIdle(mailbox);
      h.hooks.afterSync = undefined;
      expect((await eventRows()).filter((r) => r.providerEventId === created)).toHaveLength(1);
    });
  });
}

const postgres = DRIVERS.find((driver) => driver.name === 'postgres')!;

describe.skipIf(!postgres.enabled)('calendar lock order (postgres)', () => {
  let handle: DatabaseHandle;
  let h: Harness;
  let mailbox: MailboxFixture;

  beforeAll(async () => {
    handle = await createCalendarDatabase(postgres);
  });
  afterAll(async () => {
    await handle?.close();
  });
  beforeEach(async () => {
    h = await createHarness(handle);
    mailbox = await h.addMailbox('gmail');
    h.google.addEvent(h.google.address, {
      summary: 'Seed',
      start: { dateTime: iso(FIXED_NOW + DAY), timeZone: 'UTC' },
      end: { dateTime: iso(FIXED_NOW + DAY + 3_600_000), timeZone: 'UTC' },
    });
    await h.syncUntilIdle(mailbox);
  });
  afterEach(async () => {
    await h.close();
  });

  const primary = async () =>
    (
      await handle.db
        .select()
        .from(calendars)
        .where(and(eq(calendars.mailboxId, mailbox.id), eq(calendars.isPrimary, true)))
    )[0]!;

  it('turning calendar off never waits on a sync batch (no deadlock), and the purge removes its rows', async () => {
    const cal = await primary();
    const release = deferred();
    const holding = deferred();
    // A sync batch: the gate held, a row written, its change appended last (the change-log
    // lock, which the services transaction already holds once mail appended its own change).
    const batch = handle.db.transaction(async (tx) => {
      await holdAccount(tx, mailbox.id);
      holding.resolve();
      await release.promise;
      const id = newId('cev');
      await tx.insert(events).values({
        id,
        organizationId: mailbox.organizationId,
        mailboxId: mailbox.id,
        calendarId: cal.id,
        kind: 'single',
        providerEventId: 'late-row',
        summary: 'Late',
        startAt: new Date(FIXED_NOW),
        endAt: new Date(FIXED_NOW + 3_600_000),
      });
      const changes = newChangeBuffer(mailbox.organizationId);
      changes.push({
        scopeType: 'mailbox',
        scopeId: mailbox.id,
        entity: 'calendar_event',
        entityId: id,
        op: 'upsert',
        revision: 1,
        data: {},
      });
      await changes.flush(tx);
    });
    await holding.promise;
    // The services transaction (mailbox lock, its change appended, the hook) completes while
    // the batch holds the gate: the hook takes no calendar lock.
    await h.setServices(mailbox, ['mail']);
    // The batch, which passed the gate before the change, writes and commits.
    release.resolve();
    await batch;
    // The job requests the purge afterwards and removes the batch's row too.
    await h.runSync(mailbox);
    expect(await handle.db.select().from(events).where(eq(events.mailboxId, mailbox.id))).toEqual(
      [],
    );
  });

  it('a sync batch waits for a purge request in progress, then stops', async () => {
    const release = deferred();
    const holding = deferred();
    const change = handle.db.transaction(async (tx) => {
      // A purge request (requestPurge) in progress: the account row locked, not committed yet.
      await tx
        .update(accountStates)
        .set({ purgeRequestedAt: sql`now()` })
        .where(eq(accountStates.mailboxId, mailbox.id));
      holding.resolve();
      await release.promise;
    });
    await holding.promise;
    let outcome: unknown = null;
    const batch = handle.db
      .transaction((tx) => holdAccount(tx, mailbox.id))
      .then(
        () => 'wrote',
        (error: unknown) => error,
      )
      .then((value) => {
        outcome = value;
      });
    await sleep(300);
    expect(outcome).toBeNull();
    release.resolve();
    await change;
    await batch;
    expect(outcome).toBeInstanceOf(CalendarStopped);
  });

  it('the reconciler waits for a command holding the event row and keeps its pending field', async () => {
    const cal = await primary();
    const [row] = await handle.db.select().from(events).where(eq(events.mailboxId, mailbox.id));
    const release = deferred();
    const holding = deferred();
    const command = handle.db.transaction(async (tx) => {
      await tx.select().from(events).where(eq(events.id, row!.id)).for('update');
      await tx
        .update(events)
        .set({ pendingFields: ['summary'], summary: 'Mine' })
        .where(eq(events.id, row!.id));
      holding.resolve();
      await release.promise;
    });
    await holding.promise;
    const provider = (await (
      await import('@cophrase/mail-providers/google-calendar')
    )
      .createGoogleCalendarAdapter({
        credentials: { kind: 'oauth', getAccessToken: () => Promise.resolve('t') },
        fetch: h.google.fetch,
      })
      .getEvent({
        calendarProviderId: cal.providerCalendarId,
        providerId: row!.providerEventId!,
      }))!;
    const sync = handle.db.transaction(async (tx) => {
      await holdAccount(tx, mailbox.id);
      const [locked] = await tx
        .select()
        .from(calendars)
        .where(eq(calendars.id, cal.id))
        .for('update');
      await applyProviderBatch(
        tx,
        locked!,
        [{ ...provider, summary: 'Provider', location: 'Room 1' }],
        [],
        { syncRound: locked!.syncRound, changes: newChangeBuffer(mailbox.organizationId) },
      );
    });
    await sleep(300);
    release.resolve();
    await command;
    await sync;
    const [after] = await handle.db.select().from(events).where(eq(events.id, row!.id));
    expect(after?.summary).toBe('Mine');
    expect(after?.location).toBe('Room 1');
  });
});
