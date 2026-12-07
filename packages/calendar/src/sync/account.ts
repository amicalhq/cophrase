// SPDX-License-Identifier: AGPL-3.0-only

// A mailbox's calendar account state and the gate every calendar sync write passes.
//
// Turning calendar off (services hook), a mailbox removal (purge hook) and a scope refusal set
// `account_states.purge_requested_at` under the row's lock. Every sync write transaction first
// takes the same row `for share` and refuses to write when a purge is requested, so a sync batch
// either commits before the purge was requested (and the purge then sees and deletes its rows)
// or sees the request and writes nothing. Calendar rows are deleted later, in small chunks, by
// the `calendar.sync` job (calendar off) or the mail purge hook (mailbox removal).
//
// Lock order (every writer): calendar.account_states → calendar.calendars → calendar.events (by
// ascending id) → calendar.event_ops → the change log. The services hook runs inside the mail
// transaction that already holds the mailbox row.
import { organizationScope } from '@cophrase/db';
import type { Executor, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ChangeBuffer } from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { ENTITY } from '../entities.ts';
import { accountStates, calendars, eventOps, events } from '../schema.ts';

export interface MailboxRef {
  id: Id<'mbx'>;
  organizationId: Id<'org'>;
}

/** The account's calendar work must stop: calendar off, purge requested or mailbox removing. */
export class CalendarStopped extends Error {
  constructor(reason: string) {
    super(`Calendar sync stopped: ${reason}`);
    this.name = 'CalendarStopped';
  }
}

/** Creates the account row when missing (sync start). */
export async function ensureAccountState(db: Executor, mailbox: MailboxRef): Promise<void> {
  await db
    .insert(accountStates)
    .values(organizationScope(mailbox.organizationId).values({ mailboxId: mailbox.id }))
    .onConflictDoNothing();
}

export async function accountState(db: Executor, mailboxId: Id<'mbx'>) {
  const [row] = await db.select().from(accountStates).where(eq(accountStates.mailboxId, mailboxId));
  return row;
}

/**
 * The gate of a sync write transaction: holds the account row `for share` (a purge request
 * waits for this transaction, and this transaction sees a committed request) and checks the
 * mailbox still has calendar on. Throws `CalendarStopped` otherwise.
 */
export async function holdAccount(tx: Transaction, mailboxId: Id<'mbx'>): Promise<void> {
  const [state] = await tx
    .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
    .from(accountStates)
    .where(eq(accountStates.mailboxId, mailboxId))
    .for('share');
  if (!state) throw new CalendarStopped('no account state');
  if (state.purgeRequestedAt) throw new CalendarStopped('purge requested');
  const [mailbox] = await tx
    .select({ status: mailboxes.status, services: mailboxes.services })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId));
  if (!mailbox || mailbox.status === 'removing') throw new CalendarStopped('mailbox removing');
  if (!mailbox.services.includes('calendar')) throw new CalendarStopped('calendar off');
}

/**
 * Requests the purge of a mailbox's calendar rows (calendar off, mailbox removal): sets
 * `purge_requested_at` under the account row lock, cancels queued ops and tells clients the
 * calendars are gone. Returns false when a purge was already requested.
 */
