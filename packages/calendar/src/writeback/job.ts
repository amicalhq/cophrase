// SPDX-License-Identifier: AGPL-3.0-only

// The `calendar.writeback:<mailboxId>` job: one run per mailbox at a time (interactive lane).
// A run claims one due op at a time in `seq` order, makes its provider call(s) through the
// mailbox's calendar adapter, and completes it in a small transaction; it then reschedules
// itself at the earliest remaining `due_at`.
//
// Exactly once. The claim marks the op `in_flight` under the job's lease token, stamping
// `updated_at` with the database clock; due times and the stale rule also read only the
// database clock (`now()`), so app clock skew never matters (as with mail's `send_claimed_at`).
// Every provider call is preceded by a lease check, and every completion transaction re-checks
// the lease (FOR SHARE on the job row) and touches the op only while it is still `in_flight`
// under this run's token: a run that lost its lease writes nothing. An op found `in_flight`
// under a token no live job holds (a run that crashed or lost its lease, possibly after the
// provider accepted the call) is taken over and recovered, never blindly replayed:
// - create: Google's chosen event id answers a repeat with 409 and the adapter reads it back;
//   Graph searches the calendar for the `CoPhraseEventId` property first and after a 409. Both
//   answer `created: false` and the event is linked, never made twice.
// - update: read before replay. The event is read first; fields already at their target are not
//   sent, so a lost receipt never emails attendees a second update. Otherwise the patch carries
//   the etag just read (or, on a first attempt, the row's current etag, read right before the
//   call), and a 412 re-reads and merges (conflicts below).
// - delete, cancel, remove: a 404/410 answers `gone`, which completes the op.
// - respond: a state set; the adapters skip an answer the event already holds.
//
// Conflicts (412, or a recovering read): per field, a provider value still at the op's base is
// overwritten; one already at the target is not re-sent; one both sides changed goes to the
// user's edit while the command is younger than 10 minutes, else the provider wins, the local
// value follows it and `calendar_write_failed` (code `conflict`) says so.
//
// Failures: transient errors back off (2 s doubling to 5 min, jittered, Retry-After honoured)
// for 24 h after the command; permanent ones (and an exhausted day) revert the local change to
// the op's base and notify (`calendar_write_failed`); a refused create removes the event.
// `auth_revoked` pauses the queue (`account_states.writeback_paused`; ops stay queued, the
// scheduler resumes the job once the mailbox is re-linked). A calendar refused for missing
// scopes switches calendar off through linking's revoker (purging it), never pausing mail.
// Calendar off or a purge requested: a claimed op whose call was not made yet is dropped, the run
// stops; one whose call is in progress completes first (the purge waits for it).
import { jobs, runInteractive, type Database, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  CALENDAR_JOBS,
  ChangeBuffer,
  ensureKeyedJobTx,
  loadMailbox,
  noLiveJob,
  otherRunning,
  type MailboxRow,
  type OrphanedJob,
  type RevokeCalendarAccess,
  type SyncEngine,
} from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { ProviderError } from '@cophrase/mail-providers';
import type {
  CalendarAdapter,
  ProviderEvent,
  ProviderEventInput,
  ProviderEventRef,
} from '@cophrase/mail-providers/calendar';
import { wasRemovedOnDecline } from '@cophrase/mail-providers/graph-calendar';
import { createNotificationIn, type JobContext } from '@cophrase/server';
import { and, eq, ne, sql } from 'drizzle-orm';
import { startOf, type CalendarRow, type EventRow } from '../entities.ts';
import { mergeProvider, providerValues, pushDelete, type ProviderValues } from '../reconcile.ts';
import { accountStates, calendars, eventOps, events } from '../schema.ts';
import { recomputePendingFields } from '../sync/account.ts';
import {
  CalendarAccessLost,
  calendarAdapterFor,
  type CalendarAdapterSettings,
  type MailboxCalendarAdapter,
} from '../sync/adapter.ts';
import { columnsFor, equalValue, providerPatch, valueOf, type FieldMap } from './fields.ts';
import {
  CALENDAR_WRITEBACK_ACTOR,
  baseOf,
  lockEvents,
  payloadOf,
  pushUpsert,
  restoreRows,
  type OpRow,
} from './outbox.ts';
import { revertSplit, runSplit } from './split.ts';
import { hasCalendarProvider } from '../sync/providers.ts';
import { CalDavLoginRefused } from '../caldav/http.ts';

/** Commands older than this lose a conflict to the provider (the stale rule). */
export const STALE_AFTER_MS = 10 * 60_000;
/** Transient failures give up (and revert) this long after the command. */
export const GIVE_UP_AFTER_MS = 24 * 60 * 60_000;
/** Job lease (30 s) + grace (60 s) after an op's first call before another run may take it. */
export const TAKEOVER_AFTER_MS = 90_000;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Re-reads and re-sends after a 412 before the op backs off. */
const MAX_PRECONDITION_ROUNDS = 3;

export interface WritebackNotice {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  eventId: Id<'cev'>;
  summary: string;
  code: string;
}

export interface CalendarWritebackOptions {
  engine: SyncEngine;
  adapters?: CalendarAdapterSettings;
  revokeCalendarAccess?: RevokeCalendarAccess;
  allDayTimeZone?: (db: Database, mailbox: MailboxRow) => Promise<string | undefined>;
  /** Records a `calendar_write_failed` notice in the completion transaction. */
  notifier?: (tx: Transaction, notice: WritebackNotice) => Promise<void>;
  /** App clock: only the run budget reads it. */
  now?: () => number;
  runBudgetMs?: number;
  staleAfterMs?: number;
  giveUpAfterMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  /**
   * An op left in flight by a dead run is taken over only this long after its first provider
   * call started (job lease + grace, as for mail sends). Default 90 s.
   */
  takeoverAfterMs?: number;
  random?: () => number;
}

/** The job lease a run works under. Without `jobId` (tests), only op tokens are checked. */
export interface WritebackLease {
  jobId?: Id<'job'>;
  token: string;
}

export interface WritebackRunOptions {
  lease: WritebackLease;
  signal?: AbortSignal;
  notify?: (organizationId: Id<'org'>, seq: string) => void;
  log?: {
    warn: (obj: object, message?: string) => void;
    info?: (obj: object, message?: string) => void;
  };
}

