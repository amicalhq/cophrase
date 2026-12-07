// SPDX-License-Identifier: AGPL-3.0-only

// Turning calendar off, a calendar disappearing and a mailbox removal.
//
// - Services hook (linking's `onServicesChanged`, inside the mail transaction, isolated in a
//   savepoint by composition): only ensures a `calendar.sync` job. It takes no calendar lock:
//   the mail transaction already holds the organization's change-log lock (its `mailbox`
//   change), which every calendar writer takes last, so locking calendar rows here could
//   deadlock with a sync batch or a command. The job then sees calendar off and calls
//   `requestPurge` in its own transaction (purge requested under the account lock, queued ops
//   cancelled, clients told the calendars are gone) and deletes the rows in chunks. Sync batches
//   stop as soon as the services change commits (the gate reads `services`); one that committed
//   in between is deleted by the purge, which runs later. Reads skip the account at once.
//   Calendar on → the job syncs; if a purge is still running it finishes first, then the account
//   syncs from scratch.
// - Mailbox removal (mail's purge hook, before the mailbox row goes): the same request, then the
//   rows in chunks, then the account row.
// - A calendar missing from the provider's list is marked removed (calendars.ts) and purged by
//   the sync job the same way, one calendar at a time.
// In-flight ops run to completion: rows they target wait for them (bounded, see account.ts).
import { writeBatch, type Database, type Transaction } from '@cophrase/db';
import {
  CALENDAR_JOBS,
  ensureKeyedJobTx,
  type MailboxPurgeContext,
  type ServicesChange,
} from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { newChangeBuffer } from '../reconcile.ts';
import { accountStates, calendars } from '../schema.ts';
import {
  ensureAccountState,
  holdAccount,
  purgeRows,
  requestPurge,
  type MailboxRef,
  type PurgeOutcome,
} from './account.ts';

/**
 * The calendar side of a services change (runs in the mail transaction, after mail appended its
 * changes): the sync job acts next, purging or (after any purge) syncing. No calendar locks here.
 */
export async function onServicesChanged(tx: Transaction, change: ServicesChange): Promise<void> {
  const had = change.before.includes('calendar');
  const has = change.after.includes('calendar');
  if (had === has) return;
  const mailbox: MailboxRef = change.mailbox;
  await ensureKeyedJobTx(
    tx,
    CALENDAR_JOBS.sync,
    { field: 'mailboxId', value: mailbox.id },
    mailbox.organizationId,
    // A run in progress may already be past its services check: queue the next one beside it.
    { besideRunning: true },
  );
}

/**
 * Calendar is off for the mailbox: requests the purge in its own transaction when any calendar
 * row is left (or returns the request already made). Null when nothing is left to purge.
 */
export async function requestPurgeWhenOff(
  db: Database,
  mailbox: MailboxRef,
  notify: (organizationId: MailboxRef['organizationId'], seq: string) => void,
): Promise<Date | null> {
  const out = await writeBatch(
    db,
    async (tx) => {
      const [state] = await tx
        .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id));
      if (state?.purgeRequestedAt) return { at: state.purgeRequestedAt, seq: undefined };
      const [calendar] = await tx
        .select({ id: calendars.id })
        .from(calendars)
        .where(eq(calendars.mailboxId, mailbox.id))
        .limit(1);
      if (!state && !calendar) return null;
      // Re-checked under the account lock (and the mailbox row `for key share`, which a services
      // change's `for update` waits for): calendar turned on again since the job loaded the
      // mailbox must not be purged.
      await ensureAccountState(tx, mailbox);
      await tx
        .select({ mailboxId: accountStates.mailboxId })
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id))
        .for('update');
      const [row] = await tx
        .select({ status: mailboxes.status, services: mailboxes.services })
        .from(mailboxes)
        .where(eq(mailboxes.id, mailbox.id))
        .for('key share');
      if (!row || row.status === 'removing' || row.services.includes('calendar')) return null;
      const changes = newChangeBuffer(mailbox.organizationId);
      await requestPurge(tx, mailbox, changes);
      const [after] = await tx
        .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id));
      return { at: after!.purgeRequestedAt!, seq: (await changes.flush(tx)).at(-1) };
    },
    { label: 'calendar.purge.request' },
  );
  if (out?.seq) notify(mailbox.organizationId, out.seq);
  return out?.at ?? null;
}

export interface PurgeRunOptions {
  batchSize: number;
  late: () => boolean;
  now: () => number;
}

