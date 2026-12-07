// SPDX-License-Identifier: AGPL-3.0-only

// The sync engine as the mail module sees it: job kinds (sync, purge, write-back, snooze wake,
// the self-healing scheduler), the removal and resync commands, the triage commands, the
// provider hooks (on-demand bodies and blobs, provider search) and the post-restore hook.
import { MAIL_COMMANDS, RemoveMailboxPayload, ResyncMailboxPayload } from '@cophrase/contracts';
import {
  runInBackground,
  runInteractive,
  type Database,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ProviderError } from '@cophrase/mail-providers';
import {
  ServerError,
  defineCommand,
  type CommandDefinition,
  type JobDefinition,
  type WorkspaceLimitSource,
  type WorkspacePolicy,
} from '@cophrase/server';
import { and, eq, isNull, lt, notInArray, sql } from 'drizzle-orm';
import { accessibleMailboxes } from '../access.ts';
import { pausedByLimit } from '../limits.ts';
import { RECONNECT_EXPIRY_JOB, reconnectExpiryJob } from './reconnect.ts';
import type {
  FetchAttachmentsFn,
  FetchBlobFn,
  FetchBodyFn,
  FetchHeadersFn,
  MailModuleOptions,
  ProviderSearchFn,
} from '../options.ts';
import { saveSyncState, setMailboxStatus } from '../repository.ts';
import {
  labelMirrors,
  labels,
  mailboxes,
  syncStates,
  triageEffects,
  writebackOps,
} from '../schema.ts';
import { triageCommands } from '../triage/commands.ts';
import { ensureSnoozeWakeTx, orphanedSnoozes, wakeSnoozes } from '../triage/snooze.ts';
import { orphanedWriteback, runWriteback, type WritebackSettings } from '../writeback/job.ts';
import { platformNotifier, type WritebackNotifier } from '../writeback/notify.ts';
import {
  throttledWrite,
  USER_ACTED,
  withPriority,
  WRITE_THROTTLE_SYNC_HOLD_MS,
} from './adapters.ts';
import {
  SyncEngine,
  SYNCABLE,
  loadMailbox,
  type NotifyChanges,
  type SyncEngineOptions,
} from './engine.ts';
import { RevokeRetryError } from '../credentials.ts';
import { dropMailboxHistory, purgeMailbox } from './purge.ts';
import { sendCheckInSummaries } from '../notify/check-in.ts';
import {
  PURGE_JOB,
  SCHEDULER_JOB,
  SNOOZE_WAKE_JOB,
  SYNC_JOB,
  WRITEBACK_JOB,
  DRAFTS_JOB,
  IDENTITIES_JOB,
  SEND_JOB,
  CALENDAR_JOBS,
  CALENDAR_JOB_KEYS,
  calendarJob,
  cancelQueuedJobs,
  ensureKeyedJobTx,
  ensureMailboxJob,
  ensureMailboxJobTx,
  otherRunning,
  type MailboxJobPayload,
} from './schedule.ts';
import { composeJobs } from '../compose.ts';
import { createLabelMirrorJob, LABEL_MIRROR_JOB } from '../mirrors/index.ts';
import { resumeSends } from '../send/job.ts';
import { PUSH_JOB, PushSync, type PushSettings } from '../push/service.ts';

export * from './adapters.ts';
export * from './engine.ts';
export * from './purge.ts';
export * from './schedule.ts';
export * from './token-bucket.ts';

export interface MailSyncOptions extends SyncEngineOptions {
  /** How often every mailbox's sync job is checked for (self-healing). Default 60 s. */
  schedulerIntervalMs?: number;
  /** Write-back tuning (batch size, retry and stale windows). */
  writeback?: WritebackSettings;
  /** Triage ops are due this long after their command (batching, undo window). Default 2 s. */
  writebackDelayMs?: number;
  /**
   * Records write-back failure and snooze-wake notices (the platform notification writer).
   * Default: none are stored.
   */
  notifier?: WritebackNotifier;
  /**
   * Push sync (optional): provider subscriptions, their public endpoints and
   * the longer poll interval while one is live. Off when omitted (polling only).
   */
  push?: PushSettings;
  /**
   * The workspace's limits (the host's limit source): a member's mailboxes beyond the count,
   * newest-linked first, stop syncing until the limits allow them again; their data stays.
   * Default: no limits.
   */
  limits?: WorkspaceLimitSource;
  /**
   * The host's workspace policy: a suspended workspace's mailboxes make no provider calls until
   * it is usable again (their data stays). Default: none (every workspace syncs).
   */
  workspacePolicy?: Pick<WorkspacePolicy, 'access'>;
}

