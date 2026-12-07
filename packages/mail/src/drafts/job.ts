// SPDX-License-Identifier: AGPL-3.0-only

// The drafts job (`mail.drafts:<mailboxId>`): one run at a time per mailbox, so pushes,
// discards and reconciliation of a mailbox never race each other. A run, under its lease:
// 1. deletes discarded drafts at the provider, then their rows (priority lane), and (IMAP) the
//    Drafts copy of drafts sent over SMTP;
// 2. verifies the drafts sync hinted at and reconciles unlinked draft messages (background);
// 3. pushes the drafts asked for at once (`now`: the composer closed; priority lane, large ones
//    too), then every pending draft that is due: 10 s after its last save and at most every
//    30 s (background lane); drafts over 5 MB wait for close or send;
// 4. schedules itself at the earliest remaining due time, carrying hints the 20 s budget cut off.
// Transient provider errors end the run and retry with back-off; revoked credentials pause the
// mailbox's drafts until a re-link (the scheduler re-creates the job for syncable mailboxes). A
// save refused for good keeps the draft local (`notice: save_refused`) until its next save.
import { jobScope, organizationScope, trustedScope } from '@cophrase/db';
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { ComposeJobDeps } from '../compose.ts';
import type { MailboxRow } from '../mappers.ts';
import { drafts } from '../schema.ts';
import { withPriority } from '../sync/adapters.ts';
import { loadMailbox } from '../sync/engine.ts';
import { DRAFTS_JOB, noLiveJob, otherRunning, type SelfHealingJob } from '../sync/schedule.ts';
import {
  deleteDiscarded,
  markRefused,
  pushDraft,
  refOf,
  type PushContext,
  type PushOutcome,
} from './provider-save.ts';
import { reconcileUnlinked, verifyDrafts, type ReconcileResult } from './reconcile.ts';
import {
  EDITABLE_STATES,
  bufferDraft,
  bumpRevision,
  draftsPayload,
  ensureDraftsJobTx,
  keepsProviderDrafts,
  providerContentPending,
  pushDueAt,
  type DraftRow,
  type DraftsJobHints,
} from './rows.ts';
import { DraftLeaseLost, checkLease, transition } from './transitions.ts';

const SYNCABLE = ['connecting', 'syncing', 'ready', 'error'] as const;
/** Work per run before it yields. */
const RUN_BUDGET_MS = 20_000;
/** Back-off after a transient failure: 2 s doubling to 5 min (by consecutive failures). */
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;

/** Consecutive transient failures per mailbox, for back-off (in memory). */
const failures = new Map<Id<'mbx'>, number>();

function backoff(mailboxId: Id<'mbx'>, retryAfterMs: number | null): number {
  const count = (failures.get(mailboxId) ?? 0) + 1;
  failures.set(mailboxId, count);
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (count - 1));
  return Math.max(delay, Math.min(retryAfterMs ?? 0, RETRY_MAX_MS));
}

async function pendingDrafts(db: Database, mailbox: MailboxRow): Promise<DraftRow[]> {
  return db
    .select()
    .from(drafts)
    .where(
      organizationScope(trustedScope(mailbox.organizationId)).where(
        drafts,
        eq(drafts.mailboxId, mailbox.id),
        eq(drafts.providerSync, 'pending'),
        isNull(drafts.discardedAt),
        inArray(drafts.state, [...EDITABLE_STATES]),
      ),
    )
    .orderBy(asc(drafts.updatedAt));
}

/** IMAP drafts sent with their Drafts copy still to delete. */
async function sentImapCopies(db: Database, mailbox: MailboxRow): Promise<DraftRow[]> {
  if (mailbox.provider !== 'imap') return [];
  return db
    .select()
    .from(drafts)
    .where(
      organizationScope(trustedScope(mailbox.organizationId)).where(
        drafts,
        eq(drafts.mailboxId, mailbox.id),
        eq(drafts.state, 'sent'),
        eq(drafts.providerSync, 'pending'),
        isNotNull(drafts.providerDraftId),
      ),
    )
    .orderBy(asc(drafts.updatedAt));
}

async function discardedDrafts(db: Database, mailbox: MailboxRow): Promise<DraftRow[]> {
  return db
    .select()
    .from(drafts)
    .where(
      organizationScope(trustedScope(mailbox.organizationId)).where(
        drafts,
        eq(drafts.mailboxId, mailbox.id),
        isNotNull(drafts.discardedAt),
      ),
    )
    .orderBy(asc(drafts.discardedAt));
}

export interface DraftsRunResult {
  /** When to run again (null: nothing waits). */
  nextAt: Date | null;
  /** Hints to carry over to the next run (not finished in this one). */
  carry: DraftsJobHints;
  pushed: number;
  reconcile: ReconcileResult;
}

