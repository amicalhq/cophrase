// SPDX-License-Identifier: AGPL-3.0-only

// Job runner over the `jobs` table queue (@cophrase/db). It polls `claimJob` for the
// registered kinds, runs each handler outside any transaction while renewing its lease, and
// finishes with `completeJob` or `failJob`. Recurring kinds (`schedule`) keep one queued job
// and enqueue the next run when one finishes.
import {
  claimJob,
  completeJob,
  enqueueJob,
  failJob,
  jobs as jobsTable,
  members,
  organizationScope,
  organizations,
  releaseJob,
  renewLease,
  runInBackground,
  runInteractive,
  users,
  type Database,
  type Executor,
  type Job,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { CommandIdDeriver, CommandRunner } from './commands.ts';
import type { EventHub } from './events.ts';
import type { PublishOptions, ServerModule } from './module.ts';
import type { ServerEvent } from '@cophrase/contracts';

export interface JobLogger {
  debug?: (obj: object, message?: string) => void;
  info: (obj: object, message?: string) => void;
  warn: (obj: object, message?: string) => void;
  error: (obj: object, message?: string) => void;
}

export interface JobContext {
  db: Database;
  job: Job;
  /** Aborted when the lease is lost or the runner stops. */
  signal: AbortSignal;
  log: JobLogger;
  /** Signals clients after the job appended changes (outside a command). */
  notifyChanges: (organizationId: Id<'org'>, seq: string) => void;
  /** The server's modules in load order (blob collection asks each for references). */
  modules: readonly ServerModule[];
  /**
   * The in-process command runner (see `ModuleApi.runCommand`): call outside any transaction.
   * Throws when the runner was started without one (`bootServer` always passes the server's).
   */
  runCommand: CommandRunner;
  /** Keyed in-process command ids (see `ModuleApi.deriveCommandId`). */
  deriveCommandId: CommandIdDeriver;
  /** Publishes a server event (see `EventHub.publish`). */
  publish: (organizationId: Id<'org'>, event: ServerEvent, options?: PublishOptions) => void;
  /**
   * The runner's clock in epoch milliseconds (`JobRunnerOptions.now`, default `Date.now`).
   * Jobs that keep periods (retention, inactivity) read time here so tests can cross them.
   */
  now: () => number;
  /**
   * The server's own mail, when the identity provider supplies one (`ServerIdentity.systemMail`):
   * notices a job sends people (`appUrl` is the origin their links point to). Absent otherwise,
   * and always in the desktop app.
   */
  systemMail?: SystemMail;
}

/** What a mailbox notice tells the mailbox's owner. */
export type MailboxNoticeEvent = 'reconnect_required' | 'purge_soon';

/**
 * The notices the server's own mail sends for jobs, by kind. A package whose jobs send another
 * kind adds it here by declaration merging (`declare module '@cophrase/server'`), as the mailer
 * behind `SystemMail` must render it.
 */
export interface SystemNotices {
  /**
   * A mailbox of the person needs reconnecting (its access was revoked or stopped working) and
   * will be removed from the server, with its data, if it isn't; suppressible.
   */
  'mailbox-notice': {
    to: string;
    event: MailboxNoticeEvent;
    /** The mailbox's address. */
    address: string;
    workspaceName: string;
    /** When its data is purged unless reconnected. */
    purgeAt: Date;
    /** The mailbox settings. */
    url: string;
  };
}

/** One notice: its `kind` and that kind's fields. */
export type SystemNotice = {
  [Kind in keyof SystemNotices]: { kind: Kind } & SystemNotices[Kind];
}[keyof SystemNotices];

/** The server's own mail as jobs see it (`JobContext.systemMail`). */
export interface SystemMail {
  send: (notice: SystemNotice) => Promise<void>;
  /** The origin links in notices point to, without a trailing slash. */
  appUrl: string;
}

/**
 * Where a notice about a member's data goes: their address and the workspace's name, or null
 * when they are no longer a member (or either is gone).
 */
export async function noticeRecipient(
  db: Executor,
  scope: { organizationId: Id<'org'>; userId: Id<'usr'> },
): Promise<{ email: string; workspaceName: string } | null> {
  const [row] = await db
    .select({ email: users.email, workspaceName: organizations.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .innerJoin(organizations, eq(organizations.id, members.organizationId))
    .where(
      organizationScope(scope.organizationId).where(members, eq(members.userId, scope.userId)),
    );
  return row ?? null;
}

export interface JobDefinition {
  handle: (ctx: JobContext) => Promise<void>;
  /** Run every `everyMs`; the first run is due at start. */
  schedule?: { everyMs: number };
  maxAttempts?: number;
  /**
   * Work a user is waiting on (e.g. applying a triage change at the provider): claimed before
   * other due jobs, and in extra slots beyond `concurrency`, so long background runs (a mailbox
   * backfill) never hold it up.
   */
  interactive?: boolean;
  /**
   * Still claimed in an organization a module holds (`ServerModule.heldOrganizations`): the
   * work that holds it, for example. Every other job of such an organization waits.
   */
  runsWhileHeld?: boolean;
}

export interface JobRunnerOptions {
  db: Database;
  jobs: Record<string, JobDefinition>;
  events?: EventHub;
  /**
   * Passed to handlers as `JobContext.modules` (`bootServer` passes the server's). Default
   * none; blob collection then refuses to run rather than see no references.
   */
  modules?: readonly ServerModule[];
  /** The server's command runner, for `JobContext.runCommand` (`bootServer` passes it). */
  runCommand?: CommandRunner;
  /** The server's command id deriver (`bootServer` passes it). */
  deriveCommandId?: CommandIdDeriver;
  /** The clock handlers read (`JobContext.now`). Default `Date.now`. */
  now?: () => number;
  /** The server's own mail for handlers (`JobContext.systemMail`); `bootServer` passes it. */
  systemMail?: SystemMail;
  log?: JobLogger;
  workerId?: string;
  /** Jobs running at once. Default 4. */
  concurrency?: number;
  /** Extra slots only `interactive` kinds may use when the others are full. Default 2. */
  interactiveSlots?: number;
  /** Idle poll interval. Default 1000 ms. */
  pollIntervalMs?: number;
  /** Lease length; renewed every third of it. Default 30 s. */
  leaseMs?: number;
}

export interface JobRunner {
  readonly workerId: string;
  start: () => Promise<void>;
  /** Stops claiming, waits up to `timeoutMs` for running jobs, then aborts them. */
  stop: (timeoutMs?: number) => Promise<void>;
  /** Claims and runs due jobs until none is due (tests and manual runs). */
  drain: () => Promise<number>;
  readonly running: number;
  /**
   * True while started and its claim loop has turned within the last `livenessMs` (default
   * a minute, at least three poll intervals). Health checks read it (`/readyz`).
   */
  alive: (livenessMs?: number) => boolean;
}

/** The abort reason a handler sees when the runner stops; such jobs are released, not failed. */
export class RunnerStopped extends Error {
  constructor() {
    super('job runner stopped');
    this.name = 'RunnerStopped';
  }
}

/** Idle poll interval while interactive job kinds are registered. */
const INTERACTIVE_POLL_MS = 200;

const silentLog: JobLogger = { info: () => {}, warn: () => {}, error: () => {} };

const noCommandRunner: CommandRunner = () =>
  Promise.reject(new Error('This job runner was started without a command runner'));
const noCommandIdDeriver: CommandIdDeriver = () =>
  Promise.reject(new Error('This job runner was started without a command id deriver'));

/** Ensures one queued or running job exists per scheduled kind. Safe across processes. */
export async function ensureScheduledJobs(
  db: Database,
  jobs: Record<string, JobDefinition>,
  delayMs: (kind: string) => number = () => 0,
): Promise<void> {
  for (const [kind, definition] of Object.entries(jobs)) {
    if (!definition.schedule) continue;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`job:${kind}`}, 0))`);
      const [existing] = await tx
        .select({ id: jobsTable.id })
        .from(jobsTable)
        .where(and(eq(jobsTable.kind, kind), inArray(jobsTable.status, ['queued', 'running'])))
        .limit(1);
      if (existing) return;
      await enqueueJob(tx, {
        kind,
        runAt: new Date(Date.now() + delayMs(kind)),
        ...(definition.maxAttempts ? { maxAttempts: definition.maxAttempts } : {}),
      });
    });
  }
}

export function createJobRunner(options: JobRunnerOptions): JobRunner {
  const { db, jobs } = options;
  const kinds = Object.keys(jobs);
  const workerId = options.workerId ?? `worker:${newId('job').slice(4)}`;
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const leaseMs = options.leaseMs ?? 30_000;
  const log = options.log ?? silentLog;
  const inFlight = new Map<Id<'job'>, { promise: Promise<void>; abort: AbortController }>();
  let stopped = true;
  let loop: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  /** When the claim loop last turned; liveness reads it. */
  let lastTurnAt = 0;

  const run = async (job: Job): Promise<void> => {
    const definition = jobs[job.kind];
    const abort = new AbortController();
    const renew = setInterval(
      () => {
        renewLease(db, job, leaseMs)
          .then((owned) => {
            if (!owned) abort.abort(new Error('lease lost'));
          })
          .catch((error: unknown) =>
            log.warn({ err: error, jobId: job.id }, 'lease renewal failed'),
          );
      },
      Math.max(10, Math.floor(leaseMs / 3)),
    );
    renew.unref();
    const entry = { abort, promise: Promise.resolve() };
    inFlight.set(job.id, entry);
    try {
      if (!definition) throw new Error(`No handler for job kind "${job.kind}"`);
      const handle = () =>
        definition.handle({
          db,
          job,
          signal: abort.signal,
          log,
          notifyChanges: (organizationId, seq) =>
            options.events?.notifyChanges(organizationId, seq),
          modules: options.modules ?? [],
          runCommand: options.runCommand ?? noCommandRunner,
          deriveCommandId: options.deriveCommandId ?? noCommandIdDeriver,
          publish: (organizationId, event, publishOptions) =>
            options.events?.publish(organizationId, event, publishOptions),
          now: options.now ?? Date.now,
          ...(options.systemMail ? { systemMail: options.systemMail } : {}),
        });
      // Interactive kinds run (and complete) in the interactive lane: on the embedded database
      // their statements go ahead of background work's.
      const lane = <T>(fn: () => Promise<T>) =>
        definition.interactive ? runInteractive(fn) : fn();
      await lane(handle);
      clearInterval(renew);
      if (!(await lane(() => completeJob(db, job)))) {
        log.warn({ jobId: job.id, kind: job.kind }, 'job finished after its lease was lost');
      }
    } catch (error) {
      clearInterval(renew);
      if (abort.signal.aborted && abort.signal.reason instanceof RunnerStopped) {
        // Shutting down is not the job's failure: give it back without using an attempt.
        const released = await releaseJob(db, job).catch((releaseError: unknown) => {
          log.error({ err: releaseError, jobId: job.id }, 'releasing job failed');
          return false;
        });
        log.info({ jobId: job.id, kind: job.kind, released }, 'job released at shutdown');
        return;
      }
      log.error(
        { event: 'job_failed', err: error, jobId: job.id, kind: job.kind, attempts: job.attempts },
        'job failed',
      );
      await failJob(db, job, error).catch((failError: unknown) =>
        log.error({ err: failError, jobId: job.id }, 'recording job failure failed'),
      );
    } finally {
      clearInterval(renew);
      inFlight.delete(job.id);
      if (definition?.schedule) {
        const everyMs = definition.schedule.everyMs;
        await ensureScheduledJobs(db, { [job.kind]: definition }, () => everyMs).catch(
          (error: unknown) => log.error({ err: error, kind: job.kind }, 'scheduling failed'),
        );
      }
      wake?.();
    }
  };

  const interactiveKinds = kinds.filter((kind) => jobs[kind]?.interactive);
  const interactiveSlots = Math.max(0, options.interactiveSlots ?? 2);
  const held = (options.modules ?? []).flatMap((module) =>
    module.heldOrganizations ? [module.heldOrganizations] : [],
  );
  const claimOptions = {
    kindsRunWhileHeld: kinds.filter((kind) => jobs[kind]?.runsWhileHeld),
    ...(held.length > 0 ? { heldOrganizations: sql.join(held, sql` union all `) } : {}),
  };
  const claimOne = async (): Promise<boolean> => {
    // Interactive kinds first, also in their extra slots; everything else in the normal ones.
    let job =
      interactiveKinds.length > 0 && inFlight.size < concurrency + interactiveSlots
        ? await runInteractive(() =>
            claimJob(db, workerId, interactiveKinds, leaseMs, claimOptions),
          )
        : undefined;
    if (!job && inFlight.size < concurrency) {
      job = await claimJob(db, workerId, kinds, leaseMs, claimOptions);
    }
    if (!job) return false;
    const promise = run(job);
    const entry = inFlight.get(job.id);
    if (entry) entry.promise = promise;
    return true;
  };

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
    });

  const poll = async () => {
    while (!stopped) {
      lastTurnAt = Date.now();
      if (inFlight.size >= concurrency + (interactiveKinds.length > 0 ? interactiveSlots : 0)) {
        await sleep(pollIntervalMs);
        continue;
      }
      let claimed = false;
      try {
        claimed = await claimOne();
      } catch (error) {
        log.error({ err: error }, 'claiming a job failed');
      }
      // A user waits on interactive kinds: look for them more often than for the rest.
      if (!claimed)
        await sleep(
          interactiveKinds.length > 0
            ? Math.min(pollIntervalMs, INTERACTIVE_POLL_MS)
            : pollIntervalMs,
        );
    }
  };

  return {
    workerId,
    get running() {
      return inFlight.size;
    },
    alive(livenessMs = Math.max(60_000, pollIntervalMs * 3)) {
      return !stopped && loop !== undefined && Date.now() - lastTurnAt < livenessMs;
    },
    async start() {
      if (!stopped || kinds.length === 0) return;
      stopped = false;
      lastTurnAt = Date.now();
      // Jobs are background work even when the runner starts from a request handler.
      await runInBackground(() => ensureScheduledJobs(db, jobs));
      loop = runInBackground(poll);
    },
    async stop(timeoutMs = 10_000) {
      stopped = true;
      wake?.();
      await loop;
      loop = undefined;
      const pending = [...inFlight.values()];
      if (pending.length === 0) return;
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([Promise.all(pending.map((entry) => entry.promise)), timedOut]);
      clearTimeout(timer);
      for (const entry of inFlight.values()) entry.abort.abort(new RunnerStopped());
      await Promise.all([...inFlight.values()].map((entry) => entry.promise));
    },
    async drain() {
      let count = 0;
      while (await claimOne()) {
        count += 1;
        await Promise.all([...inFlight.values()].map((entry) => entry.promise));
      }
      return count;
    },
  };
}
