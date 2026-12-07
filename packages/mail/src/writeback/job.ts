// SPDX-License-Identifier: AGPL-3.0-only

// The write-back job: one per mailbox (`mail.writeback:<mailboxId>`), separate from `mail.sync`
// so a backfill never delays a keypress. A run claims due ops in `seq` order, sends them through
// the mailbox's shared adapter (its token bucket's priority lane), and completes each in a small
// transaction; it then schedules itself at the earliest remaining `due_at`.
//
// Lease safety. Ops are marked `in_flight` with the job's lease token in the claim transaction
// before any provider call. Every provider call is preceded by a lease check, and every
// completion transaction re-checks the lease (FOR SHARE on the job row) and only touches ops
// still `in_flight` under this token. A run that lost its lease therefore writes nothing; its
// ops are re-claimed by the next run (any `in_flight` op not under the current token is stale)
// and re-sent, which is safe because every op sets state rather than toggling it. A request the
// dead run already sent may still land at the provider after the new run's (network delay):
// the provider can end at the older value. Settle after the newer op, or the next sync,
// converges local state on what the provider holds; the user's last intent can be lost then.
//
// Outcomes per op: `ok`/`gone` complete it (the attribute is `synced` once no other op targets
// it, then the message is settled: the provider state returned with the write, or a `settle` op
// that re-reads it); transient errors back off (2 s doubling to 5 min, jittered, `Retry-After`
// honoured) for up to 24 h after the command; a throttled write retries on a short schedule first
// (see `throttledDelay`) so it lands within seconds once the provider has room; permanent errors, an exhausted day and a stale
// compare-and-set failure revert the attribute to its base value as `failed`, settle, and notify
// the user. `auth_revoked` pauses the queue (the mailbox needs a re-link; ops stay queued).
import type { Database, Transaction } from '@cophrase/db';
import { jobs, latestSeq } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  ProviderError,
  type MailAdapter,
  type PinnedPlacement,
  type ProviderRefusal,
  WriteStateIncomplete,
  type ProviderWriteState,
  type WriteOp,
  type WriteTarget,
} from '@cophrase/mail-providers';
import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { MailboxRow } from '../mappers.ts';
import {
  applyFlagUpdates,
  deleteMessages,
  deleteUnplacedMessages,
  removePlacements,
  saveSyncState,
  setMailboxStatus,
  type MailboxRef,
} from '../repository.ts';
import { labels, mailboxes, messages, threadStates, threads, writebackOps } from '../schema.ts';
import {
  CredentialFailure,
  credentialReplacedSince,
  credentialWasReplaced,
  runSignal,
} from '../sync/adapters.ts';
import { mailboxAdmins } from '../access-hooks.ts';
import { recomputeThreads } from '../threads.ts';
import type { NotifyChanges } from '../sync/engine.ts';
import type { WritebackNotifier } from './notify.ts';
import {
  allocateSeq,
  baseOf,
  insertSettle,
  targetOf,
  isWrite,
  setFlag,
  setMembership,
  type OpRow,
} from './outbox.ts';
import { lockMessages, type LabelInfo, type MessageState } from './state.ts';

/**
 * Throttled writes retry on a short schedule while the command is younger than this, then on
 * the usual backoff (a throttle that lasts minutes is not one a quick retry gets through).
 */
const THROTTLE_SCHEDULE_MS = 5 * 60_000;

/** The shortest wait before retrying a throttled write, whatever its Retry-After says. */
export const MIN_THROTTLED_DELAY_MS = 500;

/**
 * The wait before retrying a throttled write without a `Retry-After`: 1 s growing ×1.5 per
 * attempt to at most 2.5 s (1, 1.5, 2.25, 2.5 … s), jittered ±25%. A live account refused for
 * 10–20 s after sync stopped, and a schedule growing to 8 s landed writes up to 8 s after Gmail
 * let them in; at 2.5 s an op lands within about 3 s of it, and the first op that lands pulls
 * the others forward (see `#pullForward`). One request per op every 2.5 s is one or two quota
 * units a second, far from hammering, and sync is held meanwhile. A concurrent-request refusal
 * starts at 0.5 s and stops at 4 s: a slot frees as soon as one request in flight finishes, and
 * the adapter's gate has narrowed sync's reads to make room.
 */
export function throttledDelay(
  attempts: number,
  throttle: ProviderRefusal['throttle'],
  random: number,
): number {
  const [first, max] = throttle === 'concurrency' ? [500, 4000] : [1000, 2500];
  const delay = Math.min(max, first * 1.5 ** Math.max(0, attempts - 1));
  return Math.round(delay * (0.75 + 0.5 * random));
}

/** Change-log actor for write-back completions and reverts. */
export const WRITEBACK_ACTOR = 'system:mail-writeback';

export interface WritebackSettings {
  /** Ops claimed per round (one provider call and one completion transaction). Default 100. */
  batchSize?: number;
  /** Work per job run. Default 20 s. */
  runBudgetMs?: number;
  /** Older commands compare-and-set first. Default 10 min. */
  staleAfterMs?: number;
  /** Transient errors give up (and revert) after this long. Default 24 h. */
  giveUpAfterMs?: number;
  /** First retry delay, doubled per attempt. Default 2 s. */
  retryBaseMs?: number;
  /** Longest retry delay. Default 5 min. */
  retryMaxMs?: number;
  /** For tests: deterministic jitter. */
  random?: () => number;
}

export interface WritebackDeps extends WritebackSettings {
  /**
   * A write came back throttled (per item: the adapter did not throw): slow sync down and hold
   * writes briefly, as a throttled call does in the instrumented adapter. `throttle` is the
   * kind when the provider told it (a concurrency refusal needs room, not a slower rate).
   */
  onThrottled?: (retryAfterMs: number | null, throttle?: ProviderRefusal['throttle']) => void;
  /** The mailbox's current sync rate (tokens/s), for the run summary. */
  syncRate?: () => number;
  /** Tests only: runs inside the completion transaction once settles are queued. */
  afterSettlesQueued?: () => Promise<void>;
  adapterFor: (db: Database, mailbox: MailboxRow) => Promise<MailAdapter>;
  dropAdapter?: (mailboxId: Id<'mbx'>) => Promise<void>;
  notifier: WritebackNotifier;
  now: () => number;
}

/** The job lease a run works under. Without `jobId` (tests), only op tokens are checked. */
export interface WritebackLease {
  jobId?: Id<'job'>;
  token: string;
}

export interface WritebackRunOptions {
  lease: WritebackLease;
  /** The mailbox row, when the caller already read it (saves a round trip). */
  mailbox?: MailboxRow;
  signal?: AbortSignal;
  notify?: NotifyChanges;
  log?: {
    warn: (obj: object, message?: string) => void;
    info?: (obj: object, message?: string) => void;
    debug?: (obj: object, message?: string) => void;
  };
}

