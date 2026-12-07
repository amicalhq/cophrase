// SPDX-License-Identifier: AGPL-3.0-only

// Job kinds and the "one job per key" rule. The job key `mail.sync:<mailboxId>` is the advisory
// lock under which a mailbox's queued or running sync job is looked up, so at most one exists per
// mailbox; the same holds for purge, write-back, send, draft-push and identity jobs (per
// mailbox) and snooze wakes and follow-ups (per organization, `mail.snooze_wake:<organizationId>`).
import {
  enqueueJob,
  jobs,
  lockOrganizationChangeLog,
  writeBatch,
  type Database,
  type Transaction,
} from '@cophrase/db';
import type { JobDefinition } from '@cophrase/server';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';

export const SYNC_JOB = 'mail.sync';
export const PURGE_JOB = 'mail.purge';
export const SCHEDULER_JOB = 'mail.sync-scheduler';
/** Applies a mailbox's queued triage changes at the provider (src/writeback/job.ts). */
export const WRITEBACK_JOB = 'mail.writeback';
/** Wakes an organization's due snoozes (src/triage/snooze.ts). */
export const SNOOZE_WAKE_JOB = 'mail.snooze_wake';
/** Sends a mailbox's due drafts, one at a time (src/send/job.ts). Interactive. */
export const SEND_JOB = 'mail.send';
/** Pushes a mailbox's latest draft revisions to the provider (src/drafts/job.ts). */
export const DRAFTS_JOB = 'mail.drafts';
/** Returns an organization's threads with due follow-up reminders to the Inbox (src/followup/job.ts). */
export const FOLLOW_UP_JOB = 'mail.follow_up';
/** Refreshes a mailbox's send-as identities on link and daily (src/identities/job.ts). */
export const IDENTITIES_JOB = 'mail.identities';

/**
 * Calendar job kinds. A module's kinds must start with its id, so the `calendar`
 * module lists them in its `jobs` (`calendarJobDefinitions()`); its parts (sync, write-back,
 * invites, reminders) supply the work with `registerCalendarJob`, and until one does, a claimed
 * job completes without doing anything. Mail's scheduler recreates lost calendar jobs through
 * the registered `orphaned` checks, and mailbox removal cancels the mailbox's queued ones. Keys:
 * `calendar.sync`, `calendar.writeback` and `calendar.invites` per mailbox (`mailboxId`),
 * `calendar.reminders` per organization.
 */
export const CALENDAR_JOBS = {
  /** Calendar list and per-calendar event sync of a mailbox. */
  sync: 'calendar.sync',
  /** A mailbox's queued event changes, applied at the provider. Interactive. */
  writeback: 'calendar.writeback',
  /** A mailbox's newly ingested invitations: fetch, parse, verify, link. */
  invites: 'calendar.invites',
  /** An organization's due event reminders. */
  reminders: 'calendar.reminders',
} as const;
export type CalendarJobKind = (typeof CALENDAR_JOBS)[keyof typeof CALENDAR_JOBS];

/** Which payload field keys each calendar kind (one job per key). */
export const CALENDAR_JOB_KEYS: Record<CalendarJobKind, 'mailboxId' | 'organizationId'> = {
  'calendar.sync': 'mailboxId',
  'calendar.writeback': 'mailboxId',
  'calendar.invites': 'mailboxId',
  'calendar.reminders': 'organizationId',
};

/** What the calendar module registers for a kind. */
export interface CalendarJobRegistration {
  handle: JobDefinition['handle'];
  /** Keys with work and no queued or running job; the mail scheduler recreates them (60 s). */
  orphaned?: SelfHealingJob['orphaned'];
}

const calendarJobs = new Map<CalendarJobKind, CalendarJobRegistration>();

/**
 * Supplies the work of a calendar job kind (composition, once per process; a later registration
 * replaces it). Returns the unregister function. The kind's runner settings (`maxAttempts` 20,
 * `calendar.writeback` interactive) are fixed in `calendarJobDefinitions`, since the runner
 * reads them at start. Handlers check the mailbox first and do nothing for one whose status is
 * `removing` (a job may be claimed between the remove command and its cancellation).
 */
export function registerCalendarJob(
  kind: CalendarJobKind,
  registration: CalendarJobRegistration,
): () => void {
  calendarJobs.set(kind, registration);
  return () => {
    if (calendarJobs.get(kind) === registration) calendarJobs.delete(kind);
  };
}

/** The registered work for a calendar kind, if any. */
export function calendarJob(kind: CalendarJobKind): CalendarJobRegistration | undefined {
  return calendarJobs.get(kind);
}

/** Runner definitions for every calendar kind, delegating to the registered work (the `calendar` module's `jobs`). */
export function calendarJobDefinitions(): Record<CalendarJobKind, JobDefinition> {
  const definition = (kind: CalendarJobKind): JobDefinition => ({
    maxAttempts: 20,
    ...(kind === CALENDAR_JOBS.writeback ? { interactive: true } : {}),
    async handle(ctx) {
      // Not registered (no calendar module): nothing to do; the job completes.
      await calendarJobs.get(kind)?.handle(ctx);
    },
  });
  return Object.fromEntries(
    Object.values(CALENDAR_JOBS).map((kind) => [kind, definition(kind)]),
  ) as Record<CalendarJobKind, JobDefinition>;
}

/** Where a self-healing job kind has work but no queued or running job. */
export interface OrphanedJob {
  key: { field: 'mailboxId' | 'organizationId'; value: string };
  organizationId: Id<'org'>;
  /** When the recreated job is due (default now). */
  runAt?: Date;
}

