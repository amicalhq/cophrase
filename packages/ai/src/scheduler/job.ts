// SPDX-License-Identifier: AGPL-3.0-only

// The scheduler of scheduled automations: one keyed job `ai.scheduler:<organizationId>`, due at
// the organization's earliest `next_run_at`, runs the due automations and reschedules itself
// (the `mail.follow_up` pattern; the queue only knows `everyMs`). Commands that create, enable or
// re-time a scheduled automation move it earlier through `ensureSchedulerTx`.
//
// A due slot runs as one automation run keyed by the slot (`schedule:<ruleId>:<slot>`), then the
// automation moves to its next slot with a compare-and-set on the slot it ran, so a crash between
// the two re-runs the same keyed run (a replay) and two schedulers never move it twice. After a
// gap (the desktop app was closed, the server was down) the missed-run policy decides: `run_once`
// runs once however many slots passed, `skip` moves on; either way the next slot is the first one
// after now. A slot deferred because AI cannot run now (paused, providers down) keeps its slot
// and an open run, and is honoured whatever the policy: it runs on the retry or after resume.
//
// Event-relative automations (`beforeEvent`) wake through `wakeEventRule` (events.ts): their
// `next_run_at` is a near slot or a 10-minute rescan, a wake runs one keyed run per due event
// instance (or nothing: a rescan), and the automation moves on with the same compare-and-set.
import type { Id } from '@cophrase/ids';
import {
  jobs,
  type Database,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import { ensureKeyedJobTx } from '@cophrase/mail';
import type { JobDefinition } from '@cophrase/server';
import { and, asc, eq, gt, isNull, lte, min, ne, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import {
  automationRunKey,
  executeAutomation,
  openAutomationRun,
  type AutomationOutcome,
} from '../automations/execute.ts';
import { appendAutomationChange, type RuleRow } from '../automations/repository.ts';
import { AI_SCHEDULER_JOB } from '../ids.ts';
import { effectiveAiState } from '../runtime/paused.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { RunInactiveError, type RunCommandHost } from '../runs/index.ts';
import { aiRuns, rules } from '../schema.ts';
import type { EventInstanceRef } from '@cophrase/contracts';
import { wakeEventRule } from './events.ts';
import { decideSlot, nextSlot, scheduleZone } from './schedule.ts';

/** A deferred slot (AI paused or unavailable) is tried again after this. */
export const SCHEDULE_DEFERRED_RETRY_MS = 15 * 60_000;
/** Due automations handled per scheduler run (the next run follows at once). */
const DUE_BATCH = 20;
/** Another scheduler of the organization is running: check back after this. */
const BUSY_RETRY_MS = 5_000;

interface SchedulerPayload {
  organizationId: Id<'org'>;
}

/** Makes sure the organization's scheduler job exists, due no later than `runAt`. */
export function ensureSchedulerTx(
  tx: Transaction,
  organizationId: Id<'org'>,
  runAt: Date,
  options: { exceptJobId?: Id<'job'>; besideRunning?: boolean } = {},
): Promise<void> {
  return ensureKeyedJobTx(
    tx,
    AI_SCHEDULER_JOB,
    { field: 'organizationId', value: organizationId },
    organizationId,
    { runAt, ...options },
  );
}

/** Whether another live claim of the organization's scheduler is running. */
async function otherSchedulerRunning(
  db: Database,
  organizationId: Id<'org'>,
  selfId: Id<'job'>,
): Promise<boolean> {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, AI_SCHEDULER_JOB),
        sql`${jobs.payload} ->> 'organizationId' = ${organizationId}`,
        eq(jobs.status, 'running'),
        ne(jobs.id, selfId),
        sql`${jobs.leaseExpiresAt} > now()`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

const scheduled = sql`${rules.trigger} ->> 'kind' = 'schedule'`;

export interface SchedulerRunResult {
  /** `event`: the instance an event-relative run prepared. */
  ran: { ruleId: Id<'rul'>; slot: Date; outcome: AutomationOutcome; event?: EventInstanceRef }[];
  /** `reason` for event instances: already done, or over the daily cap. */
  skipped: { ruleId: Id<'rul'>; slot: Date; event?: EventInstanceRef; reason?: string }[];
  deferred: Id<'rul'>[];
  /** When the scheduler should run next (null: nothing scheduled). */
  nextAt: Date | null;
}

/** Runs the organization's due scheduled automations once (the job's work). */
export async function runScheduler(
  deps: AiDeps,
  input: {
    organizationId: ScopeOrganizationId;
    host: RunCommandHost;
    db?: Database;
    signal?: AbortSignal;
    notifyChanges?: (organizationId: ScopeOrganizationId, seq: string) => void;
  },
): Promise<SchedulerRunResult> {
  const db = input.db ?? deps.database();
  const { organizationId } = input;
  const result: SchedulerRunResult = { ran: [], skipped: [], deferred: [], nextAt: null };
  const now = () => new Date(deps.now());
  const due = await db
    .select()
    .from(rules)
    .where(
      organizationScope(organizationId).where(
        rules,
        eq(rules.enabled, true),
        isNull(rules.pausedReason),
        scheduled,
        lte(rules.nextRunAt, now()),
      ),
    )
    .orderBy(asc(rules.nextRunAt), asc(rules.position), asc(rules.id))
    .limit(DUE_BATCH);
  const zones = new Map<string, string>();
  const zoneOf = async (rule: RuleRow) => {
    let zone = zones.get(rule.ownerId);
    if (!zone) {
      ({ timeZone: zone } = await loadAiSettings(db, {
        organizationId,
        userId: rule.ownerId as Id<'usr'>,
      }));
      zones.set(rule.ownerId, zone);
    }
    return zone;
  };
  let retryAt: Date | null = null;
  for (const rule of due) {
    input.signal?.throwIfAborted();
    if (rule.trigger.kind !== 'schedule' || !rule.nextRunAt) continue;
    const slot = rule.nextRunAt;
    const schedule = rule.trigger.schedule;
    const zone = scheduleZone(schedule, await zoneOf(rule));
    if (schedule.pattern.kind === 'beforeEvent') {
      const wake = await wakeEventRule(deps, {
        db,
        rule,
        pattern: schedule.pattern,
        zone,
        now: now(),
        host: input.host,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
      });
      for (const { event, outcome } of wake.ran) {
        result.ran.push({ ruleId: rule.id, slot, outcome, event });
      }
      for (const { event, reason } of wake.skipped) {
        result.skipped.push({ ruleId: rule.id, slot, event, reason });
      }
      if (wake.deferred.length > 0) result.deferred.push(rule.id);
      await advance(db, rule, slot, wake.next, input.notifyChanges);
      // A slot that passed while this wake ran its events is due now (not "future" below).
      if (wake.next.getTime() <= now().getTime() && (!retryAt || now() < retryAt)) {
        retryAt = now();
      }
      continue;
    }
    // A slot that already has an open run (deferred while AI was paused, or interrupted) is
    // honoured whatever the missed-run policy: it runs now and resumes that run.
    const decision = (await openSlotRun(db, rule, slot))
      ? ({ run: true, missed: false, next: nextSlot(schedule, zone, now(), slot) } as const)
      : decideSlot(schedule, zone, slot, now());
    if (decision.run) {
      // AI paused, for any reason (a provider source's too, even where the owner's own provider
      // would answer): the slot waits with its run open (the resume hook brings the scheduler
      // back).
      const state = await effectiveAiState(
        deps,
        { organizationId, userId: rule.ownerId as Id<'usr'> },
        { db, ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}) },
      );
      if (state?.pausedReason) {
        await openAutomationRun(deps, rule, { kind: 'schedule', slot }).catch((error: unknown) => {
          if (!(error instanceof RunInactiveError)) throw error;
        });
      }
      const outcome: AutomationOutcome | null = state?.pausedReason
        ? null
        : await executeAutomation(
            deps,
            rule,
            { kind: 'schedule', slot },
            {
              host: input.host,
              ...(input.signal ? { signal: input.signal } : {}),
              ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
            },
          );
      if (!outcome || outcome.status === 'deferred') {
        result.deferred.push(rule.id);
        const at = new Date(now().getTime() + SCHEDULE_DEFERRED_RETRY_MS);
        if (!retryAt || at < retryAt) retryAt = at;
        continue;
      }
      result.ran.push({ ruleId: rule.id, slot, outcome });
    } else {
      result.skipped.push({ ruleId: rule.id, slot });
    }
    await advance(db, rule, slot, decision.next, input.notifyChanges);
  }
  // Next wake: the earliest future slot, a deferred retry, or now when the batch was full.
  const [earliest] = await db
    .select({ at: min(rules.nextRunAt) })
    .from(rules)
    .where(
      organizationScope(organizationId).where(
        rules,
        eq(rules.enabled, true),
        isNull(rules.pausedReason),
        scheduled,
        gt(rules.nextRunAt, now()),
      ),
    );
  const candidates = [
    earliest?.at ?? null,
    retryAt,
    due.length === DUE_BATCH ? now() : null,
  ].filter((at): at is Date => at !== null);
  result.nextAt = candidates.length
    ? new Date(Math.min(...candidates.map((at) => at.getTime())))
    : null;
  return result;
}