export async function requestPurge(
  tx: Transaction,
  mailbox: MailboxRef,
  changes: ChangeBuffer,
): Promise<boolean> {
  await ensureAccountState(tx, mailbox);
  const [current] = await tx
    .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
    .from(accountStates)
    .where(eq(accountStates.mailboxId, mailbox.id))
    .for('update');
  const first = !current?.purgeRequestedAt;
  if (first) {
    await tx
      .update(accountStates)
      .set({
        purgeRequestedAt: sql`now()`,
        status: 'idle',
        revision: sql`${accountStates.revision} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(accountStates.mailboxId, mailbox.id));
  }
  await cancelQueuedOps(tx, { mailboxId: mailbox.id });
  // Clients drop the calendars (and with them their events); snapshot readers skip them now.
  // Announced once: a retried request (the purge hook runs again) adds no duplicate deletes.
  if (!first) return false;
  const live = await tx
    .select({ id: calendars.id, revision: calendars.revision })
    .from(calendars)
    .where(and(eq(calendars.mailboxId, mailbox.id), isNull(calendars.removedAt)));
  for (const calendar of live) {
    changes.push({
      scopeType: 'mailbox',
      scopeId: mailbox.id,
      entity: ENTITY.calendar,
      entityId: calendar.id,
      op: 'delete',
      revision: calendar.revision + 1,
    });
  }
  return first;
}

/**
 * Cancels queued ops (of a mailbox, or of one calendar) and clears the pending fields they
 * leave without an op; in-flight ops run to completion and keep their fields pending.
 */
export async function cancelQueuedOps(
  tx: Transaction,
  target: { mailboxId: Id<'mbx'>; calendarId?: Id<'cal'> },
): Promise<number> {
  const scope = and(
    eq(eventOps.mailboxId, target.mailboxId),
    target.calendarId ? eq(eventOps.calendarId, target.calendarId) : undefined,
    eq(eventOps.state, 'queued'),
  );
  const targeted = await tx
    .selectDistinct({ eventId: eventOps.eventId })
    .from(eventOps)
    .where(scope);
  if (targeted.length === 0) return 0;
  const eventIds = targeted.map((row) => row.eventId);
  // Lock order: events before event_ops.
  await tx
    .select({ id: events.id })
    .from(events)
    .where(inArray(events.id, eventIds))
    .orderBy(asc(events.id))
    .for('update');
  const deleted = await tx.delete(eventOps).where(scope).returning({ id: eventOps.id });
  await recomputePendingFields(tx, eventIds);
  return deleted.length;
}

/** `pending_fields` = the fields of the ops still targeting each event (the invariant). */
export async function recomputePendingFields(
  tx: Transaction,
  eventIds: readonly Id<'cev'>[],
): Promise<void> {
  if (eventIds.length === 0) return;
  await tx
    .update(events)
    .set({
      pendingFields: sql`coalesce((select array_agg(distinct u.f order by u.f) from ${eventOps} o
        cross join lateral unnest(o.fields) as u(f) where o.event_id = ${events.id}), '{}'::text[])`,
    })
    .where(inArray(events.id, [...eventIds]));
}

/** Ops in flight longer than this no longer hold up a purge (their job is gone). */
export const IN_FLIGHT_WAIT_MS = 10 * 60_000;

export interface PurgeChunkOptions {
  batchSize: number;
  late: () => boolean;
  now: () => number;
}

export type PurgeOutcome = 'done' | 'late' | 'waiting';

/**
 * Deletes a removed calendar's rows (or every calendar row of a mailbox when `calendarId` is
 * omitted) in chunks. Rows targeted by an op in flight wait for it (up to `IN_FLIGHT_WAIT_MS`),
 * so its completion still finds them; queued ops are cancelled again each chunk (a retried op
 * may have gone back to the queue).
 */
export async function purgeRows(
  db: { transaction: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T> },
  target: { mailboxId: Id<'mbx'>; calendarId?: Id<'cal'> },
  options: PurgeChunkOptions,
  guard: (tx: Transaction) => Promise<boolean>,
): Promise<PurgeOutcome> {
  const scopeEvents = and(
    eq(events.mailboxId, target.mailboxId),
    target.calendarId ? eq(events.calendarId, target.calendarId) : undefined,
  );
  for (;;) {
    if (options.late()) return 'late';
    // The database clock, as the write-back job stamps `updated_at` with it (app clock skew
    // never shortens or stretches the wait).
    const cutoff = sql`now() - ${IN_FLIGHT_WAIT_MS} * interval '1 millisecond'`;
    const outcome = await db.transaction(
      async (tx): Promise<'more' | 'empty' | 'waiting' | 'stop'> => {
        if (!(await guard(tx))) return 'stop';
        await cancelQueuedOps(tx, target);
        const holding = sql`exists (select 1 from ${eventOps} o where o.event_id = ${events.id}
        and o.state = 'in_flight' and o.updated_at > ${cutoff})`;
        const ids = await tx
          .select({ id: events.id })
          .from(events)
          .where(and(scopeEvents, sql`not ${holding}`))
          .orderBy(asc(events.id))
          .limit(options.batchSize);
        if (ids.length > 0) {
          await tx
            .select({ id: events.id })
            .from(events)
            .where(
              inArray(
                events.id,
                ids.map((row) => row.id),
              ),
            )
            .orderBy(asc(events.id))
            .for('update');
          await tx.delete(events).where(
            and(
              inArray(
                events.id,
                ids.map((row) => row.id),
              ),
              sql`not ${holding}`,
            ),
          );
          return 'more';
        }
        const [left] = await tx.select({ id: events.id }).from(events).where(scopeEvents).limit(1);
        if (left) return 'waiting';
        // No events left: the ops of deleted rows, then the calendars themselves.
        await tx
          .delete(eventOps)
          .where(
            and(
              eq(eventOps.mailboxId, target.mailboxId),
              target.calendarId ? eq(eventOps.calendarId, target.calendarId) : undefined,
              or(eq(eventOps.state, 'queued'), sql`${eventOps.updatedAt} <= ${cutoff}`),
            ),
          );
        const [op] = await tx
          .select({ id: eventOps.id })
          .from(eventOps)
          .where(
            and(
              eq(eventOps.mailboxId, target.mailboxId),
              target.calendarId ? eq(eventOps.calendarId, target.calendarId) : undefined,
            ),
          )
          .limit(1);
        if (op) return 'waiting';
        await tx
          .delete(calendars)
          .where(
            and(
              eq(calendars.mailboxId, target.mailboxId),
              target.calendarId ? eq(calendars.id, target.calendarId) : undefined,
            ),
          );
        return 'empty';
      },
    );
    if (outcome === 'stop') return 'done';
    if (outcome === 'empty') return 'done';
    if (outcome === 'waiting') return 'waiting';
  }
}
