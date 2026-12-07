// SPDX-License-Identifier: AGPL-3.0-only

// The AI paused state as it is now: a daily-ceiling pause ends at the next local midnight on its
// own, without waiting for an AI call, and a provider source's refusal (a reason outside the
// built-in ones) once no source available to the workspace refuses any more.
// `effectiveAiState` clears such a pause (and runs the resume hooks) wherever the state is read;
// the `ai.pause_expiry` job, queued at `paused_until` when the pause is set, does the same with
// nobody calling. Provider pauses end only through `ai.state.resume`.
import { isBuiltInAiPauseReason } from '@cophrase/contracts';
import type { Database, Executor, ScopeOrganizationId, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { JobDefinition } from '@cophrase/server';
import type { AiDeps } from '../contribution.ts';
import { admitThrough, ProviderSourceReasonError } from '../provider-sources.ts';
import { clearAiPause, PAUSE_EXPIRY_JOB, readAiState, type StateRow } from './state.ts';

export { PAUSE_EXPIRY_JOB };

interface UserRef {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

/**
 * Runs in the transaction that ends a pause (Resume, or a ceiling pause expiring); returns how
 * many waiting events it skipped (older than 3 days, offered as a backfill). Added by the
 * pipeline through `resumeHooks(deps)`.
 */
export type ResumeHook = (tx: Transaction, ctx: UserRef) => Promise<{ skipped: number }>;

const hooks = new WeakMap<AiDeps, ResumeHook[]>();

/** The module's resume hooks; a part pushes its own. */
export function resumeHooks(deps: AiDeps): ResumeHook[] {
  let list = hooks.get(deps);
  if (!list) {
    list = [];
    hooks.set(deps, list);
  }
  return list;
}

export async function runResumeHooks(deps: AiDeps, tx: Transaction, ctx: UserRef): Promise<number> {
  let skipped = 0;
  for (const hook of resumeHooks(deps)) skipped += (await hook(tx, ctx)).skipped;
  return skipped;
}

/**
 * The user's state with an expired ceiling pause cleared (and the resume hooks run). Callers
 * that check the paused state (the runtime's gate, a drain deciding whether to run) use this,
 * not the raw row. Call outside a transaction.
 */
export async function effectiveAiState(
  deps: AiDeps,
  ctx: UserRef,
  options: { db?: Database; notifyChanges?: (organizationId: Id<'org'>, seq: string) => void } = {},
): Promise<StateRow | undefined> {
  const db = options.db ?? deps.database();
  const now = deps.now();
  const state = await readAiState(db, ctx);
  const reason = state?.pausedReason;
  if (!reason || !(await pauseLifted(deps, db, ctx, state, now))) return state;
  const seqs = await db.transaction(async (tx) => {
    const change = await clearAiPause(tx, ctx, new Date(now), { onlyReason: reason });
    if (change.changed) await runResumeHooks(deps, tx, ctx);
    return change.seqs;
  });
  const last = seqs.at(-1);
  if (last) options.notifyChanges?.(ctx.organizationId, last);
  return readAiState(db, ctx);
}

/**
 * Whether a provider source available to the workspace still refuses the user's calls there
 * (asked as a `standard` call). False when no source is configured or none is available. A
 * refusal with a malformed or built-in reason counts as not refusing here (logged), so reading the
 * AI state never fails on it; a call through that source still fails at admission.
 */
export async function sourceRefuses(
  deps: AiDeps,
  db: Executor,
  ctx: UserRef,
  now: Date,
): Promise<boolean> {
  for (const source of deps.options.providerSources ?? []) {
    if (!(await source.available(db, ctx.organizationId))) continue;
    let admission;
    try {
      admission = await admitThrough(source, db, {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        tier: 'standard',
        now,
      });
    } catch (error) {
      if (!(error instanceof ProviderSourceReasonError)) throw error;
      warn(deps, { event: 'ai_source_reason_refused', source: source.id }, error.message);
      continue;
    }
    if (!admission.ok) return true;
  }
  return false;
}

/** Logs on the server once the module is attached (nothing before). */
function warn(deps: AiDeps, obj: object, message: string): void {
  let api;
  try {
    api = deps.api();
  } catch {
    return;
  }
  api.fastify.log.warn(obj, message);
}

/**
 * Whether a pause ends by itself now: a ceiling pause once its local midnight passed; a source's
 * refusal once no available source refuses any more (`sourceRefuses`).
 */
async function pauseLifted(
  deps: AiDeps,
  db: Database,
  ctx: UserRef,
  state: StateRow,
  now: number,
): Promise<boolean> {
  if (state.pausedReason === 'daily_ceiling') {
    return state.pausedUntil !== null && state.pausedUntil.getTime() <= now;
  }
  if (state.pausedReason && !isBuiltInAiPauseReason(state.pausedReason)) {
    return !(await sourceRefuses(deps, db, ctx, new Date(now)));
  }
  return false;
}

/** Ends a ceiling pause or a source's refusal at `paused_until` (queued by `pauseAi`). */
export function pauseExpiryJob(deps: AiDeps): JobDefinition {
  return {
    async handle(job) {
      const payload = job.job.payload as Partial<UserRef>;
      if (!payload.organizationId || !payload.userId) return;
      await effectiveAiState(
        deps,
        { organizationId: payload.organizationId, userId: payload.userId },
        { db: job.db, notifyChanges: job.notifyChanges },
      );
    },
  };
}