/** How often a mailbox paused by its workspace's limits checks whether it may sync again. */
export const LIMIT_PAUSE_RECHECK_MS = 5 * 60_000;

/** Actor for status changes account removal makes. */
export const ACCOUNT_REMOVAL_ACTOR = 'system:account-removal';

/** Triage effects (undo, revert, compare-and-set) are kept this long. */
export const EFFECT_RETENTION_MS = 7 * 86_400_000;

export interface MailSync {
  engine: SyncEngine;
  /** Push sync, when configured (`MailSyncOptions.push`). */
  push: PushSync | null;
  jobs: Record<string, JobDefinition>;
  commands: readonly CommandDefinition[];
  /** Provider hooks for the mail module; usable once `attach` gave them the database. */
  fetchBody: FetchBodyFn;
  fetchAttachments: FetchAttachmentsFn;
  fetchBlob: FetchBlobFn;
  providerSearch: ProviderSearchFn;
  fetchHeaders: FetchHeadersFn;
  /** Gives the engine its database and, for compose jobs, the mail module's options. */
  attach(db: Database, options?: MailModuleOptions): void;
  /**
   * Account removal: unlinks and purges every mailbox the user owns (provider grants revoked
   * first). One bounded run; call again until done.
   */
  unlinkUser(
    db: Database,
    scope: {
      organizationId: ScopeOrganizationId;
      userId: Id<'usr'>;
      signal: AbortSignal;
      lastAttempt?: boolean;
      keptMailboxes?: ReadonlySet<Id<'mbx'>>;
    },
    notify?: NotifyChanges,
  ): Promise<{ done: boolean }>;
  /** After a rebuilt database restored the local-data backup: re-sync every mailbox. Idempotent. */
  afterRestore(db: Database): Promise<void>;
  close(): Promise<void>;
}

function organizationOf(value: unknown): Id<'org'> {
  const organizationId = (value as { organizationId?: unknown } | null)?.organizationId;
  if (typeof organizationId !== 'string' || !organizationId.startsWith('org_')) {
    throw new Error('snooze wake job without an organization id');
  }
  return organizationId as Id<'org'>;
}

function payloadOf(value: unknown): MailboxJobPayload {
  const mailboxId = (value as { mailboxId?: unknown } | null)?.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('mail job without a mailbox id');
  }
  return { mailboxId: mailboxId as Id<'mbx'> };
}

