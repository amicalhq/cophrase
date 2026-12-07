// SPDX-License-Identifier: AGPL-3.0-only

// The `calendar.sync:<mailboxId>` job: one run per mailbox at a time. A run purges first when
// calendar was turned off (or calendars left the provider's list), then refreshes the calendar
// list when due (every 30 minutes) and syncs every live calendar (Graph: then fetches series
// masters once per round). It reschedules itself every 2 minutes, at once when its time ran out,
// and after throttling or a transient error with backoff. Mail's scheduler recreates a lost job
// (`orphanedCalendarSync`). A run whose lease was lost can briefly overlap the next claim (the
// in-process guard and `otherRunning` see only live leases); every page and sweep write
// compares the calendar's cursors and round under its row lock, so the slower run's writes are
// discarded as stale instead of applied twice.
//
// Stops without touching mail: a mailbox `removing` (mail's purge hook takes over), a grant to
// re-link (`reconnect_required`; the scheduler resumes after re-link), and a calendar refused for
// missing scopes, which switches the account's calendar off through linking's revoker (the
// services hook then purges); mail keeps syncing.
import { writeBatch, type Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  CALENDAR_JOBS,
  ensureKeyedJobTx,
  loadMailbox,
  noLiveJob,
  otherRunning,
  type MailboxRow,
  type OrphanedJob,
  type RevokeCalendarAccess,
  type SyncEngine,
} from '@cophrase/mail';
import { ProviderError } from '@cophrase/mail-providers';
import type { JobContext } from '@cophrase/server';
import { and, asc, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { accountStates, calendars } from '../schema.ts';
import { accountState, CalendarStopped, ensureAccountState, type MailboxRef } from './account.ts';
import { calendarAdapterFor, CalendarAccessLost, type CalendarAdapterSettings } from './adapter.ts';
import { CalDavLoginRefused } from '../caldav/http.ts';
import { applyCalendarList, listDue, listRequest } from './calendars.ts';
import { purgeAccount, purgeRemovedCalendars, requestPurgeWhenOff } from './purge.ts';
import { resumeWriteback } from '../writeback/job.ts';
import { newChangeBuffer } from '../reconcile.ts';
import {
  fetchMasters,
  settleRemovals,
  syncCalendar,
  type CalendarRunContext,
  type CalendarRunState,
} from './rounds.ts';
import { CALENDAR_CAPABLE_SQL, hasCalendarProvider } from './providers.ts';

/** Polling interval. */
export const CALENDAR_SYNC_INTERVAL_MS = 2 * 60_000;
/** A run stops after this long and continues in the next one. */
export const CALENDAR_RUN_BUDGET_MS = 20_000;
const RETRY_MS = { min: 2_000, max: 5 * 60_000 };
/** A purge waiting for an op in flight looks again this soon. */
const IN_FLIGHT_RECHECK_MS = 5_000;
const SYNCABLE = new Set(['connecting', 'syncing', 'ready', 'error']);
/** A CalDAV server refused the login: tried again this much later (mail goes on meanwhile). */
export const CALDAV_LOGIN_RETRY_MS = 30 * 60_000;

export interface CalendarSyncOptions {
  engine: SyncEngine;
  adapters?: CalendarAdapterSettings;
  /** Linking's revoker bound to the services hook (a scope refusal turns calendar off). */
  revokeCalendarAccess?: RevokeCalendarAccess;
  /** The zone Graph all-day events are written in, per mailbox (the user's calendar zone). */
  allDayTimeZone?: (db: Database, mailbox: MailboxRow) => Promise<string | undefined>;
  now?: () => number;
  runBudgetMs?: number;
  intervalMs?: number;
  batchSize?: number;
  /** A calendar's rows changed as a whole (round closed, removed): drop its read caches. */
  onCalendarChanged?: (calendarId: Id<'cal'>) => void;
  /**
   * After a run that changed the mailbox's calendar or event rows (not after a failure or an
   * idle poll): reminder times may have moved, so the reminders job recomputes. Its failure is
   * logged and never fails the run.
   */
  afterRun?: (mailbox: MailboxRef) => Promise<void>;
  /**
   * Push sync: the delay after a run that finished its work, from the poll interval and when
   * the run started (sooner after a notification during the run, longer while a channel or
   * subscription is live). Default: the poll interval.
   */
  pollDelay?: (
    db: Database,
    mailbox: MailboxRef,
    base: number,
    startedAt: number,
  ) => Promise<number>;
}

function mailboxIdOf(value: unknown): Id<'mbx'> {
  const mailboxId = (value as { mailboxId?: unknown } | null)?.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('calendar.sync job without a mailbox id');
  }
  return mailboxId as Id<'mbx'>;
}

