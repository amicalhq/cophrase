// SPDX-License-Identifier: AGPL-3.0-only

// The daily brief: runs the `brief` skill over mail since the automation's last succeeded run
// (7 days at most, 24 hours on a first run) and today's calendar, then stores the Markdown with
// its citations in `ai_briefs` (sanitized) and notifies once.
//
// The daily-brief automation's `runSkill { skillKey: 'brief', delivery: 'briefs' }` step calls
// `runBrief` with the rule's `last_succeeded_run_started_at` (automations/execute.ts), which
// moves to the automation run's start once that run succeeded.
import { organizationScope } from '@cophrase/db';
import type { AiBrief, BriefKind, EventInstanceRef } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import type { AiDeps } from '../contribution.ts';
import { sinceLastRunWindow } from '../skills/context.ts';
import { runSkill, type SkillResult } from '../skills/run.ts';
import { loadRun, lockActiveRun, RunInactiveError } from '../runs/lifecycle.ts';
import { skillStepsOf, updateSkillRun } from '../skills/steps.ts';
import { footnoteCitations } from './sanitize.ts';
import { readBrief, storeBrief } from './store.ts';
import { rules } from '../schema.ts';
import { eq } from 'drizzle-orm';

export interface RunBriefInput {
  /** The daily-brief automation (null when run by hand from chat or the palette). */
  ruleId?: Id<'rul'> | null;
  /** When the automation's last succeeded run started; null on a first run. */
  lastSucceededRunStartedAt?: Date | null;
  /** What the brief includes (from the step's `BriefSettings`); both default to true. */
  includeMail?: boolean;
  includeCalendar?: boolean;
  surface?: 'automation' | 'chat' | 'palette';
  runId?: Id<'run'>;
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
}

export interface BriefResult {
  brief: AiBrief;
  skill: SkillResult;
}

/** The automation a brief belongs to was deleted before the brief was stored. */
export class AutomationGoneError extends Error {
  readonly code = 'automation_deleted';
  readonly ruleId: Id<'rul'>;
  constructor(ruleId: Id<'rul'>) {
    super('The automation was deleted');
    this.name = 'AutomationGoneError';
    this.ruleId = ruleId;
  }
}

export async function runBrief(
  deps: AiDeps,
  ctx: RequestContext,
  input: RunBriefInput = {},
): Promise<BriefResult> {
  const skill = await runSkill(deps, ctx, {
    skillKey: 'brief',
    surface: input.surface ?? (input.ruleId ? 'automation' : 'palette'),
    invocation: {
      lastSucceededRunStartedAt: input.lastSucceededRunStartedAt ?? null,
      ...(input.includeMail === false ? { includeMail: false } : {}),
      ...(input.includeCalendar === false ? { includeCalendar: false } : {}),
    },
    // The run stays open until the brief is stored; a retry with the same run id resumes from
    // the stored answer and stores the brief (and its notification) once.
    keepOpen: true,
    ...(input.ruleId ? { ruleId: input.ruleId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  });
  const period =
    skill.context.period ?? sinceLastRunWindow(deps.now(), input.lastSucceededRunStartedAt);
  const brief = await deliverSkillBrief(deps, ctx, skill, {
    kind: 'daily',
    eventRef: null,
    ruleId: input.ruleId ?? null,
    period,
    ...(input.notifyChanges ? { notifyChanges: input.notifyChanges } : {}),
  });
  return { brief, skill };
}

export interface DeliverBriefInput {
  kind: BriefKind;
  /** `meeting_prep`: the event instance prepared. */
  eventRef: EventInstanceRef | null;
  ruleId: Id<'rul'> | null;
  period: { start: Date; end: Date };
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
}

/**
 * Stores a skill run's answer (kept open with `keepOpen`) as a brief with its one notification
 * and finishes the run: once per run (a retry finds the stored brief), nothing for a run
 * cancelled meanwhile, and nothing when the automation was deleted (`AutomationGoneError`).
 */
export async function deliverSkillBrief(
  deps: AiDeps,
  ctx: RequestContext,
  skill: SkillResult,
  input: DeliverBriefInput,
): Promise<AiBrief> {
  const period = input.period;
  const now = new Date(deps.now());
  const run = await loadRun(deps.database(), ctx, skill.runId);
  const storedBrief = run ? skillStepsOf(run, 'brief')[0] : undefined;
  if (storedBrief) {
    // A retry of a run that already stored its brief: the same brief, no second notification.
    const brief = await readBrief(deps.database(), ctx, storedBrief.briefId);
    if (brief) return brief;
  }
  // Citations as numbered footnotes, one per cited thread or event.
  const footnoted = footnoteCitations(skill.text, skill.context.citable);
  const store = () =>
    deps.database().transaction(async (tx) => {
      // An automation's brief holds the automation's row first (the order a delete takes: the
      // rule, then the cascade to its runs), so storing never deadlocks with a delete; a deleted
      // automation stores nothing.
      if (input.ruleId) {
        const [rule] = await tx
          .select({ id: rules.id })
          .from(rules)
          .where(organizationScope(ctx.organizationId).where(rules, eq(rules.id, input.ruleId)))
          .for('share');
        if (!rule) throw new AutomationGoneError(input.ruleId);
      }
      // A run cancelled after its answer stores no brief and sends no notification.
      await lockActiveRun(tx, ctx, skill.runId);
      return storeBrief(
        tx,
        {
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          kind: input.kind,
          eventRef: input.eventRef,
          runId: skill.runId,
          ruleId: input.ruleId,
          periodStart: period.start,
          periodEnd: period.end,
          content: footnoted.text,
          citations: footnoted.citations,
        },
        now,
      );
    });
  let stored: Awaited<ReturnType<typeof store>>;
  try {
    stored = await store();
  } catch (error) {
    if (error instanceof RunInactiveError) throw error;
    if (error instanceof AutomationGoneError) {
      await updateSkillRun(
        deps.database(),
        ctx,
        skill.runId,
        { state: 'cancelled', errorCode: 'automation_deleted' },
        now,
      );
      throw error;
    }
    // Left resumable: a retry with this run id stores the brief from the stored answer.
    await updateSkillRun(
      deps.database(),
      ctx,
      skill.runId,
      { state: 'failed', errorCode: 'internal' },
      now,
    );
    throw error;
  }
  await updateSkillRun(
    deps.database(),
    ctx,
    skill.runId,
    {
      ...(stored.created ? { steps: [{ kind: 'brief' as const, briefId: stored.brief.id }] } : {}),
      state: 'succeeded',
    },
    now,
  );
  const last = stored.seqs.at(-1);
  if (last) input.notifyChanges?.(ctx.organizationId, last);
  return stored.brief;
}