/**
 * The sync job's purge after calendar was turned off. When every row is gone and calendar is on
 * again (and the request is still the one this run started from), the request is cleared so the
 * account syncs from scratch. Returns `done` when nothing is left to purge.
 */
export async function purgeAccount(
  db: Database,
  mailbox: MailboxRef,
  requestedAt: Date,
  options: PurgeRunOptions,
): Promise<PurgeOutcome> {
  const outcome = await purgeRows(db, { mailboxId: mailbox.id }, options, async (tx) => {
    const [state] = await tx
      .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
      .from(accountStates)
      .where(eq(accountStates.mailboxId, mailbox.id))
      .for('share');
    return state?.purgeRequestedAt?.getTime() === requestedAt.getTime();
  });
  if (outcome !== 'done') return outcome;
  await writeBatch(
    db,
    async (tx) => {
      const [state] = await tx
        .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id))
        .for('update');
      // A newer request (off again meanwhile) keeps its own purge.
      if (state?.purgeRequestedAt?.getTime() !== requestedAt.getTime()) return;
      const [row] = await tx
        .select({ status: mailboxes.status, services: mailboxes.services })
        .from(mailboxes)
        .where(eq(mailboxes.id, mailbox.id));
      if (!row || row.status === 'removing') return;
      if (!row.services.includes('calendar')) {
        // Calendar stays off: nothing left to purge or sync (no account row stops sync writes
        // too); turning it on again creates a fresh one.
        await tx.delete(accountStates).where(eq(accountStates.mailboxId, mailbox.id));
        return;
      }
      await tx
        .update(accountStates)
        .set({
          purgeRequestedAt: null,
          listSyncedAt: null,
          errorCode: null,
          status: 'idle',
          revision: sql`${accountStates.revision} + 1`,
          updatedAt: sql`now()`,
        })
        .where(eq(accountStates.mailboxId, mailbox.id));
    },
    { label: 'calendar.purge.done' },
  );
  return 'done';
}

/** Purges the rows of calendars removed from the provider's list, one at a time. */
export async function purgeRemovedCalendars(
  db: Database,
  mailbox: MailboxRef,
  options: PurgeRunOptions,
): Promise<PurgeOutcome> {
  const removed = await db
    .select({ id: calendars.id })
    .from(calendars)
    .where(and(eq(calendars.mailboxId, mailbox.id), isNotNull(calendars.removedAt)));
  let result: PurgeOutcome = 'done';
  for (const { id } of removed) {
    const outcome = await purgeRows(
      db,
      { mailboxId: mailbox.id, calendarId: id },
      options,
      async (tx) => {
        await holdAccount(tx, mailbox.id);
        const [row] = await tx
          .select({ removedAt: calendars.removedAt })
          .from(calendars)
          .where(eq(calendars.id, id))
          .for('update');
        // Back in the list meanwhile: kept.
        return row?.removedAt != null;
      },
    );
    if (outcome === 'late') return 'late';
    if (outcome === 'waiting') result = 'waiting';
  }
  return result;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Mail's purge hook: deletes a removing mailbox's calendar rows in chunks before the mailbox
 * row goes. Resolves false when out of time or waiting for an op in flight (mail calls it again).
 */
export function calendarPurgeHook(
  options: { waitMs?: number; now?: () => number } = {},
): (context: MailboxPurgeContext) => Promise<boolean> {
  const now = options.now ?? Date.now;
  return async (context) => {
    const mailbox = context.mailbox;
    const [state] = await context.db
      .select({ mailboxId: accountStates.mailboxId })
      .from(accountStates)
      .where(eq(accountStates.mailboxId, mailbox.id));
    const [calendar] = await context.db
      .select({ id: calendars.id })
      .from(calendars)
      .where(eq(calendars.mailboxId, mailbox.id))
      .limit(1);
    if (!state && !calendar) return true;
    await writeBatch(
      context.db,
      async (tx) => {
        const changes = newChangeBuffer(mailbox.organizationId);
        await requestPurge(tx, mailbox, changes);
        await changes.flush(tx);
      },
      { label: 'calendar.purge.request' },
    );
    const outcome = await purgeRows(
      context.db,
      { mailboxId: mailbox.id },
      { batchSize: context.batchSize, late: () => context.late(), now },
      () => Promise.resolve(true),
    );
    if (outcome === 'waiting') {
      // An op is still in flight: let mail call again shortly instead of spinning.
      await sleep(options.waitMs ?? 1000);
      return false;
    }
    if (outcome === 'late') return false;
    await context.db.delete(accountStates).where(eq(accountStates.mailboxId, mailbox.id));
    return true;
  };
}