export interface WritebackRunResult {
  /** When the job should run again; null when nothing is queued (or the queue is paused). */
  nextAt: Date | null;
  paused: boolean;
  /** Ops completed (settled, gone, reverted or dropped) in this run. */
  completed: number;
}

/** The lease is gone: a newer claim owns the job. Nothing more may be written. */
export class LeaseLost extends Error {
  constructor() {
    super('calendar write-back lease lost');
    this.name = 'LeaseLost';
  }
}

/** Calendar off, a purge requested or the calendar gone before the op's first call. */
class Halted extends Error {
  readonly why: 'stop' | 'drop';
  constructor(why: 'stop' | 'drop') {
    super(`calendar write-back halted (${why})`);
    this.name = 'Halted';
    this.why = why;
  }
}

/** The op is no longer this run's (taken over or completed elsewhere): nothing is written. */
class StaleOp extends Error {
  constructor() {
    super('calendar op no longer held by this run');
    this.name = 'StaleOp';
  }
}

export async function checkLease(
  db: Database | Transaction,
  lease: WritebackLease,
  share = false,
): Promise<void> {
  if (!lease.jobId) return;
  const query = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(eq(jobs.id, lease.jobId), eq(jobs.status, 'running'), eq(jobs.leaseToken, lease.token)),
    );
  const rows = share ? await query.for('share') : await query;
  if (rows.length === 0) throw new LeaseLost();
}

/** What one op's provider work came to. */
export type Outcome =
  /** Done; `event` is the provider's state after it (null: nothing to merge). */
  | { status: 'done'; event: ProviderEvent | null; conflict?: boolean; lastSendResponse?: boolean }
  /** The event is gone at the provider. */
  | { status: 'gone' }
  | { status: 'retry'; code: string; retryAfterMs: number | null }
  | { status: 'fail'; code: string };

const TRANSIENT = new Set<ProviderError['code']>([
  'network',
  'rate_limited',
  'provider',
  'auth_expired',
  'cursor_expired',
]);

export interface ClaimedOp {
  op: OpRow;
  /** Found `in_flight` under another lease, or retried after an attempt: the provider may have it. */
  recovering: boolean;
  /** Milliseconds since the command (database clock). */
  ageMs: number;
}

/** What a kind's provider work can use (also the split saga's). */
export interface OpRun {
  db: Database;
  mailbox: MailboxRow;
  calendar: CalendarRow;
  adapter: CalendarAdapter;
  built: MailboxCalendarAdapter;
  claimed: ClaimedOp;
  /** A provider call, preceded by the lease check. */
  call<T>(fn: (adapter: CalendarAdapter) => Promise<T>): Promise<T>;
  /** A lease-checked transaction on the op (still held by this run); its changes are appended. */
  tx<T>(
    fn: (tx: Transaction, changes: ChangeBuffer) => Promise<T>,
    eventIds?: readonly Id<'cev'>[],
  ): Promise<T>;
  /** Links a row to a provider event (adopting a row sync stored for it). */
  link(
    tx: Transaction,
    changes: ChangeBuffer,
    rowId: Id<'cev'>,
    providerId: string,
  ): Promise<EventRow | null>;
  /** Merges a provider event into a row (fields still pending keep their local values). */
  settleRow(
    tx: Transaction,
    changes: ChangeBuffer,
    rowId: Id<'cev'>,
    event: ProviderEvent,
    extra?: Record<string, unknown>,
  ): Promise<void>;
  /** The provider's form of an event time. */
  refOf(providerId: string): ProviderEventRef;
  staleAfterMs: number;
}

export function classify(error: unknown): Outcome | null {
  if (!(error instanceof ProviderError)) return null;
  if (TRANSIENT.has(error.code)) {
    return { status: 'retry', code: error.code, retryAfterMs: error.retryAfterMs };
  }
  if (error.code === 'not_found') return { status: 'gone' };
  return { status: 'fail', code: error.code };
}

function mailboxIdOf(value: unknown): Id<'mbx'> {
  const mailboxId = (value as { mailboxId?: unknown } | null)?.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('calendar.writeback job without a mailbox id');
  }
  return mailboxId as Id<'mbx'>;
}

/**
 * A calendar sync of the mailbox succeeded (its credentials work again, e.g. after a re-link):
 * a queue paused by `auth_revoked` resumes.
 */
export async function resumeWriteback(
  db: Database,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
): Promise<void> {
  const resumed = await db
    .update(accountStates)
    .set({ writebackPaused: null, updatedAt: sql`now()` })
    .where(
      and(
        eq(accountStates.mailboxId, mailbox.id),
        sql`${accountStates.writebackPaused} is not null`,
      ),
    )
    .returning({ id: accountStates.mailboxId });
  if (resumed.length === 0) return;
  await db.transaction((tx) =>
    ensureKeyedJobTx(
      tx,
      CALENDAR_JOBS.writeback,
      { field: 'mailboxId', value: mailbox.id },
      mailbox.organizationId,
      { besideRunning: true },
    ),
  );
}

export interface CalendarWriteback {
  handle: (ctx: JobContext) => Promise<void>;
  orphaned: (db: Database) => Promise<OrphanedJob[]>;
  /** One run for a mailbox (tests and hosts that drive jobs directly). */
  run: (
    db: Database,
    mailboxId: Id<'mbx'>,
    options: WritebackRunOptions,
  ) => Promise<WritebackRunResult>;
}

