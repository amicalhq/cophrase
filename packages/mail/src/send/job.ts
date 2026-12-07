// SPDX-License-Identifier: AGPL-3.0-only

// Sends a mailbox's due drafts (`mail.send:<mailboxId>`), one at a time: an interactive job in
// the mailbox bucket's priority lane, lease-checked like write-back (src/writeback/job.ts).
//
// Exactly once. A draft moves `queued → sending` by compare-and-set under its row lock (the lock
// `mail.draft.unsend` takes), with the run's lease token. `send_started_at` is committed before
// the provider's send call and nowhere else, so a claim that finds it set knows a send may have
// reached the provider:
//
// - `sending` with a foreign token (a run that died or lost its lease): its call may still be in
//   flight, so the claim waits until `send_started_at` is lease + 60 s old, then asks `findSent`.
// - `sending` without a token (our own call ended without an answer: network error, timeout,
//   5xx, a lost response): no call is in flight; `findSent` decides at once.
// - `findSent`: the receipt → sent; `not_sent` (the provider draft is still there unsent) → send
//   again; `unknown` → ask again until 10 minutes after `send_started_at` (IMAP: no wait), then
//   `failed` with `outcome_unknown` ("May have been sent: Send again / Discard"), never "sent".
//
// Gmail and Graph send the provider draft (its ID is the recovery key): a draft never pushed is
// saved first and its reference committed before the send. The draft push job (src/drafts/job.ts)
// pushes only `editing` and `failed` drafts, and a claim waits while a push run holds a live lease,
// so the two never write the same provider draft at once.
//
// Success commits in one transaction: the receipt, `sent`, the sent copy settled into its thread
// (read with `getMessages` just before), `onSent` (contacts), the follow-up reminder, and for IMAP
// the provider draft's deletion queued for the push job. Failures: refusals that retrying cannot
// fix (invalid recipient, size, daily sending limit, no send permission) set `failed` with a
// `send_failed` notification and leave the draft editable; refusals before anything was sent
// (401, and errors the adapter marks `notSent`: SMTP with no connection, a TLS failure or a 4xx
// reply) go back to `queued` and back off 2 s–5 min; revoked credentials pause the queue
// until a re-link. A scheduled send that would go out more than an hour late is held as `failed`
// with `overdue`; undo-window sends always go as soon as they can.
import type { Database, Transaction } from '@cophrase/db';
import { jobs, latestSeq, organizationScope, trustedScope } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  SmtpLoginRejectedError,
  ProviderError,
  type MailAdapter,
  type OutgoingMessage,
  type ProviderDraftRef,
  type ProviderMessage,
  type SendReceipt,
} from '@cophrase/mail-providers';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { ChangeBuffer } from '../change-buffer.ts';
import type { ComposeJobDeps } from '../compose.ts';
import type { DraftFailureCode } from '@cophrase/contracts';
import { writeReminder } from '../followup/reminder.ts';
import { onSent } from '../hooks.ts';
import type { MailboxRow } from '../mappers.ts';
import type { MailModuleOptions } from '../options.ts';
import type { DraftRow } from '../quote/load.ts';
import {
  setMailboxStatus,
  saveSyncState,
  settleSentMessage,
  type MailboxRef,
} from '../repository.ts';
import { drafts, mailboxes, threadStates } from '../schema.ts';
import { afterMessagesStored } from '../senders/ingest.ts';
import {
  applyPushConflict,
  bumpRevision,
  draftPushInFlight,
  DraftLeaseLost,
  ensureProviderDraft,
  type PushContext,
} from '../drafts/index.ts';
import {
  CredentialFailure,
  credentialReplacedSince,
  credentialWasReplaced,
  runSignal,
  withPriority,
} from '../sync/adapters.ts';
import { loadMailbox, SYNCABLE } from '../sync/engine.ts';
import {
  DRAFTS_JOB,
  ensureMailboxJob,
  ensureMailboxJobTx,
  noLiveJob,
  otherRunning,
  SEND_JOB,
  type OrphanedJob,
  type SelfHealingJob,
} from '../sync/schedule.ts';
import type { WritebackNotifier } from '../writeback/notify.ts';
import { identityAccepted } from './identity.ts';
import { buildDraftMessage, permanentCode } from './message.ts';
import { draftChange, pushDraft, SEND_ACTOR } from './state.ts';
import { draftMirrors } from '../drafts/rows.ts';

export interface SendSettings {
  /** The job lease length (the runner's; default 30 s). */
  leaseMs?: number;
  /** Extra wait after a dead claim's lease before `findSent` (default 60 s). */
  graceMs?: number;
  /** How long `findSent` may answer `unknown` before `outcome_unknown` (default 10 min). */
  findSentWindowMs?: number;
  /** Between `findSent` attempts (default 30 s). */
  findSentRetryMs?: number;
  /** First retry delay, doubled per attempt (default 2 s). */
  retryBaseMs?: number;
  /** Longest retry delay (default 5 min). */
  retryMaxMs?: number;
  /** Scheduled sends later than this are held (`overdue`, default 1 h). */
  overdueMs?: number;
  /** Work per run (default 20 s). */
  runBudgetMs?: number;
  /** While a draft push holds a live lease, check back after this long (default 1 s). */
  pushWaitMs?: number;
  /** For tests: deterministic jitter. */
  random?: () => number;
}

export interface SendHooks {
  /** Runs after the provider accepted a send, before the receipt commits (crash tests). */
  afterAccepted?: (draftId: Id<'drf'>) => Promise<void>;
}

export interface SendDeps extends SendSettings {
  adapterFor: (db: Database, mailbox: MailboxRow) => Promise<MailAdapter>;
  dropAdapter?: (mailboxId: Id<'mbx'>) => Promise<void>;
  notifier: WritebackNotifier;
  now: () => number;
  /** The mail module's options (outgoing sanitizer, blob service, provider fetches). */
  options: () => MailModuleOptions;
  hooks?: SendHooks;
}

/** The job lease a run works under. Without `jobId` (tests), only draft tokens are checked. */
export interface SendLease {
  jobId?: Id<'job'>;
  token: string;
}

export interface SendRunOptions {
  lease: SendLease;
  signal?: AbortSignal;
  notify?: (organizationId: Id<'org'>, seq: string) => void;
  log?: {
    warn: (obj: object, message?: string) => void;
    info?: (obj: object, message?: string) => void;
    debug?: (obj: object, message?: string) => void;
  };
}

export interface SendRunResult {
  /** When the job should run again; null when nothing waits (or the queue is paused). */
  nextAt: Date | null;
  /** Revoked credentials paused the queue (a re-link resumes it). */
  paused: boolean;
}

/** The lease is gone: a newer claim owns the job. Nothing more may be written. */
export class SendLeaseLost extends Error {
  constructor() {
    super('send lease lost');
    this.name = 'SendLeaseLost';
  }
}

/** Defaults (see `SendSettings`). */
export const SEND_DEFAULTS = {
  leaseMs: 30_000,
  graceMs: 60_000,
  findSentWindowMs: 10 * 60_000,
  findSentRetryMs: 30_000,
  retryBaseMs: 2_000,
  retryMaxMs: 5 * 60_000,
  overdueMs: 60 * 60_000,
  runBudgetMs: 20_000,
  pushWaitMs: 1_000,
} as const;