export interface WritebackRunResult {
  /** When the job should run again; null when nothing is queued (or the queue is paused). */
  nextAt: Date | null;
  /** True when `auth_revoked` paused the queue. */
  paused: boolean;
  /** Set when writes refused for their rate are still queued (sync stays held for them). */
  throttledPending?: true;
}

/** The lease is gone: a newer claim owns the job. Nothing more may be written. */
export class LeaseLost extends Error {
  constructor() {
    super('write-back lease lost');
    this.name = 'LeaseLost';
  }
}

/** A write op without its id and targets (distributive over the op union). */
type OpShape = WriteOp extends infer O
  ? O extends WriteOp
    ? Omit<O, 'id' | 'targets'>
    : never
  : never;

type Outcome =
  | { status: 'ok'; state?: ProviderWriteState; placement?: PinnedPlacement }
  | { status: 'gone' }
  | {
      status: 'retry';
      code: string;
      retryAfterMs: number | null;
      refusal?: ProviderRefusal;
      /** Never sent (an earlier request of its op was throttled): not a refusal of its own. */
      notSent?: true;
    }
  | { status: 'fail'; code: string; refusal?: ProviderRefusal };

const TRANSIENT = new Set<ProviderError['code']>([
  'network',
  'rate_limited',
  'provider',
  'auth_expired',
  'cursor_expired',
]);

function classify(error: ProviderError): Outcome {
  const refusal = error.refusal ? { refusal: error.refusal } : {};
  if (TRANSIENT.has(error.code)) {
    return { status: 'retry', code: error.code, retryAfterMs: error.retryAfterMs, ...refusal };
  }
  if (error.code === 'not_found') return { status: 'gone' };
  return { status: 'fail', code: error.code, ...refusal };
}

/** A refusal as log fields (identifiers and numbers only). */
function refusalFields(refusal: ProviderRefusal | undefined): object {
  if (!refusal) return {};
  return {
    httpStatus: refusal.status,
    ...(refusal.reason ? { reason: refusal.reason } : {}),
    ...(refusal.apiStatus ? { apiStatus: refusal.apiStatus } : {}),
    ...(refusal.retryAfterMs !== undefined ? { retryAfterMs: refusal.retryAfterMs } : {}),
    ...(refusal.retryAfterFrom ? { retryAfterFrom: refusal.retryAfterFrom } : {}),
    ...(refusal.quotaLimit ? { quotaLimit: refusal.quotaLimit } : {}),
    ...(refusal.quotaLimitValue !== undefined ? { quotaLimitValue: refusal.quotaLimitValue } : {}),
    ...(refusal.throttle ? { throttle: refusal.throttle } : {}),
  };
}

/**
 * The run summary's key for a refusal: `429 rateLimitExceeded RESOURCE_EXHAUSTED rate`, plus the
 * quota limit when the provider named one.
 */
function refusalKey(refusal: ProviderRefusal): string {
  return [refusal.status, refusal.reason, refusal.apiStatus, refusal.throttle, refusal.quotaLimit]
    .filter((part) => part !== undefined && part !== '')
    .join(' ');
}

const attributeKey = (op: Pick<OpRow, 'messageId' | 'attribute' | 'kind'>) =>
  `${op.messageId}\u0000${isWrite(op) ? op.attribute : 'settle'}`;