export function createCalendarWriteback(options: CalendarWritebackOptions): CalendarWriteback {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
  const giveUpAfterMs = options.giveUpAfterMs ?? GIVE_UP_AFTER_MS;
  const takeoverAfterMs = options.takeoverAfterMs ?? TAKEOVER_AFTER_MS;
  /** An in-flight op's last call started long enough ago to be over (or none started). */
  const callSettled = (
    alias: ReturnType<typeof sql>,
  ) => sql`(${alias}.payload->>'callStartedAt' is null
    or (${alias}.payload->>'callStartedAt')::timestamptz <= now() - ${takeoverAfterMs} * interval '1 millisecond')`;
  const notifier =
    options.notifier ??
    (async (tx: Transaction, notice: WritebackNotice) => {
      await createNotificationIn(tx, {
        organizationId: notice.organizationId,
        userId: notice.userId,
        data: {
          kind: 'calendar_write_failed',
          eventId: notice.eventId,
          summary: notice.summary.slice(0, 300),
          code: notice.code.slice(0, 64),
        },
      });
    });

  function backoff(attempts: number, retryAfterMs: number | null): number {
    const base = Math.min(
      options.retryMaxMs ?? RETRY_MAX_MS,
      (options.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(Math.max(0, attempts - 1), 12),
    );
    const jittered = Math.round(base / 2 + (random() * base) / 2);
    return Math.max(jittered, retryAfterMs ?? 0);
  }

  async function run(
    db: Database,
    mailboxId: Id<'mbx'>,
    runOptions: WritebackRunOptions,
  ): Promise<WritebackRunResult> {
    const { lease } = runOptions;
    const signal = runOptions.signal ?? new AbortController().signal;
    const result: WritebackRunResult = { nextAt: null, paused: false, completed: 0 };
    const mailbox = await loadMailbox(db, mailboxId);
    if (!mailbox || mailbox.status === 'removing' || !hasCalendarProvider(mailbox)) return result;
    // Waiting for a re-link: the queue stays paused (the scheduler resumes it afterwards).
    if (mailbox.status === 'reconnect_required') return { ...result, paused: true };
    const [state] = await db
      .select()
      .from(accountStates)
      .where(eq(accountStates.mailboxId, mailbox.id));
    if (!state || state.purgeRequestedAt || !mailbox.services.includes('calendar')) return result;
    // Paused for revoked credentials: only a calendar sync that succeeds again (after a re-link)
    // resumes the queue (`resumeWriteback`), not the scheduler's next tick.
    if (state.writebackPaused) return { ...result, paused: true };
    const deadline = now() + (options.runBudgetMs ?? 20_000);
    let built: MailboxCalendarAdapter | null = null;
    const adapterFor = async () => {
      if (built) return built;
      const zone = await options.allDayTimeZone?.(db, mailbox);
      built = await calendarAdapterFor(options.engine, mailbox, options.adapters ?? {}, {
        signal,
        ...(zone ? { allDayTimeZone: zone } : {}),
      });
      return built;
    };
    let stop: 'paused' | 'revoked' | 'stopped' | null = null;
    try {
      while (!stop) {
        signal.throwIfAborted();
        const claimed = await claim(db, mailbox, lease);
        if (!claimed) break;
        stop = await process(db, mailbox, lease, claimed, adapterFor, runOptions, result);
        if (now() >= deadline) break;
      }
    } finally {
      const done = built as MailboxCalendarAdapter | null;
      if (done) await done.close().catch(() => undefined);
    }
    if (result.completed > 0) {
      // Spec: sync at once after our own write settles (it also picks up what we wrote).
      await db.transaction((tx) =>
        ensureKeyedJobTx(
          tx,
          CALENDAR_JOBS.sync,
          { field: 'mailboxId', value: mailbox.id },
          mailbox.organizationId,
        ),
      );
    }
    if (stop === 'paused' || stop === 'revoked') return { ...result, paused: stop === 'paused' };
    if (stop === 'stopped') return result;
    result.nextAt = await nextDue(db, mailbox.id, lease);
    return result;
  }

  /** One due op (or one a dead run left in flight), claimed under the lease. */
  async function claim(
    db: Database,
    mailbox: MailboxRow,
    lease: WritebackLease,
  ): Promise<ClaimedOp | null> {
    return runInteractive(() =>
      db.transaction(async (tx) => {
        await checkLease(tx, lease, true);
        const candidates: unknown = await tx.execute(sql`
          select o.id, o.state, extract(epoch from (now() - o.command_at)) * 1000 as age_ms
          from ${eventOps} o
          where o.mailbox_id = ${mailbox.id}
            and ((o.state = 'queued' and o.due_at <= now())
              or (o.state = 'in_flight' and o.lease_token is distinct from ${lease.token}
                and not exists (select 1 from public.jobs j where j.lease_token = o.lease_token
                  and j.status = 'running' and j.lease_expires_at > now())
                and ${callSettled(sql`o`)}))
            and not exists (select 1 from ${eventOps} p where p.mailbox_id = o.mailbox_id
              and p.seq < o.seq and (p.event_id = o.event_id
                or p.payload->'split'->>'newEventId' = o.event_id
                or p.payload->'split'->'carried' @> jsonb_build_array(jsonb_build_object('placeholderId', o.event_id))))
          order by o.seq
          limit 1
          for update of o skip locked`);
        const row = (
          candidates as { rows: Array<{ id: Id<'ceo'>; state: string; age_ms: number | string }> }
        ).rows[0];
        if (!row) return null;
        const [op] = await tx
          .update(eventOps)
          .set({
            state: 'in_flight',
            leaseToken: lease.token,
            attempts: sql`${eventOps.attempts} + 1`,
            updatedAt: sql`now()`,
          })
          .where(eq(eventOps.id, row.id))
          .returning();
        if (!op) return null;
        return {
          op,
          recovering: row.state === 'in_flight' || op.attempts > 1,
          ageMs: Number(row.age_ms),
        };
      }),
    );
  }

  async function nextDue(
    db: Database,
    mailboxId: Id<'mbx'>,
    lease: WritebackLease,
  ): Promise<Date | null> {
    const result: unknown = await db.execute(sql`
      select (extract(epoch from min(case when o.state = 'queued' then o.due_at
        else greatest(now(), coalesce((o.payload->>'callStartedAt')::timestamptz
          + ${takeoverAfterMs} * interval '1 millisecond', now())) end)) * 1000)::float8 as at
      from ${eventOps} o
      where o.mailbox_id = ${mailboxId}
        and (o.state = 'queued' or (o.lease_token is distinct from ${lease.token}
          and not exists (select 1 from public.jobs j where j.lease_token = o.lease_token
            and j.status = 'running' and j.lease_expires_at > now())))`);
    const at = (result as { rows: Array<{ at: number | string | null }> }).rows[0]?.at;
    return at === null || at === undefined ? null : new Date(Number(at));
  }

  async function process(
    db: Database,
    mailbox: MailboxRow,
    lease: WritebackLease,
    claimed: ClaimedOp,
    adapterFor: () => Promise<MailboxCalendarAdapter>,
    runOptions: WritebackRunOptions,
    result: WritebackRunResult,
  ): Promise<'paused' | 'revoked' | 'stopped' | null> {
    const { op } = claimed;
    const ref = { id: mailbox.id, organizationId: mailbox.organizationId };

    /** A lease-checked transaction on this op: lock order account → events → op → change log. */
    async function opTx<T>(
      fn: (tx: Transaction, changes: ChangeBuffer) => Promise<T>,
      eventIds: readonly Id<'cev'>[] = [],
    ): Promise<T> {
      let seq: string | undefined;
      const out = await runInteractive(() =>
        db.transaction(async (tx) => {
          await checkLease(tx, lease, true);
          await tx
            .select({ id: accountStates.mailboxId })
            .from(accountStates)
            .where(eq(accountStates.mailboxId, mailbox.id))
            .for('share');
          await lockEvents(tx, [op.eventId, ...eventIds]);
          const [held] = await tx
            .select({ id: eventOps.id })
            .from(eventOps)
            .where(
              and(
                eq(eventOps.id, op.id),
                eq(eventOps.state, 'in_flight'),
                eq(eventOps.leaseToken, lease.token),
              ),
            )
            .for('update');
          if (!held) throw new StaleOp();
          const changes = new ChangeBuffer(mailbox.organizationId, CALENDAR_WRITEBACK_ACTOR);
          const value = await fn(tx, changes);
          seq = (await changes.flush(tx)).at(-1);
          return value;
        }),
      );
      if (seq) runOptions.notify?.(mailbox.organizationId, seq);
      return out;
    }

    /**
     * Calendar off, a purge requested or the calendar gone: 'stop' (the account) or 'drop' (this
     * calendar), else null. Checked before the op's first provider call; once a call was made
     * the op runs to completion (the purge waits for it).
     */
    const halted = async (): Promise<'stop' | 'drop' | null> => {
      const [account] = await db
        .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id));
      const [current] = await db
        .select({ services: mailboxes.services, status: mailboxes.status })
        .from(mailboxes)
        .where(eq(mailboxes.id, mailbox.id));
      if (
        !account ||
        account.purgeRequestedAt ||
        !current?.services.includes('calendar') ||
        current.status === 'removing'
      ) {
        return 'stop';
      }
      const [live] = await db
        .select({ removedAt: calendars.removedAt })
        .from(calendars)
        .where(eq(calendars.id, op.calendarId));
      return !live || live.removedAt ? 'drop' : null;
    };
    const drop = async (why: 'stop' | 'drop') => {
      await dropOp(opTx, op).catch(ignoreStale);
      result.completed += 1;
      return why === 'stop' ? ('stopped' as const) : null;
    };

    const [calendar] = await db.select().from(calendars).where(eq(calendars.id, op.calendarId));
    const early = calendar ? await halted() : 'drop';
    if (early || !calendar) return drop(early ?? 'drop');

    let outcome: Outcome;
    let called = false;
    let started: OpRun | null = null;
    try {
      const built = await adapterFor();
      const opRun: OpRun = (started = {
        db,
        mailbox,
        calendar,
        adapter: built.adapter,
        built,
        claimed,
        async call(fn) {
          await checkLease(db, lease);
          if (!called) {
            const why = await halted();
            if (why) throw new Halted(why);
            // Stamped (database clock) before the first call: a run whose call may still be in
            // progress is not taken over until lease + grace after it (a hung call never
            // overlaps a new run's, so no second RSVP or update email).
            const stamped = await db
              .update(eventOps)
              .set({
                payload: sql`jsonb_set(${eventOps.payload}, '{callStartedAt}', to_jsonb(now()))`,
              })
              .where(
                and(
                  eq(eventOps.id, op.id),
                  eq(eventOps.state, 'in_flight'),
                  eq(eventOps.leaseToken, lease.token),
                ),
              )
              .returning({ id: eventOps.id });
            if (stamped.length === 0) throw new StaleOp();
            called = true;
          }
          return fn(built.adapter);
        },
        tx: (fn, eventIds) => opTx(fn, eventIds),
        link: (tx, changes, rowId, providerId) => linkRow(tx, changes, calendar, rowId, providerId),
        settleRow: (tx, changes, rowId, event, extra) =>
          settleRow(tx, changes, calendar, rowId, event, extra),
        refOf: (providerId) => ({ calendarProviderId: calendar.providerCalendarId, providerId }),
        staleAfterMs,
      });
      outcome = await perform(opRun);
    } catch (error) {
      if (error instanceof LeaseLost || error instanceof StaleOp) throw error;
      if (error instanceof Halted) return drop(error.why);
      if (error instanceof CalendarAccessLost) {
        runOptions.log?.warn(
          { mailboxId: mailbox.id },
          'calendar scopes missing: calendar turned off',
        );
        await requeue(db, op, lease, 0, 'scope_revoked');
        if (options.revokeCalendarAccess) {
          await db.transaction((tx) =>
            options.revokeCalendarAccess!(tx, ref, { actor: CALENDAR_WRITEBACK_ACTOR }),
          );
        }
        return 'revoked';
      }
      // A CalDAV login refusal pauses the queue the same way; the next sync run that logs in
      // resumes it.
      if (
        (error instanceof ProviderError && error.code === 'auth_revoked') ||
        error instanceof CalDavLoginRefused
      ) {
        await requeue(db, op, lease, 0, 'auth_revoked');
        await db
          .update(accountStates)
          .set({ writebackPaused: 'auth_revoked', updatedAt: sql`now()` })
          .where(eq(accountStates.mailboxId, mailbox.id));
        runOptions.log?.warn(
          { mailboxId: mailbox.id },
          'calendar write-back paused: credentials revoked',
        );
        return 'paused';
      }
      const classified = classify(error);
      if (!classified) {
        if ((error as { name?: string }).name === 'AbortError') throw error;
        runOptions.log?.warn(
          { mailboxId: mailbox.id, opId: op.id, error: (error as Error).name },
          'calendar write-back op failed unexpectedly',
        );
      }
      outcome = classified ?? { status: 'retry', code: 'failed', retryAfterMs: null };
    }

    try {
      if (outcome.status === 'retry') {
        if (claimed.ageMs < giveUpAfterMs) {
          await requeue(db, op, lease, backoff(op.attempts, outcome.retryAfterMs), outcome.code);
          return null;
        }
        // A split giving up may have made its new series: take it away before reverting (the
        // compensation is persisted, so its own retries only compensate). It gets a second day.
        const split = payloadOf(op).split as { compensating?: unknown } | undefined;
        if (op.kind === 'split' && claimed.ageMs < 2 * giveUpAfterMs) {
          if (split?.compensating) {
            await requeue(db, op, lease, backoff(op.attempts, outcome.retryAfterMs), outcome.code);
          } else {
            await requeue(db, op, lease, 0, outcome.code, { compensate: outcome.code });
          }
          return null;
        }
        outcome = { status: 'fail', code: outcome.code };
      }
      // A refused delete puts the event back: from the provider's current state (sync pages
      // were ignored while the delete was pending), else from the snapshot.
      let current: ProviderEvent | null | undefined;
      const providerId = op.providerEventId;
      if (
        outcome.status === 'fail' &&
        (op.kind === 'delete' || op.kind === 'cancel' || op.kind === 'remove') &&
        started &&
        providerId
      ) {
        const run: OpRun = started;
        current = await run
          .call((adapter) => adapter.getEvent(run.refOf(providerId)))
          .catch((error: unknown) => {
            if (error instanceof LeaseLost || error instanceof StaleOp) throw error;
            return undefined;
          });
      }
      await complete(opTx, mailbox, calendar, op, outcome, current);
      result.completed += 1;
    } catch (error) {
      if (error instanceof StaleOp) return null;
      if (error instanceof LeaseLost || (error as { name?: string }).name === 'AbortError') {
        throw error;
      }
      // The completion did not commit (a deadlock, a link racing sync): the provider has the
      // change, so the op is retried as a recovery (idempotent create, read before replay).
      runOptions.log?.warn(
        { mailboxId: mailbox.id, opId: op.id, error: (error as Error).name },
        'calendar write-back completion failed; retrying',
      );
      await requeue(db, op, lease, backoff(op.attempts, null), 'completion_failed');
    }
    return null;
  }

  /** The kind's provider work. */
  async function perform(run: OpRun): Promise<Outcome> {
    const { op } = run.claimed;
    switch (op.kind) {
      case 'create':
        return performCreate(run);
      case 'update':
        return performUpdate(run);
      case 'respond':
        return performRespond(run);
      case 'delete':
      case 'cancel':
      case 'remove':
        return performDelete(run);
      case 'split':
        return runSplit(run);
    }
  }

  async function requeue(
    db: Database,
    op: OpRow,
    lease: WritebackLease,
    delayMs: number,
    code: string,
    extra: { compensate?: string } = {},
  ) {
    await db
      .update(eventOps)
      .set({
        state: 'queued',
        leaseToken: null,
        lastErrorCode: code,
        // Back in the queue, no call is in progress any more.
        payload: extra.compensate
          ? sql`jsonb_set(${eventOps.payload} - 'callStartedAt', '{split,compensating}', ${JSON.stringify({ code: extra.compensate })}::jsonb)`
          : sql`${eventOps.payload} - 'callStartedAt'`,
        dueAt: sql`now() + ${delayMs} * interval '1 millisecond'`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(eventOps.id, op.id),
          eq(eventOps.state, 'in_flight'),
          eq(eventOps.leaseToken, lease.token),
        ),
      );
  }

  async function dropOp(opTx: OpRun['tx'], op: OpRow): Promise<void> {
    await opTx(async (tx) => {
      await tx.delete(eventOps).where(eq(eventOps.id, op.id));
      await recomputePendingFields(tx, [op.eventId]);
    });
  }

  async function notice(
    tx: Transaction,
    mailbox: MailboxRow,
    eventId: Id<'cev'>,
    summary: string,
    /** A `CalendarErrorCode` or a `ProviderError` code. */
    code: string,
  ): Promise<void> {
    if (!mailbox.ownerUserId) return;
    await notifier(tx, {
      organizationId: mailbox.organizationId,
      userId: mailbox.ownerUserId,
      eventId,
      summary,
      code,
    });
  }

  /** The completion transaction of an op. */
  async function complete(
    opTx: OpRun['tx'],
    mailbox: MailboxRow,
    calendar: CalendarRow,
    op: OpRow,
    outcome: Exclude<Outcome, { status: 'retry' }>,
    /** A refused delete's event as the provider has it now (null: gone; undefined: unknown). */
    current?: ProviderEvent | null,
  ): Promise<void> {
    await opTx(async (tx, changes) => {
      const [row] = await tx.select().from(events).where(eq(events.id, op.eventId));
      await tx.delete(eventOps).where(eq(eventOps.id, op.id));
      // Calendar turned off (a purge requested) while the call ran: the rows are going, so the
      // op only leaves the outbox; clients were told the calendars are gone, the user needs no
      // notice about an account whose calendar they turned off.
      const [account] = await tx
        .select({ purgeRequestedAt: accountStates.purgeRequestedAt })
        .from(accountStates)
        .where(eq(accountStates.mailboxId, mailbox.id));
      if (!account || account.purgeRequestedAt) {
        if (row) await recomputePendingFields(tx, [row.id]);
        return;
      }
      if (outcome.status === 'done') {
        if (op.kind === 'create' && outcome.event) {
          // Later ops of this event (a delete queued behind the create) target what it made.
          await fillOpTargets(tx, op.eventId, outcome.event.providerId);
        }
        if (!row) return;
        const event = outcome.event;
        if (event && !(op.kind === 'respond' && wasRemovedOnDecline(event))) {
          await settleRow(tx, changes, calendar, row.id, event, {
            ...(outcome.lastSendResponse !== undefined
              ? { lastSendResponse: outcome.lastSendResponse }
              : {}),
          });
        } else {
          await recomputePendingFields(tx, [row.id]);
          await touch(tx, changes, calendar, row.id);
        }
        if (outcome.conflict) await notice(tx, mailbox, row.id, row.summary, 'conflict');
        return;
      }
      if (outcome.status === 'gone') {
        if (
          op.kind === 'delete' ||
          op.kind === 'cancel' ||
          op.kind === 'remove' ||
          op.kind === 'split'
        ) {
          if (row) {
            await recomputePendingFields(tx, [row.id]);
            await touch(tx, changes, calendar, row.id);
          }
          return;
        }
        // A create answered 404: the calendar is gone. Reverted and reported like a refusal.
        if (op.kind === 'create') {
          await revert(tx, changes, mailbox, calendar, op, row ?? null, 'calendar_unavailable');
          return;
        }
        // Gone at the provider: the row goes with its other ops (they would find it gone too),
        // and the user learns why their change did not land.
        if (row) {
          await tx.delete(eventOps).where(eq(eventOps.eventId, row.id));
          await tx.delete(events).where(eq(events.id, row.id));
          pushDelete(changes, row);
          await notice(tx, mailbox, row.id, row.summary, 'not_found');
        }
        return;
      }
      // Refused: revert to the op's base and tell the user.
      await revert(tx, changes, mailbox, calendar, op, row ?? null, outcome.code, current);
    });
  }

  async function revert(
    tx: Transaction,
    changes: ChangeBuffer,
    mailbox: MailboxRow,
    calendar: CalendarRow,
    op: OpRow,
    row: EventRow | null,
    code: string,
    current?: ProviderEvent | null,
  ): Promise<void> {
    const base = baseOf(op);
    switch (op.kind) {
      case 'create': {
        const summary = row?.summary ?? String(payloadOf(op).values?.summary ?? '');
        if (row) {
          await tx.delete(eventOps).where(eq(eventOps.eventId, row.id));
          await tx.delete(events).where(eq(events.id, row.id));
          pushDelete(changes, row);
        }
        await notice(tx, mailbox, op.eventId, summary, code);
        return;
      }
      case 'update':
      case 'respond': {
        if (!row) return;
        await recomputePendingFields(tx, [row.id]);
        const [current] = await tx.select().from(events).where(eq(events.id, row.id));
        const still = new Set(current!.pendingFields);
        const values: FieldMap = {};
        for (const field of op.fields) {
          if (still.has(field)) continue;
          if (base.values && field in base.values) {
            (values as Record<string, unknown>)[field] = (base.values as Record<string, unknown>)[
              field
            ];
          }
        }
        const placeholder = row.providerEventId === null && payloadOf(op).target !== undefined;
        if (placeholder && current!.pendingFields.length === 0) {
          // The occurrence never got a row at the provider: the placeholder goes.
          await tx.delete(events).where(eq(events.id, row.id));
          pushDelete(changes, row);
        } else if (Object.keys(values).length > 0) {
          await tx
            .update(events)
            .set({
              ...columnsFor(current!, values),
              revision: sql`${events.revision} + 1`,
              updatedAt: sql`now()`,
            })
            .where(eq(events.id, row.id));
          await touch(tx, changes, calendar, row.id, false);
        }
        await notice(tx, mailbox, row.id, row.summary, code);
        return;
      }
      case 'delete':
      case 'cancel':
      case 'remove': {
        const restore = base.restore;
        if (restore?.placeholder && row) {
          await tx.delete(events).where(eq(events.id, row.id));
          pushDelete(changes, row);
        }
        // Gone at the provider anyway: what the user wanted; nothing to put back or report.
        if (current === null) return;
        if (restore) await restoreRows(tx, restore, calendar, changes);
        if (current) await settleRow(tx, changes, calendar, op.eventId, current);
        const first = restore?.rows[0] as { summary?: string } | undefined;
        await notice(
          tx,
          mailbox,
          op.eventId,
          current?.summary ?? first?.summary ?? row?.summary ?? '',
          code,
        );
        return;
      }
      case 'split': {
        if (row) await revertSplit(tx, changes, op, row, calendar);
        await notice(tx, mailbox, op.eventId, row?.summary ?? '', code);
        return;
      }
    }
  }

  async function handle(ctx: JobContext): Promise<void> {
    const mailboxId = mailboxIdOf(ctx.job.payload);
    const mailbox = await loadMailbox(ctx.db, mailboxId);
    if (!mailbox || mailbox.status === 'removing' || !hasCalendarProvider(mailbox)) return;
    const reschedule = (runAt: Date, besideRunning = false) =>
      ctx.db.transaction((tx) =>
        ensureKeyedJobTx(
          tx,
          CALENDAR_JOBS.writeback,
          { field: 'mailboxId', value: mailboxId },
          mailbox.organizationId,
          { runAt, exceptJobId: ctx.job.id, besideRunning },
        ),
      );
    if (await otherRunning(ctx.db, CALENDAR_JOBS.writeback, mailboxId, ctx.job.id)) {
      // One run per mailbox: check back shortly (it may finish before seeing a new op).
      await reschedule(new Date(now() + 1000), true);
      return;
    }
    let outcome: WritebackRunResult;
    try {
      outcome = await run(ctx.db, mailboxId, {
        lease: { jobId: ctx.job.id, token: ctx.job.leaseToken ?? '' },
        signal: ctx.signal,
        notify: ctx.notifyChanges,
        log: ctx.log,
      });
    } catch (error) {
      if (error instanceof LeaseLost) return;
      throw error;
    }
    if (outcome.nextAt) await reschedule(outcome.nextAt);
  }

  async function orphaned(db: Database): Promise<OrphanedJob[]> {
    type Row = { id: Id<'mbx'>; organizationId: Id<'org'> };
    const result: unknown = await db.execute(sql`
      select m.id, m.organization_id as "organizationId" from mail.mailboxes m
      where m.status in ('connecting', 'syncing', 'ready', 'error')
        and 'calendar' = any(m.services)
        and not exists (select 1 from ${accountStates} a where a.mailbox_id = m.id
          and a.writeback_paused is not null)
        and exists (select 1 from ${eventOps} o where o.mailbox_id = m.id)
        and ${noLiveJob(CALENDAR_JOBS.writeback, 'mailboxId', sql`m.id`)}`);
    return (result as { rows: Row[] }).rows.map((row) => ({
      key: { field: 'mailboxId', value: row.id },
      organizationId: row.organizationId,
    }));
  }

  return { handle, orphaned, run };
}