/** Attempts after which an unexpected (non-provider) error before the send fails the draft. */
const UNEXPECTED_ATTEMPTS = 3;

/** No job id (direct runs): `draftPushInFlight` then counts every running drafts job. */
const NO_JOB = 'job_00000000000000000000000000' as Id<'job'>;

const isRevoked = (error: unknown) =>
  error instanceof CredentialFailure ||
  (error instanceof ProviderError && error.code === 'auth_revoked');

/** A Graph draft edited elsewhere since our last read (`If-Match` refused). */
const isDraftConflict = (error: unknown) =>
  error instanceof Error && error.name === 'DraftConflictError';

type Claim =
  | { kind: 'none' }
  /** Nothing to claim now; check back at this time. */
  | { kind: 'wait'; until: Date }
  /** Handled inside the claim (overdue): look for more. */
  | { kind: 'handled' }
  /** Ours to send: nothing was sent before (`send_started_at` null). */
  | { kind: 'fresh'; draft: DraftRow }
  /** Ours to recover: a send may have reached the provider. */
  | { kind: 'recover'; draft: DraftRow };

/**
 * IMAP: the SMTP server stored the Sent copy itself (the receipt's `savedByServer`). Recorded as
 * `provider_config.smtpSavesSent`, so later sends (and restarts) wait for that copy instead of
 * appending a second one. Only ever set here; a new SMTP server (`set_smtp`) clears it.
 */
async function rememberServerSentCopy(
  tx: Transaction,
  mailbox: Pick<MailboxRow, 'id' | 'organizationId' | 'provider' | 'providerConfig'>,
  receipt: SendReceipt,
): Promise<void> {
  if (mailbox.provider !== 'imap') return;
  if ((receipt as SendReceipt & { savedByServer?: unknown }).savedByServer !== true) return;
  if (mailbox.providerConfig.smtpSavesSent === true) return;
  await tx
    .update(mailboxes)
    .set({
      providerConfig: sql`${mailboxes.providerConfig} || '{"smtpSavesSent":true}'::jsonb`,
    })
    .where(
      organizationScope(mailbox.organizationId).where(mailboxes, eq(mailboxes.id, mailbox.id)),
    );
}

/**
 * A send error that proves nothing was delivered: a `ProviderError` the adapter marked
 * `notSent` (IMAP's `SmtpNotSentError`: no connection, a TLS failure, any 4xx reply).
 */
function provedNotSent(error: unknown): error is ProviderError & { notSent: true } {
  return (
    error instanceof ProviderError &&
    (error as ProviderError & { notSent?: unknown }).notSent === true
  );
}

/** Reads the adapter's `ProviderDraftRef` from a draft row, when it is one for this provider. */
export function providerRefOf(draft: Pick<DraftRow, 'providerRef'>): ProviderDraftRef | null {
  const ref = draft.providerRef as { provider?: unknown } | null;
  if (!ref || typeof ref !== 'object') return null;
  if (ref.provider === 'gmail' || ref.provider === 'microsoft' || ref.provider === 'imap') {
    return ref as ProviderDraftRef;
  }
  return null;
}

/** A run (ours or the drafts job's) lost its lease or was aborted: write nothing more. */
const isLeaseLost = (error: unknown) =>
  error instanceof SendLeaseLost || error instanceof DraftLeaseLost;

async function checkLease(db: Database | Transaction, lease: SendLease, share = false) {
  if (!lease.jobId) return;
  const query = db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(eq(jobs.id, lease.jobId), eq(jobs.status, 'running'), eq(jobs.leaseToken, lease.token)),
    );
  const rows = share ? await query.for('share') : await query;
  if (rows.length === 0) throw new SendLeaseLost();
}

export function runSend(
  db: Database,
  mailboxId: Id<'mbx'>,
  deps: SendDeps,
  options: SendRunOptions,
): Promise<SendRunResult> {
  const signal = options.signal ?? new AbortController().signal;
  return runSignal.run(signal, () =>
    new SendRun(db, mailboxId, deps, { ...options, signal }).run(),
  );
}

class SendRun {
  readonly #db: Database;
  readonly #mailboxId: Id<'mbx'>;
  readonly #deps: SendDeps;
  readonly #options: SendRunOptions & { signal: AbortSignal };
  readonly #settings: { -readonly [K in keyof typeof SEND_DEFAULTS]: number };
  #mailbox!: MailboxRow;
  #ref!: MailboxRef;
  #adapter: MailAdapter | null = null;
  /** The earliest time a draft skipped in this run wants another look. */
  #waitUntil: Date | null = null;
  /** While a draft save run holds the mailbox, nothing is claimed before this time. */
  #heldUntil: Date | null = null;