/** One run for a mailbox. Exposed for tests; the job wraps it. */
export async function runDrafts(
  pc: PushContext,
  payload: ReturnType<typeof draftsPayload>,
  log?: { warn: (obj: object, message?: string) => void },
): Promise<DraftsRunResult> {
  const deadline = Date.now() + RUN_BUDGET_MS;
  const mailboxId = pc.mailbox.id;
  const reconcile: ReconcileResult = { verified: 0, adopted: 0, linked: 0, edited: 0, deleted: 0 };
  let pushed = 0;
  const carry: DraftsJobHints = {};
  let nextAt: number | null = null;
  const later = (at: number) => {
    nextAt = nextAt === null ? at : Math.min(nextAt, at);
  };
  const hints = (): DraftsJobHints => ({
    ...(payload.now ? { now: payload.now } : {}),
    ...(payload.verify ? { verify: payload.verify } : {}),
    ...(payload.reconcile ? { reconcile: true } : {}),
    ...(payload.verifyAll ? { verifyAll: true } : {}),
  });
  const stop = (outcome: PushOutcome, rest: DraftsJobHints): DraftsRunResult | null => {
    if (outcome.status === 'paused') return { nextAt: null, carry: {}, pushed, reconcile };
    if (outcome.status !== 'retry') return null;
    log?.warn({ mailboxId, code: outcome.code }, 'draft provider save failed; retrying');
    return {
      nextAt: new Date(pc.now() + backoff(mailboxId, outcome.retryAfterMs)),
      carry: { ...carry, ...rest },
      pushed,
      reconcile,
    };
  };

  // 1. Discards (a user action: priority lane).
  for (const row of await discardedDrafts(pc.db, pc.mailbox)) {
    const outcome = await withPriority(() => deleteDiscarded(pc, row));
    if (outcome.status === 'waiting') {
      later(outcome.at);
      continue;
    }
    const halted = stop(outcome, hints());
    if (halted) return halted;
  }

  // 1b. IMAP: a sent draft's copy in Drafts (SMTP sends never remove it; the send pipeline
  // leaves `provider_sync = pending` on the sent row). Priority lane: it is visible elsewhere.
  // Only the sent version and older ones go (`deleteDraft` stops at the linked UID): an edit
  // another client saved meanwhile stays in Drafts, linked to this row by its Message-ID, so
  // reconcile never takes it for a stale duplicate.
  for (const row of await sentImapCopies(pc.db, pc.mailbox)) {
    const ref = refOf(row);
    if (!ref || ref.provider !== 'imap' || !pc.adapter.deleteDraft) continue;
    try {
      await checkLease(pc.db, pc.lease);
      await withPriority(() => pc.adapter.deleteDraft!(ref));
    } catch (error) {
      if (error instanceof DraftLeaseLost) throw error;
      const outcome = providerOutcome(error);
      if (!outcome) throw error;
      const halted = stop(outcome, hints());
      if (halted) return halted;
      continue;
    }
    await transition(pc, async (tx, changes) => {
      const [updated] = await tx
        .update(drafts)
        .set({ providerSync: 'synced', ...bumpRevision() })
        .where(
          organizationScope(trustedScope(pc.mailbox.organizationId)).where(
            drafts,
            eq(drafts.id, row.id),
            eq(drafts.state, 'sent'),
            eq(drafts.providerSync, 'pending'),
          ),
        )
        .returning();
      if (updated) await bufferDraft(tx, changes, updated);
    });
  }

  // 2. Provider-side changes sync hinted at; what the deadline cut off goes to the next run.
  try {
    if (payload.verify || payload.verifyAll) {
      const rest = await verifyDrafts(
        pc,
        payload.verifyAll ? 'all' : payload.verify!,
        reconcile,
        deadline,
      );
      if (rest.length > 0) {
        carry.verify = rest;
        later(pc.now());
      }
    }
    if (payload.reconcile && (await reconcileUnlinked(pc, reconcile, deadline))) {
      carry.reconcile = true;
      later(pc.now());
    }
  } catch (error) {
    if (error instanceof DraftLeaseLost) throw error;
    const outcome = providerOutcome(error);
    if (!outcome) throw error;
    const halted = stop(outcome, hints());
    if (halted) return halted;
  }

  // 3. Saves: asked for at once first, then due ones.
  const urgent = new Set(payload.now ?? []);
  const rows = await pendingDrafts(pc.db, pc.mailbox);
  rows.sort((a, b) => Number(urgent.has(b.id)) - Number(urgent.has(a.id)));
  const now = pc.now();
  for (const row of rows) {
    if (providerContentPending(row)) continue;
    const asked = urgent.has(row.id);
    const due = pushDueAt(row).getTime();
    if (!asked && due > now) {
      later(due);
      continue;
    }
    if (Date.now() > deadline) {
      later(now);
      if (asked) carry.now = [...(carry.now ?? []), row.id];
      continue;
    }
    const save = () => pushDraft(pc, row, { force: asked });
    const outcome = asked ? await withPriority(save) : await save();
    if (outcome.status === 'pushed') {
      pushed += 1;
      failures.delete(mailboxId);
      continue;
    }
    if (outcome.status === 'refused') {
      // Kept local with a notice until the next save (no retries meanwhile).
      await markRefused(pc, row, outcome.code);
      log?.warn({ mailboxId, draftId: row.id, code: outcome.code }, 'draft save refused');
      continue;
    }
    if (outcome.status === 'retry' && outcome.code === 'own_version') {
      // Our own lost save was recorded: save again at once with the new version.
      later(pc.now());
      if (asked) carry.now = [...(carry.now ?? []), row.id];
      continue;
    }
    const halted = stop(outcome, {
      now: [...urgent].filter((id) => rows.some((entry) => entry.id === id)),
    });
    if (halted) return halted;
  }
  return { nextAt: nextAt === null ? null : new Date(nextAt), carry, pushed, reconcile };
}