function ignoreStale(error: unknown): void {
  if (!(error instanceof StaleOp)) throw error;
}

/** Records a row's current state as a change (after its pending fields were recomputed). */
async function touch(
  tx: Transaction,
  changes: ChangeBuffer,
  calendar: CalendarRow,
  rowId: Id<'cev'>,
  bump = true,
): Promise<void> {
  if (bump) {
    await tx
      .update(events)
      .set({ revision: sql`${events.revision} + 1`, updatedAt: sql`now()` })
      .where(eq(events.id, rowId));
  }
  const [row] = await tx.select().from(events).where(eq(events.id, rowId));
  if (row) pushUpsert(changes, row, calendar);
}

/**
 * Merges a provider event into a row whose op completed (the op is already deleted): fields
 * still pending under other ops keep their local values; the etag and `provider_updated_at` come
 * from the provider's post-write state, so an older sync page cannot overwrite it.
 */
export async function settleRow(
  tx: Transaction,
  changes: ChangeBuffer,
  calendar: CalendarRow,
  rowId: Id<'cev'>,
  event: ProviderEvent,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await recomputePendingFields(tx, [rowId]);
  let [row] = await tx.select().from(events).where(eq(events.id, rowId));
  if (!row) return;
  if (row.providerEventId !== event.providerId) {
    const linked = await linkRow(tx, changes, calendar, row.id, event.providerId);
    if (!linked) return;
    row = linked;
  }
  const values: ProviderValues = providerValues(event);
  const merged = mergeProvider(row, values);
  merged.providerState = { ...merged.providerState, ...extra };
  // Members keep their series link; a placeholder keeps its kind until the provider says otherwise.
  await tx
    .update(events)
    .set({ ...merged, revision: sql`${events.revision} + 1`, updatedAt: sql`now()` })
    .where(eq(events.id, row.id));
  const [updated] = await tx.select().from(events).where(eq(events.id, row.id));
  if (updated) pushUpsert(changes, updated, calendar);
}