export function createMailSync(options: MailSyncOptions): MailSync {
  const engine = new SyncEngine(options);
  const now = options.now ?? Date.now;
  const push = options.push
    ? new PushSync(engine, { ...(options.now ? { now: options.now } : {}), ...options.push })
    : null;
  let attached: Database | undefined;
  const database = () => {
    if (!attached) throw new Error('The mail sync engine is not attached to a database');
    return attached;
  };

  const syncJob: JobDefinition = {
    maxAttempts: 20,
    async handle({ db, job, signal, log, notifyChanges, now: clock }) {
      const { mailboxId } = payloadOf(job.payload);
      if (engine.isRunning(mailboxId) || (await otherRunning(db, SYNC_JOB, mailboxId, job.id)))
        return;
      if (options.workspacePolicy) {
        const current = await loadMailbox(db, mailboxId);
        if (
          current &&
          SYNCABLE.has(current.status) &&
          (await options.workspacePolicy.access(db, current.organizationId)).state === 'suspended'
        ) {
          // The workspace is suspended: no provider calls; look again later.
          await ensureMailboxJob(db, SYNC_JOB, current, {
            runAt: new Date(now() + LIMIT_PAUSE_RECHECK_MS),
            exceptJobId: job.id,
          });
          return;
        }
      }
      if (options.limits) {
        const current = await loadMailbox(db, mailboxId);
        if (
          current &&
          SYNCABLE.has(current.status) &&
          ((await pausedByLimit(options.limits, db, current)) ||
            ((await options.limits.pausesSync?.(db, current.organizationId, clock())) ?? false))
        ) {
          // Over the workspace's mailbox count, or the limit source pauses the workspace's sync: no
          // provider calls; look again later.
          await ensureMailboxJob(db, SYNC_JOB, current, {
            runAt: new Date(now() + LIMIT_PAUSE_RECHECK_MS),
            exceptJobId: job.id,
          });
          return;
        }
      }
      const startedAt = now();
      const result = await engine.syncMailbox(db, mailboxId, {
        signal,
        notify: notifyChanges,
        log,
      });
      const mailbox = await loadMailbox(db, mailboxId);
      if (mailbox) {
        log.debug?.(
          {
            mailboxId,
            delayMs: result.delayMs,
            syncRate: Math.round(engine.bucket(mailbox).syncRate * 10) / 10,
          },
          'mailbox sync run',
        );
      }
      if (!mailbox || !SYNCABLE.has(mailbox.status)) return;
      // A re-link resumes a write-back queue paused by revoked credentials.
      if (await hasQueuedWriteback(db, mailboxId)) {
        await ensureMailboxJob(db, WRITEBACK_JOB, mailbox, { besideRunning: true });
      }
      // And a send queue paused by it.
      await resumeSends(db, mailbox);
      if (result.delayMs === null) return;
      // Push: sooner when a notification came in during the run, slower while one is live.
      const delayMs =
        push && result.idle
          ? await push.nextPollDelay(db, mailbox, 'mail', result.delayMs, startedAt)
          : result.delayMs;
      await ensureMailboxJob(db, SYNC_JOB, mailbox, {
        runAt: new Date(now() + delayMs),
        exceptJobId: job.id,
      });
    },
  };

  const notifier = options.notifier ?? platformNotifier;
  const writebackJob: JobDefinition = {
    maxAttempts: 20,
    // A keypress waits on it: never queued behind a long sync run.
    interactive: true,
    async handle({ db, job, signal, log, notifyChanges }) {
      const { mailboxId } = payloadOf(job.payload);
      const mailbox = await loadMailbox(db, mailboxId);
      if (!mailbox) return;
      if (await otherRunning(db, WRITEBACK_JOB, mailboxId, job.id)) {
        // One run per mailbox: check back shortly (the running one may finish before it sees
        // an op queued meanwhile).
        await ensureMailboxJob(db, WRITEBACK_JOB, mailbox, {
          runAt: new Date(now() + 1000),
          exceptJobId: job.id,
          besideRunning: true,
        });
        return;
      }
      // Someone is waiting: on the embedded database these statements go ahead of sync's
      // (the runner already runs interactive kinds in that lane; explicit for direct callers).
      const result = await runInteractive(() =>
        runWriteback(
          db,
          mailboxId,
          {
            ...options.writeback,
            adapterFor: (database, row) => engine.adapterFor(database, row),
            onThrottled: (retryAfterMs, throttle) => {
              // Too many requests in flight: the adapter's gate already made room.
              if (throttle === 'concurrency') return;
              const bucket = engine.bucket(mailbox);
              if (throttledWrite(bucket, retryAfterMs)) {
                log.info(
                  {
                    mailboxId,
                    holdMs: Math.max(retryAfterMs ?? 0, WRITE_THROTTLE_SYNC_HOLD_MS),
                    syncRate: Math.round(bucket.syncRate * 10) / 10,
                  },
                  'write-back throttled: holding sync',
                );
              }
            },
            syncRate: () => engine.bucket(mailbox).syncRate,
            dropAdapter: (id) => engine.dropAdapter(id),
            notifier,
            now,
          },
          {
            mailbox,
            lease: { jobId: job.id, token: job.leaseToken ?? '' },
            signal,
            notify: notifyChanges,
            log,
          },
        ),
      );
      // Sent: sync's yield to the keypress ends unless a write is still in its undo window, and
      // its hold ends once no write waits out a rate refusal.
      const waiting = result.nextAt !== null && result.throttledPending !== true;
      if (!waiting) engine.existingBucket(mailboxId)?.writesSent(result.throttledPending === true);
      if (result.nextAt) {
        await ensureMailboxJob(db, WRITEBACK_JOB, mailbox, {
          runAt: result.nextAt,
          exceptJobId: job.id,
        });
      }
    },
  };

  const wakeJob: JobDefinition = {
    maxAttempts: 20,
    async handle({ db, job, signal, notifyChanges }) {
      const organizationId = organizationOf(job.payload);
      const next = await wakeSnoozes(db, organizationId, {
        now,
        notifier,
        signal,
        notify: notifyChanges,
      });
      if (next) {
        await db.transaction((tx) =>
          ensureSnoozeWakeTx(tx, organizationId, next, { exceptJobId: job.id }),
        );
      }
    },
  };

  // Compose: send, draft push, follow-ups and identities (src/compose.ts).
  let moduleOptions: MailModuleOptions | null = null;
  const compose = composeJobs({ engine, notifier, now, moduleOptions: () => moduleOptions });
  // Label mirrors: app labels copied to Gmail as `AI/<name>` (src/mirrors/).
  const mirrorJob = createLabelMirrorJob({ engine, now });

  const purgeJob: JobDefinition = {
    maxAttempts: 20,
    async handle({ db, job, signal, log, notifyChanges }) {
      const { mailboxId } = payloadOf(job.payload);
      await engine.dropAdapter(mailboxId);
      // Push subscriptions stop first, while the credential is still there.
      const removing = push ? await loadMailbox(db, mailboxId) : undefined;
      if (push && removing?.status === 'removing') await push.removeAll(db, removing, log, signal);
      const done = await purgeMailbox(db, mailboxId, {
        log,
        credentials: options.credentials,
        ...(options.blobCache ? { blobCache: options.blobCache } : {}),
        signal,
        deadline: now() + (options.runBudgetMs ?? 20_000),
        notify: notifyChanges,
      });
      const mailbox = await loadMailbox(db, mailboxId);
      if (!done && mailbox) await ensureMailboxJob(db, PURGE_JOB, mailbox, { exceptJobId: job.id });
      // Gone: its pacing state (buckets, gates) goes too.
      if (!mailbox) await engine.forgetMailbox(mailboxId);
    },
  };

  const schedulerJob: JobDefinition = {
    schedule: { everyMs: options.schedulerIntervalMs ?? 60_000 },
    async handle({ db, notifyChanges }) {
      // Only mailboxes that lost their job (a crash, an exhausted retry) need one.
      const pending = (kind: string) =>
        sql`not exists (select 1 from public.jobs j where j.kind = ${kind}
          and j.payload->>'mailboxId' = m.id and j.status in ('queued', 'running'))`;
      type Row = { id: Id<'mbx'>; organizationId: Id<'org'>; status: string };
      const result: unknown = await db.execute(sql`
        select m.id, m.organization_id as "organizationId", m.status from mail.mailboxes m
        where (m.status = 'removing' and ${pending(PURGE_JOB)})
           or (m.status in ('connecting', 'syncing', 'ready', 'error') and ${pending(SYNC_JOB)})`);
      const rows = (result as { rows: Row[] }).rows;
      for (const mailbox of rows) {
        if (mailbox.status === 'removing') await ensureMailboxJob(db, PURGE_JOB, mailbox);
        else await ensureMailboxJob(db, SYNC_JOB, mailbox);
      }
      // Write-back queues and snoozes whose job was lost.
      for (const mailbox of await orphanedWriteback(db, WRITEBACK_JOB)) {
        await ensureMailboxJob(db, WRITEBACK_JOB, mailbox);
      }
      for (const { organizationId, at } of await orphanedSnoozes(db)) {
        await db.transaction((tx) => ensureSnoozeWakeTx(tx, organizationId, at));
      }
      // Compose kinds, and calendar kinds whose module registered a self-heal check.
      const selfHealing = [
        ...[...compose, mirrorJob].map((job) => ({
          kind: job.kind,
          orphaned: (database: Database, at: Date) => job.orphaned(database, at),
        })),
        ...Object.values(CALENDAR_JOBS).flatMap((kind) => {
          const orphaned = calendarJob(kind)?.orphaned;
          return orphaned ? [{ kind, orphaned }] : [];
        }),
      ];
      for (const job of selfHealing) {
        for (const orphan of await job.orphaned(db, new Date(now()))) {
          await db.transaction((tx) =>
            ensureKeyedJobTx(
              tx,
              job.kind,
              orphan.key,
              orphan.organizationId,
              orphan.runAt ? { runAt: orphan.runAt } : {},
            ),
          );
        }
      }
      // One summary per passed check-in (src/notify/check-in.ts).
      for (const sent of await sendCheckInSummaries(db, new Date(now()))) {
        notifyChanges(sent.organizationId, sent.seq);
      }
      // Undo history is kept for a week.
      await db
        .delete(triageEffects)
        .where(lt(triageEffects.createdAt, new Date(now() - EFFECT_RETENTION_MS)));
    },
  };

  /**
   * Takes a mailbox out of service for removal: `removing` (it leaves every view at once),
   * nothing more queued for the provider, a purge job queued, and its adapter dropped.
   */
  async function markRemoving(
    tx: Transaction,
    ref: { id: Id<'mbx'>; organizationId: Id<'org'> },
    actor: string,
  ): Promise<void> {
    const mailbox = await loadMailbox(tx, ref.id);
    if (mailbox?.status !== 'removing') {
      await setMailboxStatus(tx, ref, 'removing', { actor });
    }
    await cancelQueuedJobs(tx, SYNC_JOB, ref.id);
    // Nothing more goes to the provider; a running write-back finds its ops gone and writes
    // nothing (it completes only ops still in flight under its lease).
    await cancelQueuedJobs(tx, WRITEBACK_JOB, ref.id);
    await tx.delete(writebackOps).where(eq(writebackOps.mailboxId, ref.id));
    // Nor sends, draft pushes or identity refreshes.
    for (const kind of [SEND_JOB, DRAFTS_JOB, IDENTITIES_JOB, LABEL_MIRROR_JOB, PUSH_JOB]) {
      await cancelQueuedJobs(tx, kind, ref.id);
    }
    // Nor calendar work keyed by the mailbox (its rows go through the purge hook).
    for (const [kind, key] of Object.entries(CALENDAR_JOB_KEYS)) {
      if (key === 'mailboxId') await cancelQueuedJobs(tx, kind, ref.id);
    }
    await ensureMailboxJobTx(tx, PURGE_JOB, ref);
    // A running sync sees `removing` at its next step; this also ends its in-flight calls.
    void runInBackground(() => engine.dropAdapter(ref.id));
  }

  const removeMailbox = defineCommand({
    type: MAIL_COMMANDS.remove,
    apiScope: 'person',
    payload: RemoveMailboxPayload,
    async handle(ctx, payload, tx) {
      const readable = await accessibleMailboxes(ctx, tx, {
        includeRemoving: true,
        right: 'administer',
      });
      if (!readable.some((mailbox) => mailbox.id === payload.mailboxId)) {
        throw new ServerError('not_found', 'Mailbox not found', { mailboxId: payload.mailboxId });
      }
      await markRemoving(
        tx,
        { id: payload.mailboxId, organizationId: ctx.organizationId },
        ctx.actor,
      );
      return { mailboxId: payload.mailboxId };
    },
  });

  /**
   * Account removal's unlink step for one user (the mail module's `dataLifecycle.unlink`): each
   * mailbox they own is taken out of service, its provider grant revoked (best effort, before
   * the purge deletes the stored credential) and purged here, in this run's budget. Resolves
   * done once none is left.
   */
  async function unlinkUser(
    db: Database,
    scope: {
      organizationId: ScopeOrganizationId;
      userId: Id<'usr'>;
      signal: AbortSignal;
      lastAttempt?: boolean;
      keptMailboxes?: ReadonlySet<Id<'mbx'>>;
    },
    notify?: NotifyChanges,
  ): Promise<{ done: boolean }> {
    const owned = await db
      .select({ id: mailboxes.id, organizationId: mailboxes.organizationId })
      .from(mailboxes)
      .where(
        organizationScope(scope.organizationId).where(
          mailboxes,
          eq(mailboxes.ownerType, 'user'),
          eq(mailboxes.ownerUserId, scope.userId),
        ),
      );
    for (const ref of owned) {
      scope.signal.throwIfAborted();
      // A mailbox a module keeps (a delegated one passing to a successor) stays linked.
      if (scope.keptMailboxes?.has(ref.id)) continue;
      await db.transaction((tx) => markRemoving(tx, ref, ACCOUNT_REMOVAL_ACTOR));
      // A grant the provider could not revoke for now is tried again (the removal job's
      // attempts) before its credential is deleted; the last attempt goes on without it.
      if ((await options.credentials.revoke?.(ref.id)) === 'retry' && !scope.lastAttempt) {
        throw new RevokeRetryError();
      }
      await engine.dropAdapter(ref.id);
      const done = await purgeMailbox(db, ref.id, {
        credentials: options.credentials,
        ...(options.blobCache ? { blobCache: options.blobCache } : {}),
        signal: scope.signal,
        deadline: now() + (options.runBudgetMs ?? 20_000),
        ...(notify ? { notify } : {}),
      });
      if (!done) return { done: false };
      await dropMailboxHistory(db, ref.organizationId, ref.id);
      await engine.forgetMailbox(ref.id);
    }
    return { done: true };
  }

  const resyncMailbox = defineCommand({
    type: MAIL_COMMANDS.resync,
    apiScope: 'settings',
    payload: ResyncMailboxPayload,
    async handle(ctx, payload, tx) {
      const readable = await accessibleMailboxes(ctx, tx, { right: 'administer' });
      if (!readable.some((mailbox) => mailbox.id === payload.mailboxId)) {
        throw new ServerError('not_found', 'Mailbox not found', { mailboxId: payload.mailboxId });
      }
      const ref = { id: payload.mailboxId, organizationId: ctx.organizationId };
      // A new generation: a run in flight can no longer write (its cursor or listing would
      // otherwise come back). Locked in the same order as the engine's write guard.
      const [current] = await tx
        .select({ backfillState: syncStates.backfillState })
        .from(syncStates)
        .where(
          organizationScope(ctx).where(
            syncStates,
            and(
              eq(syncStates.mailboxId, payload.mailboxId),
              eq(syncStates.resource, 'mail'),
              isNull(syncStates.folderId),
            ),
          ),
        )
        .for('update');
      const generation =
        Number((current?.backfillState as { generation?: number } | null)?.generation ?? 0) + 1;
      // A full pass from fresh cursors; it re-lists and sweeps, keeping bodies and app data.
      await tx
        .update(syncStates)
        .set({ cursor: null, backfillState: null, status: 'pending', updatedAt: sql`now()` })
        .where(
          organizationScope(ctx).where(syncStates, eq(syncStates.mailboxId, payload.mailboxId)),
        );
      await saveSyncState(
        tx,
        ref,
        {},
        { backfillState: { phase: 'init', generation }, errorCode: null, failureCount: 0 },
        { actor: ctx.actor },
      );
      const mailbox = await loadMailbox(tx, payload.mailboxId);
      if (mailbox && mailbox.status !== 'syncing') {
        await setMailboxStatus(tx, ref, 'syncing', { actor: ctx.actor });
      }
      await ensureMailboxJobTx(tx, SYNC_JOB, ref);
      return { mailboxId: payload.mailboxId };
    },
  });

  async function withAdapter<T>(
    mailboxId: Id<'mbx'>,
    fn: (adapter: Awaited<ReturnType<SyncEngine['adapterFor']>>) => Promise<T>,
  ): Promise<T | null> {
    const db = database();
    const mailbox = await loadMailbox(db, mailboxId);
    if (!mailbox || mailbox.status === 'removing' || mailbox.status === 'reconnect_required')
      return null;
    try {
      // A user is waiting: ahead of background sync in the mailbox's token bucket.
      return await withPriority(async () => fn(await engine.adapterFor(db, mailbox)));
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'not_found') return null;
      throw error;
    }
  }

  return {
    engine,
    push,
    unlinkUser,
    jobs: {
      ...push?.jobs(),
      [SYNC_JOB]: syncJob,
      [PURGE_JOB]: purgeJob,
      [WRITEBACK_JOB]: writebackJob,
      [SNOOZE_WAKE_JOB]: wakeJob,
      [SCHEDULER_JOB]: schedulerJob,
      ...Object.fromEntries(compose.map((job) => [job.kind, job.definition])),
      [LABEL_MIRROR_JOB]: mirrorJob.definition,
      // Unreconnected mailboxes purged after the workspace's period (when its limits set one).
      ...(options.limits
        ? { [RECONNECT_EXPIRY_JOB]: reconnectExpiryJob({ limits: options.limits, markRemoving }) }
        : {}),
    },
    commands: [
      removeMailbox,
      resyncMailbox,
      ...triageCommands({
        now,
        notifier,
        ...(options.writebackDelayMs !== undefined ? { dueDelayMs: options.writebackDelayMs } : {}),
        // The user acted: the mailbox's sync makes room for the write before its first attempt.
        onWritesQueued: (mailboxIds) => {
          for (const id of mailboxIds) {
            engine
              .existingBucket(id)
              ?.userActed(USER_ACTED.yieldMs, USER_ACTED.yieldEveryMs, USER_ACTED.calmMs);
          }
        },
      }),
    ],
    fetchBody: (request) =>
      withAdapter(request.mailboxId, (adapter) => adapter.getBody(request.providerMessageId)),
    fetchAttachments: async (request) =>
      (await withAdapter(request.mailboxId, async (adapter) =>
        adapter.listAttachments ? adapter.listAttachments(request.providerMessageId) : null,
      )) ?? null,
    fetchBlob: (request) =>
      withAdapter(request.mailboxId, (adapter) =>
        adapter.getAttachment(request.providerMessageId, request.attachment),
      ),
    fetchHeaders: async (request) =>
      (await withAdapter(request.mailboxId, async (adapter) =>
        adapter.getHeaders ? adapter.getHeaders(request.providerMessageId) : null,
      )) ?? null,
    providerSearch: async (request) =>
      (await withAdapter(
        request.mailboxId,
        async (adapter) => (await adapter.search(request.query, { limit: request.limit })).messages,
      )) ?? [],
    attach(db, options) {
      attached = db;
      if (options) moduleOptions = options;
      engine.setDomainEvents(options?.domainEvents);
    },
    async afterRestore(db) {
      // Mailboxes come back from the backup; their mail, folders and cursors do not.
      const rows = await db.select().from(mailboxes);
      for (const mailbox of rows) {
        const ref = { id: mailbox.id, organizationId: mailbox.organizationId };
        if (mailbox.status === 'removing') {
          await ensureMailboxJob(db, PURGE_JOB, ref);
          continue;
        }
        await db.transaction(async (tx) => {
          const inserted = await tx
            .insert(syncStates)
            .values(
              organizationScope(mailbox.organizationId).values({
                mailboxId: mailbox.id,
                resource: 'mail',
              }),
            )
            .onConflictDoNothing()
            .returning({ id: syncStates.id });
          if (inserted.length > 0) {
            await tx.update(mailboxes).set({ messageCount: 0 }).where(eq(mailboxes.id, mailbox.id));
            if (mailbox.status !== 'reconnect_required' && mailbox.status !== 'syncing') {
              await setMailboxStatus(tx, ref, 'syncing');
            }
          }
          if (mailbox.status !== 'reconnect_required') await ensureMailboxJobTx(tx, SYNC_JOB, ref);
        });
      }
      // Label mirrors come back, but their provider label rows re-sync with new ids, so a
      // mirror's recorded label dangles: the mirror job adopts its label again by provider id
      // (and re-applies it), as it does for a label deleted in Gmail.
      const mirrored = await db
        .selectDistinct({ id: mailboxes.id, organizationId: mailboxes.organizationId })
        .from(labelMirrors)
        .innerJoin(labels, eq(labels.id, labelMirrors.labelId))
        .innerJoin(mailboxes, eq(mailboxes.id, labelMirrors.mailboxId))
        .where(
          and(
            eq(labels.syncToProvider, true),
            notInArray(mailboxes.status, ['removing', 'reconnect_required']),
          ),
        );
      for (const ref of mirrored) await ensureMailboxJob(db, LABEL_MIRROR_JOB, ref);
    },
    close: () => engine.close(),
  };
}

async function hasQueuedWriteback(db: Database, mailboxId: Id<'mbx'>): Promise<boolean> {
  const rows = await db
    .select({ id: writebackOps.id })
    .from(writebackOps)
    .where(eq(writebackOps.mailboxId, mailboxId))
    .limit(1);
  return rows.length > 0;
}