async function reschedule(db: Database, mailbox: MailboxRef, runAt: Date, exceptJobId: Id<'job'>) {
  await db.transaction((tx) =>
    ensureKeyedJobTx(
      tx,
      CALENDAR_JOBS.sync,
      { field: 'mailboxId', value: mailbox.id },
      mailbox.organizationId,
      { runAt, exceptJobId },
    ),
  );
}

async function setAccountStatus(
  db: Database,
  mailboxId: Id<'mbx'>,
  status: 'idle' | 'error',
  errorCode: string | null,
) {
  await db
    .update(accountStates)
    .set({ status, errorCode, updatedAt: sql`now()` })
    .where(
      and(
        eq(accountStates.mailboxId, mailboxId),
        sql`(${accountStates.status}, coalesce(${accountStates.errorCode}, '')) is distinct from (${status}, ${errorCode ?? ''})`,
      ),
    );
}

/** A calendar refused (a shared calendar without access, a removed one): marked, others go on. */
async function markCalendarError(db: Database, calendarId: Id<'cal'>, error: ProviderError) {
  const status =
    error.code === 'invalid_request' || error.code === 'not_found' ? 'unavailable' : 'error';
  await db
    .update(calendars)
    .set({
      status,
      errorCode: error.code,
      revision: sql`${calendars.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(calendars.id, calendarId), ne(calendars.status, status)));
}

function backoff(attempts: number): number {
  const base = Math.min(RETRY_MS.max, RETRY_MS.min * 2 ** Math.min(attempts, 10));
  return Math.round(base / 2 + (Math.random() * base) / 2);
}

export interface CalendarSync {
  handle: (ctx: JobContext) => Promise<void>;
  orphaned: (db: Database, now: Date) => Promise<OrphanedJob[]>;
  /** Mailboxes with a run in progress in this process. */
  running: ReadonlySet<Id<'mbx'>>;
}

export function createCalendarSync(options: CalendarSyncOptions): CalendarSync {
  const now = options.now ?? Date.now;
  const running = new Set<Id<'mbx'>>();
  const batchSize = options.batchSize ?? 100;

  async function run(ctx: JobContext, mailbox: MailboxRow): Promise<Date | null> {
    const ref: MailboxRef = { id: mailbox.id, organizationId: mailbox.organizationId };
    const startedAt = now();
    const deadline = now() + (options.runBudgetMs ?? CALENDAR_RUN_BUDGET_MS);
    const late = () => {
      ctx.signal.throwIfAborted();
      return now() >= deadline;
    };
    const purgeOptions = { batchSize, late, now };
    const state = await accountState(ctx.db, mailbox.id);
    let requestedAt = state?.purgeRequestedAt ?? null;
    // Calendar turned off (the services hook only queued this run): request the purge here,
    // in this job's own transaction, in the calendar lock order.
    if (!requestedAt && !mailbox.services.includes('calendar')) {
      requestedAt = await requestPurgeWhenOff(ctx.db, ref, ctx.notifyChanges);
    }
    if (requestedAt) {
      const outcome = await purgeAccount(ctx.db, ref, requestedAt, purgeOptions);
      if (outcome === 'late') return new Date(now());
      if (outcome === 'waiting') return new Date(now() + IN_FLIGHT_RECHECK_MS);
      // A newer request (off again meanwhile) is purged next.
      if ((await accountState(ctx.db, mailbox.id))?.purgeRequestedAt) return new Date(now());
    }
    if (!mailbox.services.includes('calendar') || !SYNCABLE.has(mailbox.status)) return null;
    await ensureAccountState(ctx.db, ref);

    const allDayTimeZone = await options.allDayTimeZone?.(ctx.db, mailbox);
    const built = await calendarAdapterFor(options.engine, mailbox, options.adapters ?? {}, {
      signal: ctx.signal,
      ...(allDayTimeZone ? { allDayTimeZone } : {}),
    });
    const adapter = built.adapter;
    const runContext: CalendarRunContext = {
      db: ctx.db,
      mailbox: { ...ref, provider: mailbox.provider },
      adapter,
      now,
      late,
      notify: ctx.notifyChanges,
      ...(options.onCalendarChanged ? { onCalendarChanged: options.onCalendarChanged } : {}),
    };
    let lateRun = false;
    let waiting = false;
    // Read before the provider's list: a request made after it (a calendar made, renamed or
    // deleted meanwhile) is not taken as answered by this run.
    const listRequested = await listRequest(ctx.db, ref);
    try {
      if (await listDue(ctx.db, ref, now())) {
        const list = await adapter.listCalendars();
        const changes = newChangeBuffer(ref.organizationId);
        const outcome = await writeBatch(
          ctx.db,
          async (tx) => {
            const applied = await applyCalendarList(
              tx,
              ref,
              list,
              changes,
              new Date(now()),
              listRequested,
            );
            return {
              refused: applied === null,
              removed: applied ?? [],
              seq: (await changes.flush(tx)).at(-1),
            };
          },
          { label: 'calendar.sync.list' },
        );
        for (const calendar of outcome.removed) options.onCalendarChanged?.(calendar.id);
        if (outcome.refused) {
          ctx.log.warn({ mailboxId: mailbox.id }, 'empty calendar list refused; listing again');
        }
        if (outcome.seq) ctx.notifyChanges(ref.organizationId, outcome.seq);
      }
      // Calendars that left the list (now or earlier): their rows go in chunks.
      const removed = await purgeRemovedCalendars(ctx.db, ref, purgeOptions);
      if (removed === 'late') return new Date(now());
      waiting = removed === 'waiting';
      const live = await ctx.db
        .select({ id: calendars.id })
        .from(calendars)
        .where(
          and(
            eq(calendars.mailboxId, mailbox.id),
            isNull(calendars.removedAt),
            ne(calendars.status, 'unavailable'),
          ),
        )
        .orderBy(desc(calendars.isPrimary), asc(calendars.id));
      for (const { id } of live) {
        const runState: CalendarRunState = { seriesIds: new Set() };
        try {
          if ((await syncCalendar(runContext, id, runState)) === 'late') lateRun = true;
          if (!lateRun) {
            if ((await fetchMasters(runContext, id, runState, new Set())) === 'late')
              lateRun = true;
          }
          await settleRemovals(runContext, id);
        } catch (error) {
          if (
            error instanceof ProviderError &&
            (error.code === 'invalid_request' || error.code === 'not_found')
          ) {
            await markCalendarError(ctx.db, id, error);
            ctx.log.warn(
              { mailboxId: mailbox.id, calendarId: id, code: error.code },
              'calendar refused',
            );
            continue;
          }
          throw error;
        }
        if (lateRun) break;
      }
      await setAccountStatus(ctx.db, mailbox.id, 'idle', null);
      // The credentials work: a write-back queue paused by `auth_revoked` resumes.
      await resumeWriteback(ctx.db, ref);
    } finally {
      await built.close().catch(() => undefined);
    }
    // A list re-read asked for during this run (its job could not queue beside this one): at once.
    const requestedNow = await listRequest(ctx.db, ref);
    if (requestedNow && requestedNow.getTime() !== listRequested?.getTime()) lateRun = true;
    // Out of time: at once. An op in flight holds up a purge: shortly. Otherwise: the poll
    // (which push may shorten or lengthen).
    const interval = options.intervalMs ?? CALENDAR_SYNC_INTERVAL_MS;
    const delay = lateRun
      ? 0
      : waiting
        ? IN_FLIGHT_RECHECK_MS
        : options.pollDelay
          ? await options.pollDelay(ctx.db, ref, interval, startedAt)
          : interval;
    return new Date(now() + delay);
  }

  async function handle(ctx: JobContext): Promise<void> {
    const mailboxId = mailboxIdOf(ctx.job.payload);
    if (running.has(mailboxId)) return;
    if (await otherRunning(ctx.db, CALENDAR_JOBS.sync, mailboxId, ctx.job.id)) return;
    const mailbox = await loadMailbox(ctx.db, mailboxId);
    // Removal: mail's purge hook deletes the rows. IMAP has a calendar only through CalDAV.
    if (!mailbox || mailbox.status === 'removing' || !hasCalendarProvider(mailbox)) return;
    const ref: MailboxRef = { id: mailbox.id, organizationId: mailbox.organizationId };
    running.add(mailboxId);
    let next: Date | null;
    // Every write the run applies (list, pages, sweeps, purge) announces its change-log seq
    // through `notifyChanges`, so a notification is the run telling us it changed rows.
    let changed = false;
    const tracked: JobContext = {
      ...ctx,
      notifyChanges: (organizationId, seq) => {
        changed = true;
        ctx.notifyChanges(organizationId, seq);
      },
    };
    try {
      next = await run(tracked, mailbox);
    } catch (error) {
      if (error instanceof CalendarStopped) {
        next = null;
      } else if (error instanceof CalendarAccessLost) {
        ctx.log.warn({ mailboxId }, 'calendar scopes missing: calendar turned off for the account');
        if (options.revokeCalendarAccess) {
          await ctx.db.transaction(async (tx) => {
            await options.revokeCalendarAccess!(tx, ref, { actor: 'system:calendar-sync' });
          });
        }
        // The services hook could not queue beside this running job: purge next, at once.
        next = new Date(now());
      } else if (error instanceof CalDavLoginRefused) {
        // The mailbox's password works for mail (or mail finds out itself): only the calendar
        // stops, shown as an error, and is tried again later.
        ctx.log.warn({ mailboxId }, 'calendar login refused by the CalDAV server');
        await setAccountStatus(ctx.db, mailboxId, 'error', 'auth_failed');
        next = new Date(now() + CALDAV_LOGIN_RETRY_MS);
      } else if (error instanceof ProviderError && error.code === 'rate_limited') {
        next = new Date(now() + Math.max(error.retryAfterMs ?? 10_000, 1_000));
      } else if (
        error instanceof ProviderError &&
        (error.code === 'auth_revoked' || error.code === 'auth_expired')
      ) {
        // Mail's instrumentation marked the grant; the scheduler resumes after re-link.
        next = null;
      } else if (ctx.signal.aborted) {
        throw error;
      } else {
        const code = error instanceof ProviderError ? error.code : 'failed';
        ctx.log.warn({ mailboxId, code }, 'calendar sync failed');
        await setAccountStatus(ctx.db, mailboxId, 'error', code);
        next = new Date(now() + backoff(ctx.job.attempts ?? 0));
      }
    } finally {
      running.delete(mailboxId);
    }
    // Only a run that applied changes (also one that stopped part-way) wakes the reminders.
    if (changed && options.afterRun) {
      try {
        await options.afterRun(ref);
      } catch (error) {
        ctx.log.warn({ mailboxId, error }, 'calendar sync follow-up failed');
      }
    }
    if (next) await reschedule(ctx.db, ref, next, ctx.job.id);
  }

  async function orphaned(db: Database): Promise<OrphanedJob[]> {
    type Row = { id: Id<'mbx'>; organizationId: Id<'org'> };
    const result: unknown = await db.execute(sql`
      select m.id, m.organization_id as "organizationId" from mail.mailboxes m
      left join calendar.account_states a on a.mailbox_id = m.id
      where ${CALENDAR_CAPABLE_SQL}
        and ((m.status in ('connecting', 'syncing', 'ready', 'error') and 'calendar' = any(m.services))
          -- A purge to run or finish, or calendar off with rows left (the request is the job's).
          or (m.status <> 'removing' and (a.purge_requested_at is not null
            or (not ('calendar' = any(m.services)) and (a.mailbox_id is not null
              or exists (select 1 from calendar.calendars c where c.mailbox_id = m.id))))))
        and ${noLiveJob(CALENDAR_JOBS.sync, 'mailboxId', sql`m.id`)}`);
    return (result as { rows: Row[] }).rows.map((row) => ({
      key: { field: 'mailboxId', value: row.id },
      organizationId: row.organizationId,
    }));
  }

  return { handle, orphaned, running };
}