/**
 * Ops of a local event made before the provider id was known (a delete queued behind a Graph
 * create or a split's new series) get it, so they reach the provider.
 */
export async function fillOpTargets(
  tx: Transaction,
  eventId: Id<'cev'>,
  providerId: string,
): Promise<void> {
  await tx
    .update(eventOps)
    .set({ providerEventId: providerId })
    .where(and(eq(eventOps.eventId, eventId), sql`${eventOps.providerEventId} is null`));
}

/**
 * Gives a row its provider id. When sync already stored a row for that provider event (a Graph
 * echo it could not link, or an occurrence it listed), that row is adopted: it takes over the
 * local row's ops and pending values, and the local row goes. Both rows are locked in ascending
 * id order. Returns the row now carrying the provider id.
 */
export async function linkRow(
  tx: Transaction,
  changes: ChangeBuffer,
  calendar: CalendarRow,
  rowId: Id<'cev'>,
  providerId: string,
): Promise<EventRow | null> {
  // Ops queued behind the link target what it now is (also when the row was deleted locally).
  await fillOpTargets(tx, rowId, providerId);
  const [other] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        eq(events.providerEventId, providerId),
        ne(events.id, rowId),
      ),
    );
  const locked = await lockEvents(tx, other ? [rowId, other.id] : [rowId]);
  const row = locked.find((r) => r.id === rowId);
  const existing = other ? locked.find((r) => r.id === other.id) : undefined;
  if (!row) return existing ?? null;
  if (!existing) {
    await tx
      .update(events)
      .set({
        providerEventId: providerId,
        revision: sql`${events.revision} + 1`,
        updatedAt: sql`now()`,
      })
      .where(eq(events.id, row.id));
    const [linked] = await tx.select().from(events).where(eq(events.id, row.id));
    return linked ?? null;
  }
  // Adopt: the stored row gets our row's ops and the local values of its pending fields.
  await tx.update(eventOps).set({ eventId: existing.id }).where(eq(eventOps.eventId, row.id));
  const local: FieldMap = {};
  for (const field of row.pendingFields)
    (local as Record<string, unknown>)[field] = valueOf(row, field);
  await tx.delete(events).where(eq(events.id, row.id));
  pushDelete(changes, row);
  await tx
    .update(events)
    .set({
      ...columnsFor(existing, local),
      clientId: existing.clientId ?? row.clientId,
      transactionId: existing.transactionId ?? row.transactionId,
      revision: sql`${events.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(events.id, existing.id));
  await recomputePendingFields(tx, [existing.id]);
  const [adopted] = await tx.select().from(events).where(eq(events.id, existing.id));
  if (adopted) pushUpsert(changes, adopted, calendar);
  return adopted ?? null;
}

// ---- Kinds ------------------------------------------------------------------------------------

/** A full provider input from create values. */
export function providerInput(values: FieldMap): ProviderEventInput {
  const patch = providerPatch(values, { start: values.start! });
  return {
    ...patch,
    summary: values.summary ?? '',
    start: patch.start!,
    end: patch.end!,
  };
}

async function performCreate(run: OpRun): Promise<Outcome> {
  const { op } = run.claimed;
  const payload = payloadOf(op);
  const values = payload.values ?? {};
  const inserted = await run.call((adapter) =>
    adapter.insert(run.calendar.providerCalendarId, providerInput(values), {
      clientId: op.eventId,
      ...(op.providerEventId ? { providerEventId: op.providerEventId } : {}),
      sendUpdates: op.sendUpdates ?? 'none',
      ...(payload.conference ? { conference: payload.conference } : {}),
      conferenceRequestId: op.id,
    }),
  );
  return { status: 'done', event: inserted.event };
}

/**
 * The provider event an op targets: the row's provider id, or (a Google occurrence without a row
 * at the provider yet) the instance resolved at its original start, linked to the placeholder
 * before anything is sent. Null when it no longer exists.
 */
export async function targetEvent(
  run: OpRun,
): Promise<{ ref: ProviderEventRef; read: ProviderEvent | null } | null> {
  const { op } = run.claimed;
  const payload = payloadOf(op);
  const [row] = await run.db.select().from(events).where(eq(events.id, op.eventId));
  const providerId = row?.providerEventId ?? op.providerEventId;
  if (providerId) return { ref: run.refOf(providerId), read: null };
  if (!payload.target) return null;
  const target = payload.target;
  const original =
    'date' in target.originalStart
      ? { date: target.originalStart.date }
      : { instant: target.originalStart.instant, zone: target.originalStart.timeZone };
  const instance = await run.call((adapter) =>
    adapter.resolveInstance(run.refOf(target.masterProviderId), original),
  );
  if (!instance) return null;
  await run.tx(async (tx, changes) => {
    await run.link(tx, changes, op.eventId, instance.providerId);
    await tx
      .update(eventOps)
      .set({ providerEventId: instance.providerId })
      .where(eq(eventOps.id, op.id));
  });
  return { ref: run.refOf(instance.providerId), read: instance };
}

const UNITS: ReadonlyArray<readonly (keyof FieldMap)[]> = [['start', 'end']];

/**
 * Decides, against the provider's current state, which fields to send: those still at the op's
 * base, and those both sides changed while the command is younger than the stale limit. Fields
 * already at their target are not re-sent.
 */
export function mergeAgainst(
  op: OpRow,
  current: ProviderEvent,
  ageMs: number,
  staleAfterMs: number,
  graph: boolean,
): { send: FieldMap; conflict: boolean } {
  const targets = payloadOf(op).values ?? {};
  const bases = baseOf(op).values ?? {};
  const now = providerValues(current);
  const send: FieldMap = {};
  let conflict = false;
  const fields = new Set(op.fields);
  const groups: (keyof FieldMap)[][] = [];
  for (const unit of UNITS) {
    const present = unit.filter((f) => fields.has(f));
    if (present.length > 0) groups.push(present);
    for (const f of present) fields.delete(f);
  }
  for (const field of fields) groups.push([field]);
  for (const group of groups) {
    const atTarget = group.every((f) => equalValue(f, targets[f], valueOf(now, f), { graph }));
    if (atTarget) continue;
    const atBase = group.every((f) => equalValue(f, bases[f], valueOf(now, f), { graph }));
    if (atBase || ageMs < staleAfterMs) {
      for (const f of group) (send as Record<string, unknown>)[f] = targets[f];
      continue;
    }
    conflict = true;
  }
  return { send, conflict };
}

async function performUpdate(run: OpRun): Promise<Outcome> {
  const { op, recovering, ageMs } = run.claimed;
  const graph = run.mailbox.provider === 'microsoft';
  const target = await targetEvent(run);
  if (!target) return { status: 'gone' };
  const targets = payloadOf(op).values ?? {};
  const [row] = await run.db.select().from(events).where(eq(events.id, op.eventId));
  const start = targets.start ?? (row ? startOf(row) : undefined);
  let current: ProviderEvent | null = target.read;
  let etag: string | null = null;
  let conflict = false;
  let send: FieldMap = targets;
  if (recovering || current || !row?.etag) {
    // Read before replay (or no etag known): send only what the provider does not have yet.
    current ??= await run.call((adapter) => adapter.getEvent(target.ref));
    if (!current) return { status: 'gone' };
  } else {
    etag = row.etag;
  }
  for (let round = 0; round <= MAX_PRECONDITION_ROUNDS; round += 1) {
    if (current) {
      const merged = mergeAgainst(op, current, ageMs, run.staleAfterMs, graph);
      conflict ||= merged.conflict;
      send = merged.send;
      etag = current.etag;
      if (Object.keys(send).length === 0) return { status: 'done', event: current, conflict };
    }
    const patch = providerPatch(send, { start: start ?? { date: '1970-01-01' } });
    const outcome = await run.call((adapter) =>
      adapter.patch(target.ref, patch, {
        ...(etag ? { ifMatch: etag } : {}),
        sendUpdates: op.sendUpdates ?? 'none',
      }),
    );
    if (outcome.status === 'ok') return { status: 'done', event: outcome.event, conflict };
    if (outcome.status === 'gone') return { status: 'gone' };
    current = await run.call((adapter) => adapter.getEvent(target.ref));
    if (!current) return { status: 'gone' };
  }
  return { status: 'retry', code: 'conflict', retryAfterMs: null };
}

async function performRespond(run: OpRun): Promise<Outcome> {
  const { op, recovering } = run.claimed;
  const payload = payloadOf(op);
  const target = await targetEvent(run);
  if (!target) return { status: 'gone' };
  const response = payload.values?.response;
  if (response !== 'accepted' && response !== 'tentative' && response !== 'declined') {
    return { status: 'fail', code: 'failed' };
  }
  const sendResponse = payload.sendResponse ?? true;
  const respondOptions: {
    comment?: string;
    sendResponse: boolean;
    previousSendResponse?: boolean;
    replay?: boolean;
  } = {
    sendResponse,
    ...(payload.comment !== undefined ? { comment: payload.comment } : {}),
    // Recovering our own attempt: an event already holding the answer is not answered again,
    // even with a comment Graph cannot compare (Google compares it).
    ...(recovering ? { replay: true } : {}),
    // A replay after a lost receipt must not count our own attempt as "told nobody before".
    ...(!recovering && payload.previousSendResponse !== undefined
      ? { previousSendResponse: payload.previousSendResponse }
      : {}),
  };
  const event = await run.call((adapter) => adapter.respond(target.ref, response, respondOptions));
  return { status: 'done', event, lastSendResponse: sendResponse };
}

async function performDelete(run: OpRun): Promise<Outcome> {
  const { op } = run.claimed;
  const payload = payloadOf(op);
  const target = await targetEvent(run);
  // Nothing at the provider to delete (an occurrence already gone, a create that never landed).
  if (!target) return { status: 'done', event: null };
  const sendUpdates = op.kind === 'remove' ? 'none' : (op.sendUpdates ?? 'none');
  // `deleted` and `gone` both complete it: deleting twice is safe.
  if (op.kind === 'cancel' && run.adapter.cancel) {
    await run.call((adapter) => adapter.cancel!(target.ref, payload.comment));
  } else {
    await run.call((adapter) =>
      adapter.delete(target.ref, {
        sendUpdates,
        ...(payload.comment !== undefined ? { comment: payload.comment } : {}),
      }),
    );
  }
  return { status: 'done', event: null };
}