/** Whether the slot's run exists and is still open (deferred or interrupted). */
async function openSlotRun(db: Database, rule: RuleRow, slot: Date): Promise<boolean> {
  const [row] = await db
    .select({ state: aiRuns.state })
    .from(aiRuns)
    .where(
      organizationScope(rule.organizationId).where(
        aiRuns,
        eq(aiRuns.userId, rule.ownerId as Id<'usr'>),
        eq(aiRuns.idempotencyKey, automationRunKey(rule, { kind: 'schedule', slot })),
      ),
    );
  return row?.state === 'running' || row?.state === 'waiting_for_approval';
}

/** Moves the automation from `slot` to `next`, only if no one moved it meanwhile. */
async function advance(
  db: Database,
  rule: RuleRow,
  slot: Date,
  next: Date | null,
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void,
): Promise<void> {
  const seq = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(rules)
      .set({ nextRunAt: next, revision: sql`${rules.revision} + 1`, updatedAt: new Date() })
      .where(
        organizationScope(rule.organizationId).where(
          rules,
          eq(rules.id, rule.id),
          eq(rules.nextRunAt, slot),
        ),
      )
      .returning();
    return row ? appendAutomationChange(tx, row, `automation:${rule.id}`) : undefined;
  });
  if (seq) notifyChanges?.(rule.organizationId, seq);
}