function providerOutcome(error: unknown): PushOutcome | null {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || !(error instanceof Error) || !('retryAfterMs' in error)) {
    return null;
  }
  if (code === 'auth_revoked') return { status: 'paused' };
  if (['network', 'rate_limited', 'provider', 'auth_expired', 'cursor_expired'].includes(code)) {
    return {
      status: 'retry',
      code,
      retryAfterMs: (error as { retryAfterMs: number | null }).retryAfterMs,
    };
  }
  return null;
}

export function createDraftsJob(deps: ComposeJobDeps): SelfHealingJob {
  return {
    kind: DRAFTS_JOB,
    definition: {
      maxAttempts: 20,
      async handle({ db, job, signal, log, notifyChanges }) {
        const payload = draftsPayload(job.payload);
        const mailbox = await loadMailbox(db, payload.mailboxId);
        if (!mailbox || !(SYNCABLE as readonly string[]).includes(mailbox.status)) return;
        // An engine without a mail module has no outgoing sanitizer or blobs: nothing to save.
        const options = deps.moduleOptions();
        if (!options) return;
        if (await otherRunning(db, DRAFTS_JOB, mailbox.id, job.id)) {
          // One run per mailbox: hand the hints to a job beside the running one.
          await db.transaction((tx) =>
            ensureDraftsJobTx(tx, mailbox, {
              runAt: new Date(deps.now() + 1_000),
              ...(payload.now ? { now: payload.now } : {}),
              ...(payload.verify ? { verify: payload.verify } : {}),
              ...(payload.reconcile ? { reconcile: true } : {}),
              ...(payload.verifyAll ? { verifyAll: true } : {}),
            }),
          );
          return;
        }
        const adapter = await deps.engine.adapterFor(db, mailbox);
        const live = { ...mailbox.capabilities, ...adapter.capabilities };
        if (!keepsProviderDrafts({ capabilities: live }) || !adapter.saveDraft) return;
        const pc: PushContext = {
          db,
          mailbox,
          adapter,
          options,
          now: deps.now,
          lease: { jobId: job.id, token: job.leaseToken ?? '', organizationId: jobScope(job) },
          notify: notifyChanges,
        };
        let result: DraftsRunResult;
        try {
          result = await runDrafts(pc, payload, log);
        } catch (error) {
          if (error instanceof DraftLeaseLost || signal.aborted) return;
          throw error;
        }
        if (result.nextAt || Object.keys(result.carry).length > 0) {
          await db.transaction((tx) =>
            ensureDraftsJobTx(tx, mailbox, {
              runAt: result.nextAt ?? new Date(deps.now()),
              ...result.carry,
            }),
          );
        }
      },
    },
    // Mailboxes with drafts to push or discard and no live job (a crash or exhausted retries
    // lost it). Large drafts waiting for close keep a mailbox listed; its run is cheap.
    async orphaned(db, now) {
      const result: unknown = await db.execute(sql`
        select d.mailbox_id as "mailboxId", d.organization_id as "organizationId"
        from mail.drafts d join mail.mailboxes m on m.id = d.mailbox_id
        where m.status in ('connecting', 'syncing', 'ready', 'error')
          and m.capabilities->>'draftSync' = 'provider'
          and (d.discarded_at is not null
            or (d.provider_sync = 'pending' and d.state in ('editing', 'failed')))
          and ${noLiveJob(DRAFTS_JOB, 'mailboxId', sql`d.mailbox_id`)}
        group by d.mailbox_id, d.organization_id`);
      const rows = (result as { rows: { mailboxId: string; organizationId: Id<'org'> }[] }).rows;
      return rows.map((row) => ({
        key: { field: 'mailboxId' as const, value: row.mailboxId },
        organizationId: row.organizationId,
        runAt: now,
      }));
    },
  };
}