/** Checks the lease outside a transaction (before a provider call). */
async function checkLease(db: Database | Transaction, lease: WritebackLease, share = false) {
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

export async function runWriteback(
  db: Database,
  mailboxId: Id<'mbx'>,
  deps: WritebackDeps,
  options: WritebackRunOptions,
): Promise<WritebackRunResult> {
  const signal = options.signal ?? new AbortController().signal;
  return runSignal.run(signal, () =>
    new WritebackRun(db, mailboxId, deps, { ...options, signal }).run(),
  );
}

class WritebackRun {
  readonly #db: Database;
  readonly #mailboxId: Id<'mbx'>;
  readonly #deps: WritebackDeps;
  readonly #options: WritebackRunOptions & { signal: AbortSignal };
  #mailbox!: MailboxRow;
  #ref!: MailboxRef;
  #labels = new Map<Id<'lbl'>, LabelInfo>();
  /** The claimed ops' messages (loaded in the claim transaction). */
  #messageRows: { id: Id<'msg'>; providerMessageId: string; rfcMessageId: string | null }[] = [];
  /** When the claim transaction last verified the lease (see #beforeCall). */
  #leaseCheckedAt = 0;
  /** Per-run counters and the slowest keypress → committed time (the summary line). */
  readonly #stats = {
    rounds: 0,
    writes: 0,
    settles: 0,
    ok: 0,
    gone: 0,
    retried: 0,
    /** Of the retried, never sent (an earlier request of their op was throttled). */
    notSent: 0,
    failed: 0,
    providerMs: 0,
    maxTotalMs: 0,
  };
  /** Provider refusals of this run's ops, by kind (the summary line). */
  readonly #refusals = new Map<string, number>();
  #maxRetryAfterMs: number | null = null;

  constructor(
    db: Database,
    mailboxId: Id<'mbx'>,
    deps: WritebackDeps,
    options: WritebackRunOptions & { signal: AbortSignal },
  ) {
    this.#db = db;
    this.#mailboxId = mailboxId;
    this.#deps = deps;
    this.#options = options;
  }

  get #now(): Date {
    return new Date(this.#deps.now());
  }

  async run(): Promise<WritebackRunResult> {
    const mailbox =
      this.#options.mailbox ??
      (await this.#db.select().from(mailboxes).where(eq(mailboxes.id, this.#mailboxId)))[0];
    // Removal purges the ops; a mailbox waiting for a re-link keeps them queued (paused).
    if (!mailbox || mailbox.status === 'removing') return { nextAt: null, paused: false };
    if (mailbox.status === 'reconnect_required') return { nextAt: null, paused: true };
    this.#mailbox = mailbox;
    this.#ref = { id: mailbox.id, organizationId: mailbox.organizationId };
    const startedAt = this.#deps.now();
    const deadline = startedAt + (this.#deps.runBudgetMs ?? 20_000);
    let paused = false;
    try {
      for (;;) {
        this.#options.signal.throwIfAborted();
        const claimed = await this.#claim();
        if (claimed.length === 0) break;
        this.#stats.rounds += 1;
        paused = await this.#process(claimed);
        if (paused) return { nextAt: null, paused: true };
        if (this.#deps.now() >= deadline) break;
      }
      const { nextAt, throttledPending } = await this.#nextDue();
      return { nextAt, paused: false, ...(throttledPending ? { throttledPending } : {}) };
    } finally {
      if (this.#stats.rounds > 0) {
        // One metric-like line per run with work (ids and counts only).
        this.#options.log?.info?.(
          {
            mailboxId: this.#mailboxId,
            ...this.#stats,
            ...(this.#refusals.size > 0
              ? {
                  refusals: Object.fromEntries(this.#refusals),
                  ...(this.#maxRetryAfterMs !== null
                    ? { maxRetryAfterMs: this.#maxRetryAfterMs }
                    : {}),
                }
              : {}),
            runMs: this.#deps.now() - startedAt,
            ...(this.#deps.syncRate
              ? { syncRate: Math.round(this.#deps.syncRate() * 10) / 10 }
              : {}),
            paused,
          },
          'write-back run',
        );
      }
    }
  }

  /**
   * Claims due ops: queued ones whose `due_at` passed, plus stale `in_flight` ones (another
   * lease marked them and lost it). At most one op per (message, attribute) per round, the
   * earliest in `seq`, so ops on one attribute reach the provider in order.
   */
  async #claim(): Promise<OpRow[]> {
    const { lease } = this.#options;
    const now = this.#now;
    return laneTransaction(
      this.#db,
      async (tx) => {
        await checkLease(tx, lease, true);
        const batch = this.#deps.batchSize ?? 100;
        const candidates = await tx
          .select()
          .from(writebackOps)
          .where(
            and(
              eq(writebackOps.mailboxId, this.#mailboxId),
              or(
                and(
                  eq(writebackOps.state, 'queued'),
                  sql`${writebackOps.dueAt} <= ${now.toISOString()}::timestamptz`,
                ),
                and(
                  eq(writebackOps.state, 'in_flight'),
                  sql`${writebackOps.leaseToken} is distinct from ${lease.token}`,
                ),
              ),
            ),
          )
          .orderBy(asc(writebackOps.seq))
          .limit(batch * 2)
          .for('update', { skipLocked: true });
        const seen = new Set<string>();
        const picked: Id<'wbo'>[] = [];
        for (const op of candidates) {
          const key = attributeKey(op);
          if (seen.has(key)) continue;
          seen.add(key);
          picked.push(op.id);
          if (picked.length >= batch) break;
        }
        if (picked.length === 0) return [];
        const claimed = await tx
          .update(writebackOps)
          .set({
            state: 'in_flight',
            leaseToken: lease.token,
            attempts: sql`${writebackOps.attempts} + 1`,
            updatedAt: sql`now()`,
          })
          .where(inArray(writebackOps.id, picked))
          .returning();
        // What the provider call needs, in the same transaction (one wait for the connection).
        await this.#loadLabels(tx);
        this.#messageRows = await tx
          .select({
            id: messages.id,
            providerMessageId: messages.providerMessageId,
            rfcMessageId: messages.rfcMessageId,
          })
          .from(messages)
          .where(inArray(messages.id, [...new Set(claimed.map((op) => op.messageId))]));
        this.#leaseCheckedAt = this.#deps.now();
        return claimed;
      },
      { label: 'mail.writeback.claim' },
    );
  }

  async #nextDue(): Promise<{ nextAt: Date | null; throttledPending: true | undefined }> {
    const [row] = await this.#db
      .select({
        at: sql<
          string | null
        >`min(case when ${writebackOps.state} = 'queued' then ${writebackOps.dueAt} else now() end)`,
        throttled: sql<
          boolean | null
        >`bool_or(${writebackOps.state} = 'queued' and ${writebackOps.lastErrorCode} = 'rate_limited')`,
      })
      .from(writebackOps)
      .where(eq(writebackOps.mailboxId, this.#mailboxId));
    return {
      nextAt: row?.at ? new Date(row.at) : null,
      throttledPending: row?.throttled ? true : undefined,
    };
  }

  /**
   * A write landed: the provider lets requests in again, so the mailbox's other writes waiting
   * out a rate refusal go now instead of at their scheduled retries (claimed by the next round).
   */
  async #pullForward(): Promise<void> {
    const now = this.#now.toISOString();
    await this.#db
      .update(writebackOps)
      .set({ dueAt: this.#now })
      .where(
        and(
          eq(writebackOps.mailboxId, this.#mailboxId),
          eq(writebackOps.state, 'queued'),
          eq(writebackOps.lastErrorCode, 'rate_limited'),
          sql`${writebackOps.dueAt} > ${now}::timestamptz`,
        ),
      );
  }

  /**
   * Before every provider call: still our lease, not aborted. Right after the claim transaction
   * verified it (within a second, far inside the lease's length), the call may go without
   * another round trip: a lease cannot pass to another worker before it expires, and losing it
   * through renewal aborts the signal.
   */
  async #beforeCall(): Promise<void> {
    this.#options.signal.throwIfAborted();
    if (this.#deps.now() - this.#leaseCheckedAt < 1000) {
      this.#leaseCheckedAt = 0; // once per claim
      return;
    }
    await checkLease(this.#db, this.#options.lease);
  }

  /** One round. Returns true when the queue paused (credentials revoked). */
  async #process(claimed: OpRow[]): Promise<boolean> {
    const messageRows = this.#messageRows;
    const providerIdOf = new Map(messageRows.map((row) => [row.id, row.providerMessageId]));
    const writes = claimed.filter(isWrite);
    const settles = claimed.filter((op) => !isWrite(op));
    const outcomes = new Map<Id<'wbo'>, Outcome>();
    const states = new Map<string, ProviderWriteState>();
    const claimedAt = this.#deps.now();
    let callStart = claimedAt;
    let callEnd = claimedAt;
    try {
      // Inside the try: a credential that cannot even be read pauses the queue too.
      const adapter = await this.#deps.adapterFor(this.#db, this.#mailbox);
      await this.#compareAndSet(adapter, writes, providerIdOf, outcomes);
      callStart = this.#deps.now();
      await this.#write(adapter, writes, providerIdOf, outcomes);
      callEnd = this.#deps.now();
      if (settles.length > 0) {
        await this.#beforeCall();
        const targets = await this.#settleTargets(settles, providerIdOf);
        let read: ProviderWriteState[];
        try {
          read = await adapter.getWriteState(targets);
        } catch (error) {
          if (!(error instanceof WriteStateIncomplete)) throw error;
          // Settle what was read; only the messages not read retry (never taken for gone).
          read = error.states;
          const failed = new Set(error.failed);
          const outcome = classify(error);
          for (const op of settles) {
            if (failed.has(providerIdOf.get(op.messageId) ?? '')) outcomes.set(op.id, outcome);
          }
        }
        for (const state of read) states.set(state.providerMessageId, state);
      }
    } catch (error) {
      const replaced = await credentialWasReplaced(this.#db, this.#mailboxId, error);
      if (
        !replaced &&
        (error instanceof CredentialFailure ||
          (error instanceof ProviderError && error.code === 'auth_revoked'))
      ) {
        await this.#pause(claimed, error);
        return true;
      }
      if (!(error instanceof ProviderError)) throw error; // lease lost, abort: ops stay in flight
      // A call-level failure: every op without an outcome yet gets it. A credential a re-link
      // replaced says nothing about the new one, so the ops are retried on it.
      const outcome = classify(
        replaced ? new ProviderError('network', 'The credential was replaced') : error,
      );
      for (const op of claimed) if (!outcomes.has(op.id)) outcomes.set(op.id, outcome);
    }
    // Throttled writes, per item or by a call-level failure: slow sync down and make room.
    const throttled = writes
      .map((op) => outcomes.get(op.id))
      .filter(
        (outcome): outcome is Extract<Outcome, { status: 'retry' }> =>
          outcome?.status === 'retry' && outcome.code === 'rate_limited',
      );
    if (throttled.length > 0) {
      const retryAfter = throttled.reduce<number | null>(
        (max, outcome) =>
          outcome.retryAfterMs !== null ? Math.max(max ?? 0, outcome.retryAfterMs) : max,
        null,
      );
      // A rate throttle (or one of unknown kind) outweighs concurrency ones; never-sent items
      // carry no refusal of their own and say nothing about the kind.
      const kinds = throttled.filter((o) => !o.notSent).map((o) => o.refusal?.throttle);
      const kind = kinds.some((k) => k !== 'concurrency') ? 'rate' : 'concurrency';
      this.#deps.onThrottled?.(retryAfter, kind);
    }
    if (callEnd === claimedAt) callEnd = this.#deps.now();
    await this.#complete(claimed, outcomes, states, providerIdOf);
    // Writes that waited out a rate refusal landed and none was refused this round: the others
    // still waiting go now.
    const landed = writes.some((op) => {
      const status = outcomes.get(op.id)?.status;
      return op.lastErrorCode === 'rate_limited' && (status === 'ok' || status === 'gone');
    });
    if (landed && throttled.length === 0) await this.#pullForward();
    this.#trace(writes, settles, outcomes, { claimedAt, callStart, callEnd });
    if (this.#options.notify) {
      this.#options.notify(
        this.#ref.organizationId,
        await latestSeq(this.#db, this.#ref.organizationId),
      );
    }
    return false;
  }

  /**
   * Debug line per write op: where its time went, from the command to the committed completion
   * (`waitMs` includes the batching delay; `dueLagMs` is the claim's lag after `due_at`).
   */
  #trace(
    writes: OpRow[],
    settles: OpRow[],
    outcomes: Map<Id<'wbo'>, Outcome>,
    at: { claimedAt: number; callStart: number; callEnd: number },
  ): void {
    const committedAt = this.#deps.now();
    const stats = this.#stats;
    stats.writes += writes.length;
    stats.settles += settles.length;
    stats.providerMs += at.callEnd - at.callStart;
    for (const op of writes) {
      const outcome = outcomes.get(op.id);
      const status = outcome?.status ?? 'retry';
      if (status === 'ok') stats.ok += 1;
      else if (status === 'gone') stats.gone += 1;
      else if (status === 'retry') stats.retried += 1;
      else stats.failed += 1;
      const totalMs = committedAt - op.commandAt.getTime();
      if (status === 'ok' || status === 'gone')
        stats.maxTotalMs = Math.max(stats.maxTotalMs, totalMs);
      const notSent = outcome?.status === 'retry' && outcome.notSent === true;
      // A never-sent op is counted apart: it was not refused itself.
      if (notSent) stats.notSent += 1;
      const refusal = outcome && 'refusal' in outcome ? outcome.refusal : undefined;
      if (refusal) {
        const key = refusalKey(refusal);
        this.#refusals.set(key, (this.#refusals.get(key) ?? 0) + 1);
        if (refusal.retryAfterMs !== undefined) {
          this.#maxRetryAfterMs = Math.max(this.#maxRetryAfterMs ?? 0, refusal.retryAfterMs);
        }
      }
      this.#options.log?.debug?.(
        {
          mailboxId: this.#mailboxId,
          opId: op.id,
          commandId: op.commandId,
          kind: op.kind,
          attribute: op.attribute.startsWith('label:') ? 'label' : op.attribute,
          outcome: status,
          ...(outcome && 'code' in outcome ? { code: outcome.code } : {}),
          ...refusalFields(refusal),
          ...(notSent ? { notSent: true } : {}),
          attempts: op.attempts,
          waitMs: at.claimedAt - op.commandAt.getTime(),
          dueLagMs: at.claimedAt - op.dueAt.getTime(),
          callMs: at.callEnd - at.callStart,
          commitMs: committedAt - at.callEnd,
          totalMs,
        },
        'write-back op',
      );
    }
  }

  async #loadLabels(tx: Transaction): Promise<void> {
    const rows = await tx
      .select({
        id: labels.id,
        mailboxId: labels.mailboxId,
        systemId: labels.systemId,
        type: labels.type,
        isFolder: labels.isFolder,
        providerId: labels.providerId,
        uidvalidity: labels.uidvalidity,
      })
      .from(labels)
      .where(eq(labels.mailboxId, this.#mailboxId));
    this.#labels = new Map(
      rows.map((row) => [
        row.id,
        { ...row, mailboxId: row.mailboxId!, providerId: row.providerId! },
      ]),
    );
  }

  #target(op: OpRow, providerIdOf: Map<string, string>): WriteTarget | null {
    const providerMessageId = providerIdOf.get(op.messageId);
    if (!providerMessageId) return null;
    const folder = op.fromLabelId ? this.#labels.get(op.fromLabelId) : undefined;
    if (op.pinUid !== null && op.pinUidvalidity && folder) {
      return {
        providerMessageId,
        placement: {
          folderProviderId: folder.providerId,
          uidValidity: op.pinUidvalidity,
          uid: String(op.pinUid),
          rfcMessageId: op.pinRfcMessageId,
        },
      };
    }
    return { providerMessageId };
  }

  /**
   * Stale ops (the command is older than 10 min): before every attempt, compare the provider's
   * value of the op's attribute with the op's base. A provider change made meanwhile wins: the
   * op is dropped (handled like a permanent failure). A missing message completes as gone.
   */
  async #compareAndSet(
    adapter: MailAdapter,
    writes: OpRow[],
    providerIdOf: Map<string, string>,
    outcomes: Map<Id<'wbo'>, Outcome>,
  ): Promise<void> {
    const staleAfter = this.#deps.staleAfterMs ?? 10 * 60_000;
    const stale = writes.filter((op) => this.#deps.now() - op.commandAt.getTime() > staleAfter);
    if (stale.length === 0) return;
    const targets = stale.map((op) => this.#target(op, providerIdOf)).filter((t) => t !== null);
    await this.#beforeCall();
    let read: ProviderWriteState[];
    /** Messages the provider did not answer for: their ops retry (never taken for gone). */
    let unread: { ids: Set<string>; outcome: Outcome } | null = null;
    try {
      read = await adapter.getWriteState(targets);
    } catch (error) {
      if (!(error instanceof WriteStateIncomplete)) throw error;
      read = error.states;
      unread = { ids: new Set(error.failed), outcome: classify(error) };
    }
    const found = new Map(read.map((state) => [state.providerMessageId, state]));
    for (const op of stale) {
      const providerMessageId = providerIdOf.get(op.messageId) ?? '';
      if (unread?.ids.has(providerMessageId)) {
        outcomes.set(op.id, unread.outcome);
        continue;
      }
      const state = found.get(providerMessageId);
      if (!state) {
        outcomes.set(op.id, { status: 'gone' });
        continue;
      }
      const value = this.#providerValue(op, state);
      // Already at the op's target (e.g. Gmail's trash dropped INBOX before our own
      // remove-INBOX op ran): nothing to write, not a conflict.
      if (value === targetOf(op)) outcomes.set(op.id, { status: 'ok', state });
      else if (value !== baseOf(op)) outcomes.set(op.id, { status: 'fail', code: 'stale' });
    }
  }

  /** The provider's current value of an op's attribute, comparable with `baseOf(op)`. */
  #providerValue(op: OpRow, state: ProviderWriteState): boolean | string | null {
    if (op.attribute === 'unread' || op.attribute === 'starred') return state.flags[op.attribute];
    const has = (labelId: Id<'lbl'> | null) => {
      const label = labelId ? this.#labels.get(labelId) : undefined;
      return !!label && state.placements.some((p) => p.folderProviderId === label.providerId);
    };
    if (op.kind === 'move') {
      // In the destination: the target holds; still in the source: the base holds.
      if (has(op.labelId)) return op.labelId;
      return has(op.fromLabelId) ? op.fromLabelId : null;
    }
    return has(op.labelId);
  }

  /** Sends the ops without an outcome yet, grouped into adapter ops with identical changes. */
  async #write(
    adapter: MailAdapter,
    writes: OpRow[],
    providerIdOf: Map<string, string>,
    outcomes: Map<Id<'wbo'>, Outcome>,
  ): Promise<void> {
    const pending = writes.filter((op) => !outcomes.has(op.id));
    if (pending.length === 0) return;
    const groups = new Map<string, { op: WriteOp; rows: Map<string, OpRow> }>();
    for (const row of pending) {
      const target = this.#target(row, providerIdOf);
      if (!target) {
        outcomes.set(row.id, { status: 'gone' });
        continue;
      }
      const shaped = this.#shape(row);
      if (!shaped) {
        outcomes.set(row.id, { status: 'fail', code: 'missing_target' });
        continue;
      }
      const group = groups.get(shaped.key) ?? {
        op: { ...shaped.op, id: `op${groups.size}`, targets: [] } as WriteOp,
        rows: new Map<string, OpRow>(),
      };
      group.op.targets.push(target);
      group.rows.set(target.providerMessageId, row);
      groups.set(shaped.key, group);
    }
    if (groups.size === 0) return;
    await this.#prepare(adapter, [...groups.values()]);
    const sendable = [...groups.values()].filter((group) => group.op.targets.length > 0);
    if (sendable.length === 0) return;
    await this.#beforeCall();
    const results = await adapter.applyChanges(sendable.map((group) => group.op));
    const byId = new Map(results.map((result) => [result.opId, result]));
    for (const group of groups.values()) {
      const items = new Map(
        (byId.get(group.op.id)?.items ?? []).map((item) => [item.providerMessageId, item]),
      );
      for (const [providerMessageId, row] of group.rows) {
        const item = items.get(providerMessageId);
        if (!item) {
          // The adapter did not report this target: try again.
          outcomes.set(row.id, { status: 'retry', code: 'provider', retryAfterMs: null });
        } else if (item.status === 'ok') {
          outcomes.set(row.id, {
            status: 'ok',
            ...(item.state ? { state: item.state } : {}),
            ...(item.placement ? { placement: item.placement } : {}),
          });
        } else if (item.status === 'gone') {
          outcomes.set(row.id, { status: 'gone' });
        } else {
          const outcome = classify(item.error);
          outcomes.set(
            row.id,
            item.notSent && outcome.status === 'retry' ? { ...outcome, notSent: true } : outcome,
          );
        }
      }
    }
  }

  /**
   * IMAP moves: before an op's first attempt, the adapter captures the destination's UIDNEXT
   * (`prepareWrites`), and the bound is persisted with the op before anything is sent, so every
   * later attempt (a retry, or a new lease after a crash between COPY and EXPUNGE) carries it.
   * A provider call, so the lease is checked first; the persisting transaction re-checks it and
   * touches only ops still in flight under this lease (ops only, like the claim, so it never
   * waits for a message lock while holding an op lock). Ops whose row is no longer ours are not
   * sent.
   */
  async #prepare(
    adapter: MailAdapter,
    groups: Array<{ op: WriteOp; rows: Map<string, OpRow> }>,
  ): Promise<void> {
    if (!adapter.prepareWrites) return;
    const unbound = groups.filter((g) => g.op.kind === 'move' && !g.op.destinationBound);
    if (unbound.length === 0) return;
    await this.#beforeCall();
    const prepared = await adapter.prepareWrites(unbound.map((g) => g.op));
    const bounds = unbound.flatMap((group, i) => {
      const op = prepared[i];
      return op?.kind === 'move' && op.destinationBound && /^\d+$/.test(op.destinationBound.uidNext)
        ? [{ group, bound: op.destinationBound }]
        : [];
    });
    if (bounds.length === 0) return;
    const { lease } = this.#options;
    const kept = await laneTransaction(
      this.#db,
      async (tx) => {
        await checkLease(tx, lease, true);
        const ours = new Set<Id<'wbo'>>();
        for (const { group, bound } of bounds) {
          const updated = await tx
            .update(writebackOps)
            .set({
              boundUidvalidity: bound.uidValidity,
              boundUidnext: Number(bound.uidNext),
              updatedAt: sql`now()`,
            })
            .where(
              and(
                inArray(
                  writebackOps.id,
                  [...group.rows.values()].map((row) => row.id),
                ),
                eq(writebackOps.state, 'in_flight'),
                eq(writebackOps.leaseToken, lease.token),
              ),
            )
            .returning({ id: writebackOps.id });
          for (const row of updated) ours.add(row.id);
        }
        return ours;
      },
      { label: 'mail.writeback.bound' },
    );
    for (const { group, bound } of bounds) {
      if (group.op.kind === 'move') group.op.destinationBound = bound;
      for (const [providerMessageId, row] of group.rows) {
        if (!kept.has(row.id)) {
          // Not ours any more (removed, or re-claimed): never sent without its bound.
          group.rows.delete(providerMessageId);
          group.op.targets = group.op.targets.filter(
            (t) => t.providerMessageId !== providerMessageId,
          );
          continue;
        }
        row.boundUidvalidity = bound.uidValidity;
        row.boundUidnext = Number(bound.uidNext);
      }
    }
  }

  /** The adapter op for a row (without id and targets) and its grouping key. */
  #shape(row: OpRow): { key: string; op: OpShape } | null {
    const label = row.labelId ? this.#labels.get(row.labelId) : undefined;
    switch (row.kind) {
      case 'set_flag':
        return {
          key: `flags:${row.attribute}:${row.value}`,
          op: { kind: 'set_flags', [row.attribute]: row.value! } as OpShape,
        };
      case 'add_label':
      case 'remove_label':
        if (!label) return null;
        return {
          key: `${row.kind}:${label.providerId}`,
          op: {
            kind: row.kind === 'add_label' ? 'add_labels' : 'remove_labels',
            labelProviderIds: [label.providerId],
          },
        };
      case 'trash':
      case 'untrash':
        return { key: row.kind, op: { kind: row.kind } };
      case 'move': {
        const from = row.fromLabelId ? this.#labels.get(row.fromLabelId) : undefined;
        if (!label || !from) return null;
        // A persisted bound (IMAP) is part of the op: rows with different bounds never share one.
        const bound =
          row.boundUidvalidity !== null && row.boundUidnext !== null
            ? { uidValidity: row.boundUidvalidity, uidNext: String(row.boundUidnext) }
            : undefined;
        return {
          key: `move:${from.providerId}:${label.providerId}:${bound ? `${bound.uidValidity}:${bound.uidNext}` : ''}`,
          op: {
            kind: 'move',
            fromFolderProviderId: from.providerId,
            toFolderProviderId: label.providerId,
            ...(bound ? { destinationBound: bound } : {}),
          },
        };
      }
      case 'settle':
        return null;
    }
  }

  /** Settle targets: the message, pinned where it is now (IMAP needs a placement). */
  async #settleTargets(
    settles: OpRow[],
    providerIdOf: Map<string, string>,
  ): Promise<WriteTarget[]> {
    const ids = [...new Set(settles.map((op) => op.messageId))];
    const memberships = await this.#db.execute(sql`
      select ml.message_id, ml.label_id, ml.uid, m.rfc_message_id from mail.message_labels ml
      join mail.messages m on m.id = ml.message_id
      where ml.message_id in (${sql.join(
        ids.map((id) => sql`${id}`),
        sql`, `,
      )})
        and ml.provider_state = 'synced' and ml.uid is not null`);
    const pins = new Map<string, PinnedPlacement>();
    for (const row of (
      memberships as {
        rows: {
          message_id: string;
          label_id: Id<'lbl'>;
          uid: string | number;
          rfc_message_id: string | null;
        }[];
      }
    ).rows) {
      const label = this.#labels.get(row.label_id);
      if (!label?.uidvalidity || pins.has(row.message_id)) continue;
      pins.set(row.message_id, {
        folderProviderId: label.providerId,
        uidValidity: label.uidvalidity,
        uid: String(row.uid),
        rfcMessageId: row.rfc_message_id,
      });
    }
    return ids
      .filter((id) => providerIdOf.has(id))
      .map((id) => ({
        providerMessageId: providerIdOf.get(id)!,
        ...(pins.has(id) ? { placement: pins.get(id)! } : {}),
      }));
  }

  /** `auth_revoked`: the ops go back to the queue unchanged; the mailbox needs a re-link. */
  async #pause(claimed: OpRow[], error: unknown): Promise<void> {
    const { lease } = this.#options;
    await laneTransaction(this.#db, async (tx) => {
      await checkLease(tx, lease, true);
      // The mailbox row before its ops, as removal takes them.
      const [row] = await tx
        .select({ status: mailboxes.status, credentialRef: mailboxes.credentialRef })
        .from(mailboxes)
        .where(eq(mailboxes.id, this.#mailboxId))
        .for('no key update');
      await tx
        .update(writebackOps)
        .set({
          state: 'queued',
          leaseToken: null,
          attempts: sql`greatest(${writebackOps.attempts} - 1, 0)`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            inArray(
              writebackOps.id,
              claimed.map((op) => op.id),
            ),
            eq(writebackOps.leaseToken, lease.token),
          ),
        );
      if (
        row &&
        row.status !== 'removing' &&
        row.status !== 'reconnect_required' &&
        !credentialReplacedSince(error, row.credentialRef)
      ) {
        await setMailboxStatus(tx, this.#ref, 'reconnect_required');
        const code = error instanceof CredentialFailure ? error.reason : 'auth_revoked';
        await saveSyncState(tx, this.#ref, {}, { errorCode: code });
      }
    });
    await this.#deps.dropAdapter?.(this.#mailboxId);
    this.#options.log?.warn(
      { mailboxId: this.#mailboxId },
      'write-back paused: credentials revoked',
    );
  }

  /**
   * The completion transaction for one round: lease check, messages locked (lock order), then
   * the ops still in flight under this lease. Each op completes, retries or reverts; touched
   * threads are recomputed and failure notices written.
   */
  async #complete(
    claimed: OpRow[],
    outcomes: Map<Id<'wbo'>, Outcome>,
    states: Map<string, ProviderWriteState>,
    providerIdOf: Map<string, string>,
  ): Promise<void> {
    const { lease } = this.#options;
    await laneTransaction(
      this.#db,
      async (tx) => {
        await checkLease(tx, lease, true);
        const locked = await lockMessages(
          tx,
          { messageIds: [...new Set(claimed.map((op) => op.messageId))] },
          { includeDeleted: true },
        );
        // Only ops still ours: a removal may have deleted them, a new lease re-claimed them.
        const ours = await tx
          .select()
          .from(writebackOps)
          .where(
            and(
              inArray(
                writebackOps.id,
                claimed.map((op) => op.id),
              ),
              eq(writebackOps.state, 'in_flight'),
              eq(writebackOps.leaseToken, lease.token),
            ),
          )
          .orderBy(asc(writebackOps.seq))
          .for('update');
        if (ours.length === 0) return;
        // Lock order: threads and thread states now, before the seq advisory lock that settle
        // inserts take, as every other writer does (a command on a sibling message of one of
        // these threads holds them in this order).
        await lockThreadsOf(tx, locked);
        const changes = new ChangeBuffer(this.#ref.organizationId, WRITEBACK_ACTOR);
        const touched = new Set<Id<'thr'>>();
        const settle = new Map<Id<'msg'>, OpRow['attribute']>();
        const merge = new Map<Id<'msg'>, ProviderWriteState>();
        const reverted = new Map<
          string,
          { commandId: Id<'cmd'>; threads: Set<string>; code: string }
        >();
        let seq: number | null = null;
        const nextSeq = async () => {
          seq ??= await allocateSeq(tx, this.#ref);
          return seq++;
        };
        const now = this.#now;
        for (const op of ours) {
          const state = locked.get(op.messageId);
          if (!state) continue;
          if (state.row.threadId) touched.add(state.row.threadId);
          if (!isWrite(op)) {
            await this.#settleOne(
              tx,
              op,
              state,
              states,
              providerIdOf,
              outcomes.get(op.id),
              changes,
            );
            continue;
          }
          let outcome = outcomes.get(op.id) ?? {
            status: 'retry',
            code: 'provider',
            retryAfterMs: null,
          };
          if (
            outcome.status === 'retry' &&
            now.getTime() - op.commandAt.getTime() > (this.#deps.giveUpAfterMs ?? 86_400_000)
          ) {
            outcome = {
              status: 'fail',
              code: outcome.code,
              ...(outcome.refusal ? { refusal: outcome.refusal } : {}),
            };
          }
          if (outcome.status === 'retry') {
            await this.#retry(tx, op, outcome);
            continue;
          }
          if (outcome.status === 'fail') {
            await this.#revert(tx, op, state);
            settle.set(op.messageId, op.attribute);
            if (op.commandId && state.row.threadId) {
              const entry = reverted.get(op.commandId) ?? {
                commandId: op.commandId,
                threads: new Set<string>(),
                code: outcome.code,
              };
              entry.threads.add(state.row.threadId);
              reverted.set(op.commandId, entry);
            }
            continue;
          }
          await this.#completeOne(tx, op, state, outcome);
          if (outcome.status === 'ok' && outcome.state) merge.set(op.messageId, outcome.state);
          else settle.set(op.messageId, op.attribute);
        }
        for (const [messageId, attribute] of settle) {
          if (merge.has(messageId)) continue;
          const state = locked.get(messageId)!;
          await insertSettle(tx, state, attribute, this.#ref.organizationId, await nextSeq(), now);
        }
        await this.#deps.afterSettlesQueued?.();
        if (touched.size > 0) await recomputeThreads(tx, changes, touched);
        await changes.flush(tx);
        // Provider state that came back with the writes: merged as provider data (only synced
        // attributes take it), so changes made at the provider while pending are recovered.
        for (const [messageId, state] of merge) {
          await this.#mergeState(tx, state, locked.get(messageId)!);
        }
        await this.#notifyReverts(tx, reverted);
      },
      { label: 'mail.writeback.complete' },
    );
  }

  /** Remaining write ops on the same attribute (other than `op`). */
  async #others(tx: Transaction, op: OpRow): Promise<OpRow[]> {
    return tx
      .select()
      .from(writebackOps)
      .where(
        and(
          eq(writebackOps.messageId, op.messageId),
          eq(writebackOps.attribute, op.attribute),
          ne(writebackOps.kind, 'settle'),
          ne(writebackOps.id, op.id),
        ),
      )
      .orderBy(asc(writebackOps.seq))
      .for('update');
  }

  /**
   * The provider holds the op's value (or the message is gone). The attribute becomes `synced`
   * unless a later op targets it; for a move, the source membership goes.
   */
  async #completeOne(
    tx: Transaction,
    op: OpRow,
    state: MessageState,
    outcome: Outcome,
  ): Promise<void> {
    const others = await this.#others(tx, op);
    await tx.delete(writebackOps).where(eq(writebackOps.id, op.id));
    const alone = others.length === 0;
    if (op.kind === 'set_flag') {
      const attribute = op.attribute as 'unread' | 'starred';
      if (alone) await setFlag(tx, state, attribute, state.row[attribute], 'synced', null);
      return;
    }
    if (op.kind === 'move') {
      const referenced = (labelId: Id<'lbl'> | null) =>
        others.some((other) => other.fromLabelId === labelId || other.labelId === labelId);
      const from = state.memberships.get(op.fromLabelId!);
      if (from?.providerState === 'pending_remove' && !referenced(op.fromLabelId)) {
        await setMembership(tx, state, op.fromLabelId!, null, null);
      }
      if (alone && state.memberships.has(op.labelId!)) {
        await setMembership(tx, state, op.labelId!, 'synced', null);
      }
      if (outcome.status === 'ok' && outcome.placement) {
        await this.#relocate(tx, op, state, outcome.placement);
      }
      return;
    }
    if (!alone) return;
    const row = state.memberships.get(op.labelId!);
    if (row?.providerState === 'pending_add')
      await setMembership(tx, state, op.labelId!, 'synced', null);
    else if (row?.providerState === 'pending_remove')
      await setMembership(tx, state, op.labelId!, null, null);
  }

  /**
   * IMAP: a move told us the message's new place. Every other op of the message (queued, or
   * failed in this same round and about to be retried) still pinned
   * to the move's source (a flag op queued while the move was pending) or to its destination
   * (a later move out of it) is pinned there.
   */
  async #relocate(
    tx: Transaction,
    op: OpRow,
    state: MessageState,
    placement: PinnedPlacement,
  ): Promise<void> {
    const uid = Number(placement.uid);
    if (!Number.isSafeInteger(uid) || !state.memberships.has(op.labelId!)) return;
    await tx.execute(sql`
      update mail.message_labels set uid = ${uid}, updated_at = now()
      where message_id = ${op.messageId} and label_id = ${op.labelId}`);
    const queued = await tx
      .select()
      .from(writebackOps)
      .where(
        and(
          eq(writebackOps.messageId, op.messageId),
          ne(writebackOps.kind, 'settle'),
          ne(writebackOps.id, op.id),
        ),
      )
      .for('update');
    for (const other of queued) {
      const pinnedAtSource = other.kind !== 'move' && other.fromLabelId === op.fromLabelId;
      const fromDestination = other.fromLabelId === op.labelId;
      if (!pinnedAtSource && !fromDestination) continue;
      await tx
        .update(writebackOps)
        .set({
          fromLabelId: op.labelId,
          pinUid: uid,
          pinUidvalidity: placement.uidValidity,
          pinRfcMessageId: placement.rfcMessageId,
        })
        .where(eq(writebackOps.id, other.id));
    }
  }

  async #retry(
    tx: Transaction,
    op: OpRow,
    outcome: Extract<Outcome, { status: 'retry' }>,
  ): Promise<void> {
    const base = this.#deps.retryBaseMs ?? 2000;
    const cap = this.#deps.retryMaxMs ?? 300_000;
    const random = (this.#deps.random ?? Math.random)();
    let delay: number;
    if (
      outcome.code === 'rate_limited' &&
      this.#deps.now() - op.commandAt.getTime() < THROTTLE_SCHEDULE_MS
    ) {
      // The provider's Retry-After is honoured as given; without one, the short schedule
      // (sync was slowed, or the gate narrowed its reads, to make room). Never sooner than the
      // schedule's first step: `Retry-After: 0` (or a past date) must not mean a retry on every
      // poll.
      delay = Math.max(
        MIN_THROTTLED_DELAY_MS,
        outcome.retryAfterMs ?? throttledDelay(op.attempts, outcome.refusal?.throttle, random),
      );
    } else {
      const backoff = Math.min(cap, base * 2 ** Math.max(0, op.attempts - 1));
      delay = Math.max(Math.round(backoff * (0.8 + 0.4 * random)), outcome.retryAfterMs ?? 0);
    }
    await tx
      .update(writebackOps)
      .set({
        state: 'queued',
        leaseToken: null,
        dueAt: new Date(this.#deps.now() + delay),
        lastErrorCode: outcome.code,
        updatedAt: sql`now()`,
      })
      .where(eq(writebackOps.id, op.id));
  }

  /**
   * Permanent failure: back to the provider's value (the op's base) as `failed`. A later queued
   * op on the attribute was built on the failed one's target, so it goes too; the user's intent
   * is reported by the notice instead.
   */
  async #revert(tx: Transaction, op: OpRow, state: MessageState): Promise<void> {
    const others = await this.#others(tx, op);
    const dropped = others.filter((other) => other.state === 'queued');
    await tx
      .delete(writebackOps)
      .where(inArray(writebackOps.id, [op.id, ...dropped.map((other) => other.id)]));
    const base = baseOf(op);
    if (op.kind === 'set_flag') {
      await setFlag(
        tx,
        state,
        op.attribute as 'unread' | 'starred',
        base as boolean,
        'failed',
        null,
      );
      return;
    }
    if (op.kind === 'move') {
      // The destinations were only ever local.
      for (const labelId of new Set([op.labelId, ...dropped.map((other) => other.labelId)])) {
        if (labelId && labelId !== base) await setMembership(tx, state, labelId, null, null);
      }
      await setMembership(tx, state, base as Id<'lbl'>, 'synced', null);
      return;
    }
    await setMembership(tx, state, op.labelId!, base ? 'synced' : null, null);
  }

  /** Merges a re-read provider state; a message the provider no longer has is removed. */
  async #settleOne(
    tx: Transaction,
    op: OpRow,
    state: MessageState,
    states: Map<string, ProviderWriteState>,
    providerIdOf: Map<string, string>,
    outcome: Outcome | undefined,
    _changes: ChangeBuffer,
  ): Promise<void> {
    const expired =
      this.#deps.now() - op.commandAt.getTime() > (this.#deps.giveUpAfterMs ?? 86_400_000);
    if (outcome?.status === 'retry' && !expired) {
      await this.#retry(tx, op, outcome);
      return;
    }
    await tx.delete(writebackOps).where(eq(writebackOps.id, op.id));
    // Retries exhausted like a write op's: drop it; the next sync catches up.
    if (outcome?.status === 'retry') return;
    if (outcome?.status === 'fail') return; // nothing to merge; the next sync catches up
    const providerMessageId = providerIdOf.get(op.messageId);
    if (!providerMessageId || state.row.deletedAt) return;
    const provider = states.get(providerMessageId);
    if (provider) {
      await this.#mergeState(tx, provider, state);
      return;
    }
    // Omitted by getWriteState: gone at the provider.
    if (this.#mailbox.provider === 'gmail') {
      await deleteMessages(tx, this.#ref, [providerMessageId]);
      return;
    }
    const folders = [...state.memberships.values()]
      .filter((row) => row.providerState === 'synced')
      .map((row) => this.#labels.get(row.labelId)?.providerId)
      .filter((id): id is string => id !== undefined);
    const ids = await removePlacements(
      tx,
      this.#ref,
      folders.map((folderProviderId) => ({ providerMessageId, folderProviderId })),
    );
    await deleteUnplacedMessages(tx, this.#ref, ids);
  }

  async #mergeState(
    tx: Transaction,
    provider: ProviderWriteState,
    state: MessageState,
  ): Promise<void> {
    if (provider.providerMessageId !== state.row.providerMessageId) {
      // Graph without immutable IDs: a move gave the message a new ID.
      await tx
        .update(messages)
        .set({ providerMessageId: provider.providerMessageId, updatedAt: sql`now()` })
        .where(eq(messages.id, state.row.id));
      state.row = { ...state.row, providerMessageId: provider.providerMessageId };
    }
    const covered = provider.placementsComplete
      ? undefined
      : [
          ...new Set([
            ...provider.placements
              .map(
                (placement) =>
                  [...this.#labels.values()].find(
                    (l) => l.providerId === placement.folderProviderId,
                  )?.id,
              )
              .filter((id): id is Id<'lbl'> => id !== undefined),
            ...[...state.memberships.values()]
              .filter((row) => row.uid !== null)
              .map((row) => row.labelId),
          ]),
        ];
    await applyFlagUpdates(
      tx,
      this.#ref,
      [
        {
          providerMessageId: provider.providerMessageId,
          unread: provider.flags.unread,
          starred: provider.flags.starred,
          placements: provider.placements,
        },
      ],
      { actor: WRITEBACK_ACTOR, ...(covered ? { coveredFolders: covered } : {}) },
    );
  }

  /**
   * One `write_failed` notice per command and mailbox, to the mailbox's owner and to whoever
   * administers it (`mailboxAdmins`).
   */
  async #notifyReverts(
    tx: Transaction,
    reverted: Map<string, { commandId: Id<'cmd'>; threads: Set<string>; code: string }>,
  ): Promise<void> {
    if (reverted.size === 0) return;
    const recipients = new Set<Id<'usr'>>(
      await mailboxAdmins(tx, this.#ref.organizationId, this.#mailboxId),
    );
    if (this.#mailbox.ownerUserId) recipients.add(this.#mailbox.ownerUserId);
    for (const entry of reverted.values()) {
      for (const userId of recipients) {
        await this.#deps.notifier(tx, {
          organizationId: this.#ref.organizationId,
          userId,
          data: {
            kind: 'write_failed',
            commandId: entry.commandId,
            mailboxId: this.#mailboxId,
            count: entry.threads.size,
            code: entry.code,
          },
        });
      }
    }
  }
}

/** Mailboxes with queued write-back but no job (scheduler self-heal). */
export async function orphanedWriteback(
  db: Database,
  kind: string,
): Promise<{ id: Id<'mbx'>; organizationId: Id<'org'> }[]> {
  const result: unknown = await db.execute(sql`
    select m.id, m.organization_id as "organizationId" from mail.mailboxes m
    where m.status in ('connecting', 'syncing', 'ready', 'error')
      and exists (select 1 from mail.writeback_ops o where o.mailbox_id = m.id)
      and not exists (select 1 from public.jobs j where j.kind = ${kind}
        and j.payload->>'mailboxId' = m.id and j.status in ('queued', 'running'))`);
  return (result as { rows: { id: Id<'mbx'>; organizationId: Id<'org'> }[] }).rows;
}

/** Locks the threads of `messages`, then all thread states of those threads (lock order). */
async function lockThreadsOf(
  tx: Transaction,
  messages: Map<Id<'msg'>, MessageState>,
): Promise<void> {
  const ids = [
    ...new Set([...messages.values()].map((m) => m.row.threadId).filter((id) => id !== null)),
  ].sort();
  if (ids.length === 0) return;
  await tx
    .select({ id: threads.id })
    .from(threads)
    .where(inArray(threads.id, ids))
    .orderBy(threads.id)
    .for('update');
  await tx
    .select({ threadId: threadStates.threadId })
    .from(threadStates)
    .where(inArray(threadStates.threadId, ids))
    .orderBy(threadStates.threadId, threadStates.userId)
    .for('update');
}

/**
 * A short write-back transaction in the caller's lane. The job runs in the interactive lane
 * (someone is waiting on it), so unlike `writeBatch` (always background) its statements go
 * ahead of sync's on the embedded database. The label is kept for symmetry with `writeBatch`.
 */
function laneTransaction<T>(
  db: Database,
  fn: (tx: Transaction) => Promise<T>,
  _options: { label?: string } = {},
): Promise<T> {
  return db.transaction(fn);
}