export function schedulerJob(deps: AiDeps): JobDefinition {
  return {
    maxAttempts: 20,
    async handle(ctx) {
      const { organizationId } = ctx.job.payload as Partial<SchedulerPayload>;
      if (!organizationId) return;
      if (await otherSchedulerRunning(ctx.db, organizationId, ctx.job.id)) {
        await ctx.db.transaction((tx) =>
          ensureSchedulerTx(tx, organizationId, new Date(Date.now() + BUSY_RETRY_MS), {
            exceptJobId: ctx.job.id,
            besideRunning: true,
          }),
        );
        return;
      }
      const result = await runScheduler(deps, {
        organizationId,
        host: ctx,
        db: ctx.db,
        signal: ctx.signal,
        notifyChanges: ctx.notifyChanges,
      });
      if (result.nextAt) {
        await ctx.db.transaction((tx) =>
          ensureSchedulerTx(tx, organizationId, result.nextAt!, { exceptJobId: ctx.job.id }),
        );
      }
    },
  };
}

/** Organizations with a due or future scheduled automation and no live scheduler job. */
export async function orphanedSchedulers(
  db: Database,
): Promise<{ organizationId: Id<'org'>; at: Date }[]> {
  const rows = await db
    .select({ organizationId: rules.organizationId, at: min(rules.nextRunAt) })
    .from(rules)
    .where(
      and(
        eq(rules.enabled, true),
        isNull(rules.pausedReason),
        scheduled,
        sql`${rules.nextRunAt} is not null`,
        sql`not exists (select 1 from public.jobs j where j.kind = ${AI_SCHEDULER_JOB}
          and j.payload ->> 'organizationId' = ${rules.organizationId}
          and j.status in ('queued', 'running'))`,
      ),
    )
    .groupBy(rules.organizationId);
  return rows.flatMap((row) =>
    row.at ? [{ organizationId: row.organizationId, at: row.at }] : [],
  );
}