  constructor(
    db: Database,
    mailboxId: Id<'mbx'>,
    deps: SendDeps,
    options: SendRunOptions & { signal: AbortSignal },
  ) {
    this.#db = db;
    this.#mailboxId = mailboxId;
    this.#deps = deps;
    this.#options = options;
    this.#settings = {
      leaseMs: deps.leaseMs ?? SEND_DEFAULTS.leaseMs,
      graceMs: deps.graceMs ?? SEND_DEFAULTS.graceMs,
      findSentWindowMs: deps.findSentWindowMs ?? SEND_DEFAULTS.findSentWindowMs,
      findSentRetryMs: deps.findSentRetryMs ?? SEND_DEFAULTS.findSentRetryMs,
      retryBaseMs: deps.retryBaseMs ?? SEND_DEFAULTS.retryBaseMs,
      retryMaxMs: deps.retryMaxMs ?? SEND_DEFAULTS.retryMaxMs,
      overdueMs: deps.overdueMs ?? SEND_DEFAULTS.overdueMs,
      runBudgetMs: deps.runBudgetMs ?? SEND_DEFAULTS.runBudgetMs,
      pushWaitMs: deps.pushWaitMs ?? SEND_DEFAULTS.pushWaitMs,
    };
  }

  get #now(): Date {
    return new Date(this.#deps.now());
  }

  async run(): Promise<SendRunResult> {
    const mailbox = await loadMailbox(this.#db, this.#mailboxId);
    if (!mailbox || mailbox.status === 'removing') return { nextAt: null, paused: false };
    // A mailbox waiting for a re-link keeps its sends queued; the re-link resumes.
    if (mailbox.status === 'reconnect_required') return { nextAt: null, paused: true };
    // Same for a rejected SMTP login; no retry, since repeated failed logins can lock the account.
    if (mailbox.capabilities.smtpLoginRejected) return { nextAt: null, paused: true };
    this.#mailbox = mailbox;
    this.#ref = { id: mailbox.id, organizationId: mailbox.organizationId };
    const deadline = this.#deps.now() + this.#settings.runBudgetMs;
    for (;;) {
      this.#options.signal.throwIfAborted();
      const claim = await this.#claim();
      if (claim.kind === 'none') break;
      if (claim.kind === 'wait') {
        this.#later(claim.until);
        break;
      }
      if (claim.kind !== 'handled') {
        const paused =
          claim.kind === 'fresh'
            ? await this.#sendFresh(claim.draft)
            : await this.#recover(claim.draft);
        if (paused) return { nextAt: null, paused: true };
      }
      await this.#signalClients();
      if (this.#deps.now() >= deadline) break;
    }
    await this.#applyPendingReminders();
    return { nextAt: await this.#nextDue(), paused: false };
  }

  #later(at: Date) {
    if (!this.#waitUntil || at < this.#waitUntil) this.#waitUntil = at;
  }

  async #signalClients() {
    if (!this.#options.notify) return;
    this.#options.notify(
      this.#ref.organizationId,
      await latestSeq(this.#db, this.#ref.organizationId),
    );
  }

  // ---- Claim -------------------------------------------------------------------------------

  /**
   * One draft per call, under its row lock: a due `queued` one (CAS to `sending`), or a
   * `sending` one no live run owns (to recover). Waits while a draft push run holds a live lease.
   */
  async #claim(): Promise<Claim> {
    const { lease } = this.#options;
    const now = this.#now;
    const nowIso = now.toISOString();
    // Checked before the claim: a drafts run that started afterwards reads the row as `queued`
    // or `sending` and leaves it alone (it saves only `editing` and `failed` drafts).
    const saving = await draftPushInFlight(this.#db, this.#mailboxId, lease.jobId ?? NO_JOB);
    // A `sending` draft another run holds is taken over only once that run is gone: no running
    // job holds its token with a live lease (production runs claim with their job's lease
    // token), and either nothing was sent yet and the claim is a lease old (`send_claimed_at`,
    // set by the claim with the database clock and compared with it, so app clock skew never
    // matters; a run without a job counts as gone only then), or a send started lease + grace
    // ago (its call may still be in flight until then). Taking over a live run's claim would put
    // two runs on one draft: both saving its provider copy, one of them failing it.
    const noLiveHolder = sql`not exists (select 1 from public.jobs j
      where j.lease_token = ${drafts.sendLeaseToken} and j.status = 'running'
        and j.lease_expires_at > now())`;
    return this.#db.transaction(async (tx) => {
      await checkLease(tx, lease, true);
      const [draft] = await tx
        .select()
        .from(drafts)
        .where(
          organizationScope(this.#ref.organizationId).where(
            drafts,
            eq(drafts.mailboxId, this.#mailboxId),
            isNull(drafts.discardedAt),
            sql`(${drafts.retryAt} is null or ${drafts.retryAt} <= ${nowIso}::timestamptz)`,
            sql`(
              (${drafts.state} = 'queued' and ${drafts.sendAt} <= ${nowIso}::timestamptz)
              or (${drafts.state} = 'sending'
                and ${drafts.sendLeaseToken} is distinct from ${lease.token}
                and (${drafts.sendLeaseToken} is null
                  or (${noLiveHolder}
                    and ((${drafts.sendStartedAt} is null
                        and (${drafts.sendClaimedAt} is null
                          or ${drafts.sendClaimedAt} <= now() - ${this.#settings.leaseMs} * interval '1 millisecond'))
                      or ${drafts.sendStartedAt} <= ${new Date(now.getTime() - this.#settings.leaseMs - this.#settings.graceMs).toISOString()}::timestamptz))))
            )`,
          ),
        )
        .orderBy(drafts.sendAt, drafts.id)
        .limit(1)
        .for('update');
      if (!draft) {
        const waiting = await this.#graceWait(tx, now);
        return waiting ? { kind: 'wait', until: waiting } : { kind: 'none' };
      }
      const mightHaveSent = draft.state === 'sending' && draft.sendStartedAt !== null;
      // A scheduled send never sent and more than an hour late is held for the user.
      if (!mightHaveSent && this.#overdue(draft)) {
        await this.#failTx(tx, draft, 'overdue', { owned: false });
        return { kind: 'handled' };
      }
      // A drafts run may be writing this draft's provider copy right now.
      if (saving && !mightHaveSent) {
        this.#heldUntil = new Date(now.getTime() + this.#settings.pushWaitMs);
        return { kind: 'wait', until: this.#heldUntil };
      }
      // `queued → sending` is visible to clients (Outbox: sending); a takeover changes nothing.
      // A state change, not an edit: `bumpRevision` keeps `pushed_revision` in step.
      const visible = draft.state === 'queued';
      const [claimed] = await tx
        .update(drafts)
        .set({
          state: 'sending',
          sendLeaseToken: lease.token,
          sendClaimedAt: sql`now()`,
          ...(visible ? bumpRevision() : { updatedAt: sql`now()` }),
        })
        .where(
          and(eq(drafts.id, draft.id), eq(drafts.state, draft.state), isNull(drafts.discardedAt)),
        )
        .returning();
      if (!claimed) return { kind: 'none' };
      if (visible) await this.#recordTx(tx, claimed);
      return mightHaveSent
        ? { kind: 'recover', draft: claimed }
        : { kind: 'fresh', draft: claimed };
    });
  }

  /** A scheduled send more than an hour past its time (only for one never sent). */
  #overdue(draft: Pick<DraftRow, 'scheduled' | 'sendAt'>): boolean {
    return (
      draft.scheduled &&
      draft.sendAt !== null &&
      this.#deps.now() - draft.sendAt.getTime() > this.#settings.overdueMs
    );
  }

  /** When the earliest `sending` draft held by a dead claim becomes recoverable, or null. */
  async #graceWait(tx: Transaction, now: Date): Promise<Date | null> {
    const [row] = await tx
      .select({ at: sql<string | null>`min(${drafts.sendStartedAt})` })
      .from(drafts)
      .where(
        organizationScope(this.#ref.organizationId).where(
          drafts,
          eq(drafts.mailboxId, this.#mailboxId),
          eq(drafts.state, 'sending'),
          isNotNull(drafts.sendLeaseToken),
          isNotNull(drafts.sendStartedAt),
          isNull(drafts.discardedAt),
          sql`${drafts.sendLeaseToken} <> ${this.#options.lease.token}`,
        ),
      );
    if (!row?.at) return null;
    const at = new Date(
      new Date(row.at).getTime() + this.#settings.leaseMs + this.#settings.graceMs,
    );
    return at > now ? at : null;
  }

  // ---- Sending -----------------------------------------------------------------------------

  async #adapterFor(): Promise<MailAdapter> {
    this.#adapter ??= await this.#deps.adapterFor(this.#db, this.#mailbox);
    return this.#adapter;
  }

  async #beforeCall(): Promise<void> {
    this.#options.signal.throwIfAborted();
    await checkLease(this.#db, this.#options.lease);
  }

  /** Whether this mailbox sends through a provider draft (Gmail and Graph, with draft access). */
  #usesProviderDraft(adapter: MailAdapter, draft: DraftRow): boolean {
    if (!adapter.saveDraft || this.#mailbox.provider === 'imap') return false;
    // A calendar reply is sent as it is, never saved to the provider's drafts first.
    if (draft.icalEvent) return false;
    if (this.#mailbox.provider === 'microsoft') return true;
    return this.#mailbox.capabilities.draftSync !== 'local';
  }

  /** Sends a claimed draft nothing was sent for. Returns true when the queue paused. */
  async #sendFresh(draft: DraftRow): Promise<boolean> {
    let adapter: MailAdapter;
    try {
      adapter = await this.#adapterFor();
    } catch (error) {
      return this.#beforeSendFailed(draft, error);
    }
    if (!adapter.send) {
      await this.#fail(draft, 'send_not_allowed');
      return false;
    }
    return this.#prepareAndSend(draft, adapter, false);
  }

  /**
   * The job owns the pre-send save. Gmail and Graph: drafts' `ensureProviderDraft` saves the
   * latest revision (creating the provider draft, or linking one whose create receipt was lost)
   * and commits the returned ref, version and `pushed_revision` before anything is sent, so the
   * send always names a draft known to hold exactly this content (`upToDate`: the adapter does no
   * update of its own, whose new version the job would never learn). Then `send_started_at`, then
   * the send. A conflict raised by the send's version check (edited elsewhere between our save
   * and the send; nothing was sent) splits the provider's version off as a copy and tries once
   * more under a new provider draft.
   */
  async #prepareAndSend(
    draft: DraftRow,
    adapter: MailAdapter,
    afterConflict: boolean,
  ): Promise<boolean> {
    let current = draft;
    let ref: ProviderDraftRef | null = null;
    let message: OutgoingMessage;
    try {
      if (this.#usesProviderDraft(adapter, draft)) {
        await this.#beforeCall();
        const ensure = () =>
          withPriority(() => ensureProviderDraft(this.#saveContext(adapter), draft.id));
        let ensured = await ensure();
        // Null: the save stepped aside for a change it did not read (another writer linked a
        // provider draft meanwhile). Not a refusal: look again once, still ours, then retry
        // later as a transient failure (refusals throw `DraftSaveRefused` and fail the draft).
        if (!ensured) {
          // Liveness check: still `sending` under our token, or `SendLeaseLost` (another run
          // took the claim over and its save is what moved the row).
          await this.#reread(draft);
          ensured = await ensure();
        }
        // Liveness check again, and the row as the save left it (new ref, Message-ID).
        current = await this.#reread(draft);
        if (!ensured) throw new ProviderError('provider', 'The provider draft was not saved yet');
        ref = ensured.ref;
      }
      message = await buildDraftMessage(
        this.#db,
        { options: this.#deps.options(), signal: this.#options.signal },
        current,
        this.#mailbox,
      );
    } catch (error) {
      return this.#beforeSendFailed(current, error);
    }
    const started = await this.#markStarted(current);
    let receipt: SendReceipt;
    try {
      await this.#beforeCall();
      receipt = await adapter.send!(message, ref ? { draft: ref, upToDate: true } : {});
    } catch (error) {
      if (ref && !afterConflict && isDraftConflict(error)) {
        let unstarted: DraftRow;
        try {
          // Nothing was sent: undo the start mark first, so a crash here never reads as a send.
          unstarted = await this.#unstart(started);
          await withPriority(() => this.#splitEditedElsewhere(unstarted, adapter, ref));
        } catch (splitError) {
          return this.#beforeSendFailed(started, splitError);
        }
        return this.#prepareAndSend(await this.#reread(unstarted), adapter, true);
      }
      return this.#sendFailed(started, error);
    }
    await this.#succeed(started, adapter, receipt);
    return false;
  }

  /**
   * The provider draft changed since our save (another client): its version is kept as a draft
   * of its own (`notice: provider_copy`); ours is unlinked with a new Message-ID, so the two never
   * match each other in recovery, threading or linking (drafts' second-draft rule).
   */
  async #splitEditedElsewhere(draft: DraftRow, adapter: MailAdapter, ref: ProviderDraftRef) {
    const state = adapter.getDraft ? await adapter.getDraft(ref) : null;
    await applyPushConflict(
      this.#saveContext(adapter),
      draft.id,
      state ? { ref: state.ref, version: state.version } : null,
      null,
      { forSend: true },
    );
  }

  /** What drafts' provider-save functions need, under this run's lease. */
  #saveContext(adapter: MailAdapter): PushContext {
    return {
      db: this.#db,
      mailbox: this.#mailbox,
      adapter,
      options: this.#deps.options(),
      now: this.#deps.now,
      // Drafts check the lease in the job's workspace: the mailbox's.
      lease: {
        ...this.#options.lease,
        organizationId: trustedScope(this.#mailbox.organizationId),
      },
      ...(this.#options.notify ? { notify: this.#options.notify } : {}),
    };
  }

  /** The claimed draft as stored now (still ours), or `SendLeaseLost`. */
  async #reread(draft: Pick<DraftRow, 'id'>): Promise<DraftRow> {
    const [row] = await this.#db.select().from(drafts).where(this.#ours(draft));
    if (!row) throw new SendLeaseLost();
    return row;
  }

  /** Clears `send_started_at` once a send is known not to have happened. */
  async #unstart(draft: DraftRow): Promise<DraftRow> {
    const { lease } = this.#options;
    return this.#db.transaction(async (tx) => {
      await checkLease(tx, lease, true);
      const [row] = await tx
        .update(drafts)
        .set({ sendStartedAt: null, updatedAt: sql`now()` })
        .where(this.#ours(draft))
        .returning();
      if (!row) throw new SendLeaseLost();
      return row;
    });
  }

  /** Commits `send_started_at` (and counts the attempt) before the provider's send call. */
  async #markStarted(draft: DraftRow): Promise<DraftRow> {
    const { lease } = this.#options;
    return this.#db.transaction(async (tx) => {
      await checkLease(tx, lease, true);
      const [row] = await tx
        .update(drafts)
        .set({
          sendStartedAt: this.#now,
          sendAttempts: sql`${drafts.sendAttempts} + 1`,
          updatedAt: sql`now()`,
        })
        .where(this.#ours(draft))
        .returning();
      if (!row) throw new SendLeaseLost();
      return row;
    });
  }

  /** The claimed draft, still `sending` under this run's token. */
  #ours(draft: Pick<DraftRow, 'id'>) {
    return and(
      eq(drafts.id, draft.id),
      eq(drafts.organizationId, this.#ref.organizationId),
      eq(drafts.state, 'sending'),
      eq(drafts.sendLeaseToken, this.#options.lease.token),
    );
  }

  // ---- Recovery ----------------------------------------------------------------------------

  /** A send may have reached the provider: `findSent` decides. Returns true when paused. */
  async #recover(draft: DraftRow): Promise<boolean> {
    let adapter: MailAdapter;
    try {
      adapter = await this.#adapterFor();
    } catch (error) {
      return this.#recoveryFailed(draft, error);
    }
    let found: 'not_sent' | SendReceipt | 'unknown';
    try {
      const ref = providerRefOf(draft);
      if (!adapter.findSent) {
        found = 'unknown';
      } else {
        await this.#beforeCall();
        found = await adapter.findSent({
          rfcMessageId: draft.rfcMessageId,
          ...(ref && ref.provider === this.#mailbox.provider ? { draft: ref } : {}),
        });
      }
    } catch (error) {
      return this.#recoveryFailed(draft, error);
    }
    if (found === 'not_sent') {
      // The provider draft still exists unsent: nothing went out. As at a claim, a scheduled
      // send more than an hour late is held instead of tried again.
      if (this.#overdue(draft)) {
        await this.#fail(draft, 'overdue');
        return false;
      }
      if (!adapter.send) {
        await this.#fail(draft, 'send_not_allowed');
        return false;
      }
      return this.#prepareAndSend(draft, adapter, false);
    }
    if (found !== 'unknown') {
      await this.#succeed(draft, adapter, found);
      return false;
    }
    return this.#stillUnknown(draft);
  }

  /**
   * Asking failed: paused on revoked credentials; otherwise (offline, 5xx, throttled) asked again
   * after a backoff. Only a reachable provider's `unknown` answer uses up the window: the wait
   * after a failed ask moves the window's start (`send_started_at`) later by as much, so an
   * offline laptop never turns a recovering send into `outcome_unknown`. (A later
   * `send_started_at` only lengthens a takeover's grace wait, never shortens it.)
   */
  async #recoveryFailed(draft: DraftRow, error: unknown): Promise<boolean> {
    if (isLeaseLost(error) || this.#options.signal.aborted) throw error;
    const replaced = await this.#credentialReplaced(error);
    if (isRevoked(error) && !replaced) {
      await this.#release(draft, { retryAt: null, code: 'auth_revoked' });
      await this.#pause(error);
      return true;
    }
    if (!(error instanceof ProviderError)) throw error;
    // One request per draft every 30 s (or the provider's Retry-After) while it cannot be asked.
    const pausedMs = Math.max(error.retryAfterMs ?? 0, this.#settings.findSentRetryMs);
    const retryAt = new Date(this.#deps.now() + pausedMs);
    await this.#release(draft, {
      retryAt,
      code: `recovery_${replaced ? 'network' : error.code}`,
      ...(draft.sendStartedAt
        ? { sendStartedAt: new Date(draft.sendStartedAt.getTime() + pausedMs) }
        : {}),
    });
    this.#later(retryAt);
    return false;
  }

  /** Not found yet: ask again until the window from `send_started_at` ends. */
  async #stillUnknown(draft: DraftRow): Promise<boolean> {
    const window = this.#mailbox.provider === 'imap' ? 0 : this.#settings.findSentWindowMs;
    const startedAt = draft.sendStartedAt?.getTime() ?? this.#deps.now();
    if (this.#deps.now() - startedAt >= window) {
      await this.#fail(draft, 'outcome_unknown');
      return false;
    }
    const retryAt = new Date(
      Math.min(this.#deps.now() + this.#settings.findSentRetryMs, startedAt + window),
    );
    await this.#release(draft, { retryAt, code: 'unknown' });
    this.#later(retryAt);
    return false;
  }

  // ---- Outcomes ----------------------------------------------------------------------------

  /**
   * Building the message, reading the adapter, or saving the provider draft failed: nothing was
   * sent. Permanent problems fail the draft; others put it back in the queue with a backoff.
   */
  async #beforeSendFailed(draft: DraftRow, error: unknown): Promise<boolean> {
    if (isLeaseLost(error) || this.#options.signal.aborted) throw error;
    if (error instanceof SmtpLoginRejectedError) return this.#smtpLoginRejected(draft);
    if (await this.#credentialReplaced(error)) {
      const retryAt = this.#backoff(draft.sendAttempts + 1, null);
      await this.#requeue(draft, { retryAt, code: 'network', attempted: true });
      this.#later(retryAt);
      return false;
    }
    if (isRevoked(error)) {
      await this.#requeue(draft, { retryAt: null, code: 'auth_revoked' });
      await this.#pause(error);
      return true;
    }
    const code = permanentCode(error);
    if (code) {
      await this.#fail(draft, code);
      return false;
    }
    if (error instanceof ProviderError && error.code === 'invalid_request') {
      await this.#fail(draft, 'provider');
      return false;
    }
    if (!(error instanceof ProviderError)) {
      // An unexpected error before anything was sent (building the message, reading a blob):
      // retried a few times, then the draft fails instead of the job looping on it.
      this.#options.log?.warn(
        { mailboxId: this.#mailboxId, draftId: draft.id, error: (error as Error)?.name },
        'send could not be prepared',
      );
      if (draft.sendAttempts + 1 >= UNEXPECTED_ATTEMPTS) {
        await this.#fail(draft, 'provider');
        return false;
      }
    }
    const retryAfterMs = error instanceof ProviderError ? error.retryAfterMs : null;
    const retryAt = this.#backoff(draft.sendAttempts + 1, retryAfterMs);
    await this.#requeue(draft, {
      retryAt,
      code: error instanceof ProviderError ? error.code : 'unexpected',
      attempted: true,
    });
    this.#later(retryAt);
    return false;
  }

  /** The send call failed. Whether anything went out decides between requeue and recovery. */
  async #sendFailed(draft: DraftRow, error: unknown): Promise<boolean> {
    if (isLeaseLost(error) || this.#options.signal.aborted) throw error;
    if (error instanceof SmtpLoginRejectedError) return this.#smtpLoginRejected(draft);
    if (await this.#credentialReplaced(error)) {
      // Refused like any revoked credential, so nothing was sent; the new one is tried next.
      const retryAt = this.#backoff(draft.sendAttempts, null);
      await this.#requeue(draft, { retryAt, code: 'network' });
      this.#later(retryAt);
      return false;
    }
    if (isRevoked(error)) {
      // 401 with a refresh that failed: the provider refused the request; nothing was sent.
      await this.#requeue(draft, { retryAt: null, code: 'auth_revoked' });
      await this.#pause(error);
      return true;
    }
    const code = permanentCode(error);
    if (code) {
      await this.#fail(draft, code);
      return false;
    }
    if (error instanceof ProviderError && error.code === 'invalid_request') {
      await this.#fail(draft, 'provider');
      return false;
    }
    if (provedNotSent(error)) {
      // The adapter proved nothing left (SMTP: no connection, TLS failure, any 4xx reply): back
      // to `queued` with a backoff, a fresh send later. The proof is in the error itself, so it
      // holds across runners and restarts; recovery never has to guess.
      const retryAt = this.#backoff(draft.sendAttempts, error.retryAfterMs);
      await this.#requeue(draft, { retryAt, code: error.code });
      this.#later(retryAt);
      return false;
    }
    if (!(error instanceof ProviderError)) {
      // An unexpected error after the call: treat the outcome as unknown, never as unsent.
      this.#options.log?.warn(
        { mailboxId: this.#mailboxId, draftId: draft.id, error: (error as Error)?.name },
        'send outcome unknown after an unexpected error',
      );
    }
    // Everything else after `send_started_at` (network errors, timeouts, 429, 5xx, a draft gone)
    // may have been sent: a gateway can answer 503/504 or even 429 for a request the provider
    // went on to accept. Recovery asks `findSent`; it never sends again on a guess. A network
    // error or timeout may have abandoned a request the provider is still executing (a client
    // timeout does not cancel a `drafts.send`): the first ask waits lease + grace from
    // `send_started_at`, as for a dead run. Answered errors are asked about after the backoff,
    // honouring Retry-After.
    const network = !(error instanceof ProviderError) || error.code === 'network';
    const retryAt =
      network && draft.sendStartedAt
        ? new Date(
            Math.max(
              this.#deps.now(),
              draft.sendStartedAt.getTime() + this.#settings.leaseMs + this.#settings.graceMs,
            ),
          )
        : this.#backoff(
            draft.sendAttempts,
            error instanceof ProviderError ? error.retryAfterMs : null,
          );
    await this.#release(draft, {
      retryAt,
      code: error instanceof ProviderError ? error.code : 'unknown',
    });
    this.#later(retryAt);
    return false;
  }

  /** Backoff from `attempts`: 2 s doubling to 5 min, jittered; a `Retry-After` is honoured. */
  #backoff(attempts: number, retryAfterMs: number | null): Date {
    const { retryBaseMs, retryMaxMs } = this.#settings;
    const random = this.#deps.random?.() ?? Math.random();
    const base = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.max(0, attempts - 1));
    const delay = Math.max(retryAfterMs ?? 0, Math.round(base * (0.75 + 0.5 * random)));
    return new Date(this.#deps.now() + delay);
  }

  /** Back to `queued` (nothing was sent), due again at `retryAt`. */
  async #requeue(
    draft: DraftRow,
    {
      retryAt,
      code,
      attempted = false,
    }: { retryAt: Date | null; code: string; attempted?: boolean },
  ): Promise<void> {
    const { lease } = this.#options;
    await this.#db.transaction(async (tx) => {
      await checkLease(tx, lease, true);
      const [row] = await tx
        .update(drafts)
        .set({
          state: 'queued',
          sendLeaseToken: null,
          sendStartedAt: null,
          retryAt,
          lastErrorCode: code,
          ...(attempted ? { sendAttempts: sql`${drafts.sendAttempts} + 1` } : {}),
          ...bumpRevision(),
        })
        .where(this.#ours(draft))
        .returning();
      if (!row) throw new SendLeaseLost();
      await this.#recordTx(tx, row);
    });
  }

  /** Stays `sending` with no owner: recovery (`findSent`) runs at `retryAt`. */
  async #release(
    draft: DraftRow,
    { retryAt, code, sendStartedAt }: { retryAt: Date | null; code: string; sendStartedAt?: Date },
  ) {
    const { lease } = this.#options;
    await this.#db.transaction(async (tx) => {
      await checkLease(tx, lease, true);
      const rows = await tx
        .update(drafts)
        .set({
          sendLeaseToken: null,
          retryAt,
          lastErrorCode: code,
          ...(sendStartedAt ? { sendStartedAt } : {}),
          updatedAt: sql`now()`,
        })
        .where(this.#ours(draft))
        .returning({ id: drafts.id });
      if (rows.length === 0) throw new SendLeaseLost();
    });
  }

  async #fail(draft: DraftRow, code: DraftFailureCode): Promise<void> {
    const { lease } = this.#options;
    await this.#db.transaction(async (tx) => {
      await checkLease(tx, lease, true);
      const [locked] = await tx.select().from(drafts).where(this.#ours(draft)).for('update');
      if (!locked) throw new SendLeaseLost();
      await this.#failTx(tx, locked, code, { owned: true });
    });
    this.#options.log?.warn(
      { event: 'mail_send_failed', mailboxId: this.#mailboxId, draftId: draft.id, code },
      'send failed',
    );
  }

  /** `failed` with `code` and a `send_failed` notification; the draft stays editable. */
  async #failTx(
    tx: Transaction,
    draft: DraftRow,
    code: DraftFailureCode,
    { owned }: { owned: boolean },
  ): Promise<void> {
    const [row] = await tx
      .update(drafts)
      .set({
        state: 'failed',
        failureCode: code,
        failedAt: this.#now,
        sendLeaseToken: null,
        sendStartedAt: null,
        retryAt: null,
        lastErrorCode: null,
        ...bumpRevision(),
      })
      .where(
        owned ? this.#ours(draft) : and(eq(drafts.id, draft.id), eq(drafts.state, draft.state)),
      )
      .returning();
    if (!row) throw new SendLeaseLost();
    await this.#recordTx(tx, row);
    await this.#deps.notifier(tx, {
      organizationId: row.organizationId,
      userId: row.userId,
      data: {
        kind: 'send_failed',
        draftId: row.id,
        subject: row.subject.slice(0, 300),
        code,
      },
    });
  }

  /**
   * The provider took the message: one transaction stores the receipt, `sent`, the settled copy,
   * `onSent`, the reminder and (IMAP) the provider draft's deletion. A lost lease writes nothing;
   * the next claim recovers through `findSent` and finds the receipt.
   */
  async #succeed(draft: DraftRow, adapter: MailAdapter, receipt: SendReceipt): Promise<void> {
    await this.#deps.hooks?.afterAccepted?.(draft.id);
    // The sent copy, read before the transaction (no provider call holds it open).
    let copy: ProviderMessage | null = null;
    try {
      this.#options.signal.throwIfAborted();
      [copy = null] = await adapter.getMessages([receipt.providerMessageId]);
    } catch (error) {
      if (this.#options.signal.aborted) throw error;
      // Not readable yet (Graph's Sent copy may lag): the next sync stores it.
    }
    const { lease } = this.#options;
    const changes = new ChangeBuffer(this.#ref.organizationId, SEND_ACTOR);
    await this.#db.transaction(async (tx) => {
      await checkLease(tx, lease, true);
      // Lock order as sync's (messages, then drafts, see `onDraftMessage`): the sent copy is
      // settled into its thread first, then the draft row is locked. A lost lease (the draft no
      // longer ours) rolls the whole transaction back, the settled copy included.
      const settled = await settleSentMessage(tx, this.#ref, receipt, copy);
      const [locked] = await tx.select().from(drafts).where(this.#ours(draft)).for('update');
      if (!locked) throw new SendLeaseLost();
      const rfcMessageId = receipt.rfcMessageId ?? locked.rfcMessageId;
      const keepsProviderDraft = this.#mailbox.provider === 'imap' && locked.providerRef !== null;
      const [row] = await tx
        .update(drafts)
        .set({
          state: 'sent',
          sentAt: receipt.sentAt,
          sentProviderMessageId: receipt.providerMessageId,
          sentProviderThreadId: receipt.providerThreadId,
          sentRfcMessageId: rfcMessageId,
          sendLeaseToken: null,
          retryAt: null,
          lastErrorCode: null,
          failureCode: null,
          failedAt: null,
          // Handed to the sent handlers below, then no longer needed.
          sendOptions: null,
          // IMAP keeps the Drafts copy after a send: the push job deletes it.
          ...(keepsProviderDraft ? { providerSync: 'pending' as const } : {}),
          ...bumpRevision(),
        })
        .where(eq(drafts.id, locked.id))
        .returning();
      await identityAccepted(tx, changes, this.#mailbox, row!.aliasId);
      await rememberServerSentCopy(tx, this.#mailbox, receipt);
      // Ingest hooks after the draft carries `sent_rfc_message_id`: contacts skip the copy
      // (`onSent` below counts it once).
      if (settled.stored && copy) {
        await afterMessagesStored(
          tx,
          this.#ref,
          {
            messages: [copy],
            messageIds: settled.stored.messageIds,
            insertedIds: settled.stored.insertedIds,
            incremental: false,
            // New mail all the same: `mail.sent` (a later sync sees the row as existing).
            fromSend: true,
            ...(this.#deps.options().domainEvents
              ? { domainEvents: this.#deps.options().domainEvents }
              : {}),
          },
          this.#now,
        );
      }
      const { to = [], cc = [], bcc = [] } = row!.addresses;
      await onSent(
        tx,
        {
          mailbox: this.#ref,
          userId: row!.userId,
          draftId: row!.id,
          kind: row!.kind,
          parent:
            row!.parentMailboxId && row!.parentProviderMessageId && row!.parentProviderThreadId
              ? {
                  mailboxId: row!.parentMailboxId,
                  providerMessageId: row!.parentProviderMessageId,
                  providerThreadId: row!.parentProviderThreadId,
                }
              : null,
          providerMessageId: receipt.providerMessageId,
          providerThreadId: receipt.providerThreadId,
          rfcMessageId,
          from: row!.fromAddress
            ? {
                email: row!.fromAddress.email,
                ...(row!.fromAddress.name ? { name: row!.fromAddress.name } : {}),
              }
            : { email: this.#mailbox.address },
          to,
          cc,
          bcc,
          subject: row!.subject,
          sentAt: receipt.sentAt,
          createdBy: row!.createdBy,
          aiRunId: row!.aiRunId,
        },
        // Whoever queued it: the author, or another member a send authorizer let send it.
        row!.sendRequestedBy ?? row!.userId,
        // The options it was queued with: also when a scheduled send fires or after retries.
        locked.sendOptions,
      );
      let final = row!;
      // Only against the stored sent message: a reply is "after" it by date, and without it
      // backfilled older mail of the thread would clear the reminder. Otherwise it waits on the
      // draft for `#applyPendingReminders`.
      if (row!.remindAt && settled.threadId && settled.messageId) {
        final = await this.#applyReminder(tx, changes, row!, settled.threadId, settled.messageId);
      }
      const sentChange = await draftChange(tx, final);
      changes.push(sentChange);
      for (const copy of await draftMirrors(tx, final, sentChange)) changes.push(copy);
      if (keepsProviderDraft) {
        await ensureMailboxJobTx(tx, DRAFTS_JOB, this.#ref, { besideRunning: true });
      }
      await changes.flush(tx);
    });
    this.#options.log?.info?.(
      { mailboxId: this.#mailboxId, draftId: draft.id, attempts: draft.sendAttempts },
      'sent',
    );
  }

  /** Sets the draft's reminder on its thread and clears it from the draft. */
  async #applyReminder(
    tx: Transaction,
    changes: ChangeBuffer,
    draft: DraftRow,
    threadId: Id<'thr'>,
    messageId: Id<'msg'>,
  ): Promise<DraftRow> {
    const [current] = await tx
      .select()
      .from(threadStates)
      .where(and(eq(threadStates.userId, draft.userId), eq(threadStates.threadId, threadId)))
      .for('update');
    await writeReminder(
      tx,
      changes,
      {
        userId: draft.userId,
        threadId,
        mailboxId: draft.mailboxId,
        organizationId: draft.organizationId,
      },
      current,
      { remindAt: draft.remindAt, remindAfterMessageId: messageId },
    );
    const [row] = await tx
      .update(drafts)
      .set({ remindAt: null, ...bumpRevision() })
      .where(eq(drafts.id, draft.id))
      .returning();
    return row!;
  }

  /**
   * Sent drafts whose reminder waits for their sent message (not readable at send time): set
   * once sync stored it. Given up a day after the send.
   */
  async #applyPendingReminders(): Promise<void> {
    const pending = await this.#db
      .select()
      .from(drafts)
      .where(
        organizationScope(this.#ref.organizationId).where(
          drafts,
          eq(drafts.mailboxId, this.#mailboxId),
          eq(drafts.state, 'sent'),
          isNotNull(drafts.remindAt),
          isNotNull(drafts.sentProviderThreadId),
          isNotNull(drafts.sentProviderMessageId),
        ),
      )
      .limit(20);
    for (const draft of pending) {
      await this.#db.transaction(async (tx) => {
        const changes = new ChangeBuffer(this.#ref.organizationId, SEND_ACTOR);
        const [locked] = await tx
          .select()
          .from(drafts)
          .where(and(eq(drafts.id, draft.id), eq(drafts.state, 'sent'), isNotNull(drafts.remindAt)))
          .for('update');
        if (!locked) return;
        const settled = await settleSentMessage(
          tx,
          this.#ref,
          {
            providerMessageId: locked.sentProviderMessageId!,
            providerThreadId: locked.sentProviderThreadId!,
          },
          null,
        );
        let final: DraftRow | null = null;
        if (settled.threadId && settled.messageId) {
          final = await this.#applyReminder(
            tx,
            changes,
            locked,
            settled.threadId,
            settled.messageId,
          );
        } else if (locked.sentAt && this.#deps.now() - locked.sentAt.getTime() > 86_400_000) {
          const [row] = await tx
            .update(drafts)
            .set({ remindAt: null, ...bumpRevision() })
            .where(eq(drafts.id, locked.id))
            .returning();
          final = row ?? null;
        }
        if (!final) return;
        await pushDraft(tx, changes, final);
        await changes.flush(tx);
      });
    }
  }

  /** A credential failure of one a re-link replaced: transient, nothing to reconnect. */
  #credentialReplaced(error: unknown): Promise<boolean> {
    return credentialWasReplaced(this.#db, this.#mailboxId, error);
  }

  /**
   * The SMTP server refused the login, so nothing was sent. The draft goes back in the queue, and
   * the queue waits for a corrected login (`set_smtp`, or a re-link). The mailbox stays as it is:
   * IMAP may well still work. A mailbox changed since this run read it may already hold the fix,
   * so that case only retries.
   */
  async #smtpLoginRejected(draft: DraftRow): Promise<boolean> {
    const changed = await this.#db.transaction(async (tx) => {
      const [row] = await tx
        .select({ revision: mailboxes.revision, capabilities: mailboxes.capabilities })
        .from(mailboxes)
        .where(eq(mailboxes.id, this.#mailboxId))
        .for('no key update');
      if (!row || row.revision !== this.#mailbox.revision) return true;
      await tx
        .update(mailboxes)
        .set({ capabilities: { ...row.capabilities, send: false, smtpLoginRejected: true } })
        .where(eq(mailboxes.id, this.#mailboxId));
      await setMailboxStatus(tx, this.#ref, this.#mailbox.status);
      return false;
    });
    if (changed) {
      const retryAt = this.#backoff(draft.sendAttempts + 1, null);
      await this.#requeue(draft, { retryAt, code: 'smtp_login', attempted: true });
      this.#later(retryAt);
      return false;
    }
    await this.#requeue(draft, { retryAt: null, code: 'smtp_login' });
    this.#options.log?.warn({ mailboxId: this.#mailboxId }, 'send paused: SMTP login rejected');
    return true;
  }

  /** Revoked credentials: the mailbox needs a re-link; its sends wait. */
  async #pause(error: unknown): Promise<void> {
    await this.#db.transaction(async (tx) => {
      const [row] = await tx
        .select({ status: mailboxes.status, credentialRef: mailboxes.credentialRef })
        .from(mailboxes)
        .where(eq(mailboxes.id, this.#mailboxId))
        .for('no key update');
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
    this.#adapter = null;
    await this.#deps.dropAdapter?.(this.#mailboxId);
    this.#options.log?.warn({ mailboxId: this.#mailboxId }, 'send paused: credentials revoked');
  }

  // ---- Helpers -----------------------------------------------------------------------------

  async #recordTx(tx: Transaction, row: DraftRow): Promise<void> {
    const changes = new ChangeBuffer(this.#ref.organizationId, SEND_ACTOR);
    await pushDraft(tx, changes, row);
    await changes.flush(tx);
  }

  /** When the job should run next: the earliest due, retry or recoverable draft. */
  async #nextDue(): Promise<Date | null> {
    const rows = await this.#db
      .select({
        state: drafts.state,
        sendAt: drafts.sendAt,
        retryAt: drafts.retryAt,
        token: drafts.sendLeaseToken,
        startedAt: drafts.sendStartedAt,
      })
      .from(drafts)
      .where(
        organizationScope(this.#ref.organizationId).where(
          drafts,
          eq(drafts.mailboxId, this.#mailboxId),
          inArray(drafts.state, ['queued', 'sending']),
          isNull(drafts.discardedAt),
        ),
      );
    const { leaseMs, graceMs } = this.#settings;
    let next = this.#waitUntil?.getTime() ?? null;
    for (const row of rows) {
      let at: number;
      if (row.state === 'queued') {
        at = Math.max(row.sendAt?.getTime() ?? 0, row.retryAt?.getTime() ?? 0);
      } else if (row.token === null) {
        at = row.retryAt?.getTime() ?? this.#deps.now();
      } else if (row.startedAt === null) {
        // Claimed by another run, nothing sent yet: that run finishes it, or it is taken over
        // once its claim is a lease old. Look again then, never in a loop.
        at = this.#deps.now() + leaseMs;
      } else {
        at = Math.max(row.startedAt.getTime() + leaseMs + graceMs, row.retryAt?.getTime() ?? 0);
      }
      next = next === null ? at : Math.min(next, at);
    }
    const reminders = await this.#db
      .select({ id: drafts.id })
      .from(drafts)
      .where(
        organizationScope(this.#ref.organizationId).where(
          drafts,
          eq(drafts.mailboxId, this.#mailboxId),
          eq(drafts.state, 'sent'),
          isNotNull(drafts.remindAt),
        ),
      )
      .limit(1);
    if (reminders.length > 0) {
      const at = this.#deps.now() + 60_000;
      next = next === null ? at : Math.min(next, at);
    }
    if (next === null) return null;
    return new Date(Math.max(next, this.#heldUntil?.getTime() ?? 0, this.#deps.now()));
  }
}

/** When a draft row wants the send job next (SQL over `mail.drafts d`). */
const DUE_AT = sql`case when d.state = 'queued'
  then greatest(d.send_at, coalesce(d.retry_at, d.send_at))
  else coalesce(d.retry_at, now()) end`;

/** When the mailbox's earliest waiting send (queued or in recovery) is due, or null. */
export async function nextWaitingSend(db: Database, mailboxId: Id<'mbx'>): Promise<Date | null> {
  const result: unknown = await db.execute(sql`
    select min(${DUE_AT}) as at from mail.drafts d
    where d.mailbox_id = ${mailboxId} and d.state in ('queued', 'sending')
      and d.discarded_at is null`);
  const at = (result as { rows: { at: string | Date | null }[] }).rows[0]?.at;
  return at ? new Date(at) : null;
}

/**
 * After a re-link (the sync job runs again, and on every later poll): make sure a send queue the
 * grant loss paused runs again, no earlier than its next due send, so scheduled sends are never
 * pulled forward. Undo-window sends are due already; late scheduled ones are held as overdue.
 */
export async function resumeSends(db: Database, mailbox: MailboxRow): Promise<void> {
  if (!SYNCABLE.has(mailbox.status) || mailbox.capabilities.smtpLoginRejected) return;
  const runAt = await nextWaitingSend(db, mailbox.id);
  if (runAt) await ensureMailboxJob(db, SEND_JOB, mailbox, { runAt, besideRunning: true });
}

/** Mailboxes with waiting sends (or reminders to place) but no live send job: self-heal. */
async function orphanedSends(db: Database): Promise<OrphanedJob[]> {
  const result: unknown = await db.execute(sql`
    select m.id, m.organization_id as "organizationId",
      min(case when d.state = 'sent' then now() else ${DUE_AT} end) as "runAt"
    from mail.mailboxes m
    join mail.drafts d on d.mailbox_id = m.id and d.organization_id = m.organization_id
    where m.status in ('connecting', 'syncing', 'ready', 'error')
      and coalesce((m.capabilities ->> 'smtpLoginRejected')::boolean, false) = false
      and d.discarded_at is null
      and (d.state in ('queued', 'sending') or (d.state = 'sent' and d.remind_at is not null))
      and ${noLiveJob(SEND_JOB, 'mailboxId', sql`m.id`)}
    group by m.id, m.organization_id`);
  const rows = (
    result as { rows: { id: Id<'mbx'>; organizationId: Id<'org'>; runAt: string | Date | null }[] }
  ).rows;
  return rows.map((row) => ({
    key: { field: 'mailboxId', value: row.id },
    organizationId: row.organizationId,
    ...(row.runAt ? { runAt: new Date(row.runAt) } : {}),
  }));
}

function mailboxIdOf(value: unknown): Id<'mbx'> {
  const mailboxId = (value as { mailboxId?: unknown } | null)?.mailboxId;
  if (typeof mailboxId !== 'string' || !mailboxId.startsWith('mbx_')) {
    throw new Error('send job without a mailbox id');
  }
  return mailboxId as Id<'mbx'>;
}

export function createSendJob(deps: ComposeJobDeps, settings: SendSettings = {}): SelfHealingJob {
  return {
    kind: SEND_JOB,
    definition: {
      maxAttempts: 20,
      // Someone pressed Send: never queued behind a long sync run.
      interactive: true,
      async handle({ db, job, signal, log, notifyChanges }) {
        const mailboxId = mailboxIdOf(job.payload);
        const mailbox = await loadMailbox(db, mailboxId);
        if (!mailbox) return;
        // An engine without a mail module cannot build a message: leave the sends alone (the
        // scheduler recreates the job once the module is there).
        const options = deps.moduleOptions();
        if (!options) return;
        // One send at a time per mailbox.
        if (await otherRunning(db, SEND_JOB, mailboxId, job.id)) {
          await ensureMailboxJob(db, SEND_JOB, mailbox, {
            runAt: new Date(deps.now() + 1000),
            exceptJobId: job.id,
            besideRunning: true,
          });
          return;
        }
        const result = await runSend(
          db,
          mailboxId,
          {
            ...settings,
            adapterFor: (database, row) => deps.engine.adapterFor(database, row),
            dropAdapter: (id) => deps.engine.dropAdapter(id),
            notifier: deps.notifier,
            now: deps.now,
            options: () => deps.moduleOptions() ?? options,
          },
          {
            lease: { jobId: job.id, token: job.leaseToken ?? '' },
            signal,
            notify: notifyChanges,
            log,
          },
        );
        if (result.nextAt) {
          await ensureMailboxJob(db, SEND_JOB, mailbox, {
            runAt: result.nextAt,
            exceptJobId: job.id,
          });
        }
      },
    },
    orphaned: (db) => orphanedSends(db),
  };
}