/**
 * A job kind the mail scheduler keeps alive: every scheduler run (60 s) recreates the job for
 * each key `orphaned` reports (a crash or an exhausted retry lost it), through `ensureKeyedJobTx`.
 */
export interface SelfHealingJob {
  kind: string;
  definition: JobDefinition;
  /** Keys with work and no queued or running `kind` job. */
  orphaned(db: Database, now: Date): Promise<OrphanedJob[]>;
}

/** SQL: no queued or running `kind` job for the payload key `field` = `value` (an SQL expression). */
export function noLiveJob(kind: string, field: 'mailboxId' | 'organizationId', value: SQL) {
  return sql`not exists (select 1 from public.jobs j where j.kind = ${kind}
    and j.payload->>${field} = ${value} and j.status in ('queued', 'running'))`;
}

export interface MailboxJobPayload {
  mailboxId: Id<'mbx'>;
}

export function jobKey(kind: string, mailboxId: Id<'mbx'>): string {
  return `${kind}:${mailboxId}`;
}

const forPayload = (kind: string, field: string, value: string) =>
  and(eq(jobs.kind, kind), sql`${jobs.payload}->>${field} = ${value}`);
const forMailbox = (kind: string, mailboxId: Id<'mbx'>) => forPayload(kind, 'mailboxId', mailboxId);

export interface EnsureJobOptions {
  runAt?: Date;
  exceptJobId?: Id<'job'>;
  /**
   * Also move a *running* job's successor earlier: a write-back job that is running may finish
   * before it sees an op queued meanwhile, so a queued job is added next to it when needed.
   */
  besideRunning?: boolean;
}

/**
 * Makes sure one `kind` job exists for the mailbox, due no later than `runAt`. An existing
 * queued job is moved earlier when needed; a running one (other than `exceptJobId`) is left
 * alone, since it schedules its own successor.
 */
export function ensureMailboxJobTx(
  tx: Transaction,
  kind: string,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  options: EnsureJobOptions = {},
): Promise<void> {
  return ensureKeyedJobTx(
    tx,
    kind,
    { field: 'mailboxId', value: mailbox.id },
    mailbox.organizationId,
    options,
  );
}

/**
 * Takes a keyed job's advisory lock (`<kind>:<key>`) for the rest of the transaction, after the
 * organization's change-log lock. Lock order: organization change-log lock, then keyed-job
 * locks. Transactions append changes both before an ensure (sync's flushes, the send path) and
 * after it (a command's changes are appended once `handle` returns); with the keyed lock first
 * on some paths and second on others, two of them could deadlock. The organization lock is
 * usually already held or about to be taken by the transaction's own flush (it is reentrant).
 */
export async function lockKeyedJob(
  tx: Transaction,
  organizationId: Id<'org'>,
  kind: string,
  key: string,
): Promise<void> {
  await lockOrganizationChangeLog(tx, organizationId);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${kind}:${key}`}, 0))`);
}

/** `ensureMailboxJobTx` for any job keyed by one payload field (see `lockKeyedJob`). */
export async function ensureKeyedJobTx(
  tx: Transaction,
  kind: string,
  key: { field: 'mailboxId' | 'organizationId'; value: string },
  organizationId: Id<'org'>,
  options: EnsureJobOptions = {},
): Promise<void> {
  const runAt = options.runAt ?? new Date();
  await lockKeyedJob(tx, organizationId, kind, key.value);
  const existing = await tx
    .select({ id: jobs.id, status: jobs.status, runAt: jobs.runAt })
    .from(jobs)
    .where(
      and(
        forPayload(kind, key.field, key.value),
        inArray(jobs.status, ['queued', 'running']),
        options.exceptJobId ? ne(jobs.id, options.exceptJobId) : undefined,
      ),
    );
  if (existing.some((job) => job.status === 'running') && !options.besideRunning) return;
  const queued = existing.find((job) => job.status === 'queued');
  if (queued) {
    if (queued.runAt.getTime() > runAt.getTime()) {
      await tx
        .update(jobs)
        .set({ runAt, updatedAt: sql`now()` })
        .where(eq(jobs.id, queued.id));
    }
    return;
  }
  await enqueueJob(tx, {
    kind,
    payload: { [key.field]: key.value },
    organizationId,
    runAt,
    maxAttempts: 20,
  });
}

/** Schedules a mailbox's sync (e.g. right after linking it). Call inside the linking transaction. */
export function scheduleMailboxSync(
  tx: Transaction,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  runAt?: Date,
): Promise<void> {
  return ensureMailboxJobTx(tx, SYNC_JOB, mailbox, runAt ? { runAt } : {});
}

export function ensureMailboxJob(
  db: Database,
  kind: string,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  options: EnsureJobOptions = {},
): Promise<void> {
  return writeBatch(db, (tx) => ensureMailboxJobTx(tx, kind, mailbox, options), {
    label: 'mail.sync.schedule',
  });
}

/** Removes the mailbox's queued (not running) jobs of `kind`. */
export async function cancelQueuedJobs(
  tx: Transaction,
  kind: string,
  mailboxId: Id<'mbx'>,
): Promise<void> {
  await tx.delete(jobs).where(and(forMailbox(kind, mailboxId), eq(jobs.status, 'queued')));
}

/** Whether another claim of `kind` for the mailbox is running with a live lease. */
export async function otherRunning(
  db: Database,
  kind: string,
  mailboxId: Id<'mbx'>,
  selfId: Id<'job'>,
): Promise<boolean> {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        forMailbox(kind, mailboxId),
        eq(jobs.status, 'running'),
        ne(jobs.id, selfId),
        sql`${jobs.leaseExpiresAt} > now()`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}
