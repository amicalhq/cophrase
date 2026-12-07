// SPDX-License-Identifier: AGPL-3.0-only

// Running one automation on one target: the pipeline drain for new mail, the scheduler for a due
// slot, `run_now` for a manual run. Call outside any open transaction.
//
// One run per automation and target (`idempotencyKey`): `automation:<ruleId>:<type>:<messageId>`
// for mail (so a duplicated event never runs an automation twice on a message),
// `schedule:<ruleId>:<slot>`, `manual:<ruleId>:<commandId>`, and for event-relative schedules one
// run per event instance and start, `event:<ruleId>:<eventId>:<instanceKey>:<startInstant>` (a
// moved event is a new run; an event instance that changed by the time its plan is made ends the
// run `succeeded` with reason `event_changed` and nothing else). The run's plan (conditions and
// resolved steps) is committed first, then its actions are reserved against the hourly cap,
// then each step acts:
//
// - `auto`: commands through `issueRunCommand` (origin and change actor `automation:<id>`, ids
//   derived from the run and step, so a resumed run replays instead of applying twice); a
//   `draft_reply` step creates the draft (marked as written by AI).
// - `suggest`: every mail change becomes one pending proposal (ids derived from the run and
//   step); a `draft_reply` step runs the skill and stores the text in the proposal, and the
//   draft is created only on accept.
//
// In both modes a `brief` step stores the brief in Briefs with its notification, and a `notify`
// step notifies: they change no mail. No step sends (there is no send step). Steps issue
// commands, never domain events, so automations cannot trigger each other.
//
// Commands, notifications and skips are run here for every step kind; skill runs and a kind's own
// `step` actions are run by the kind that planned them (`step-kinds.ts`).
//
// Model answers (a skill step's text) are committed to the skill's run before anything uses
// them; a resumed run reads them back and the model is not asked twice. A step that cannot run
// because AI is paused or unavailable defers the whole run (the caller keeps the event pending)
// and the next attempt resumes the same run; AI that is not set up fails the step instead.
//
// Conditions that depend on a body that could not be read make no plan: the run stays open with
// nothing done (`deferred`, code `body_unavailable`) and the next attempt plans it. On the last
// attempt (`lastAttempt`) the run ends `failed` with that code, nothing having acted, so the
// automation shows in Activity as stopped rather than as "did not match".
import { organizationScope } from '@cophrase/db';
import type { CalendarEventDetail, Deployment, EventInstanceRef } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createNotificationIn, type RequestContext } from '@cophrase/server';
import { eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { AutomationGoneError } from '../briefs/brief.ts';
import { insertProposals, type NewProposal } from '../proposals/repository.ts';
import { BODY_UNAVAILABLE } from '../labeling/filters.ts';
import type { AiErrorCode } from '../runtime/errors.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import {
  createRun,
  issueRunCommand,
  loadRun,
  loadRunByKey,
  lockActiveRun,
  recordRunThreads,
  RunInactiveError,
  runRequestContext,
  setRunState,
  updateRun,
  type RunCommandHost,
  type RunRow,
} from '../runs/index.ts';
import { rules } from '../schema.ts';
import { changeOf, eventChange, startInstant } from '../scheduler/patterns.ts';
import { scheduleZone } from '../scheduler/schedule.ts';
import { skillServices } from '../skills/services.ts';
import { stableId } from '../skills/output.ts';
import { reserveActions } from './cap.ts';
import { foreignKeyViolation, type ActionOutcome } from './outcome.ts';
import {
  makePlan,
  storedPlan,
  type AutomationPlan,
  type ConditionContext,
  type PlannedAction,
} from './plan.ts';
import { appendAutomationChange, ruleWorkspace, type RuleRow } from './repository.ts';
import { runnerOf } from './step-kinds.ts';

export type AutomationTarget =
  | { kind: 'mail'; eventType: 'mail.received' | 'mail.sent'; messageId: Id<'msg'> }
  | { kind: 'schedule'; slot: Date }
  /**
   * One event instance of a `beforeEvent` schedule; `detail`: the instance as the wake just read
   * it (saves a second read when the plan is made).
   */
  | { kind: 'event'; event: EventInstanceRef; detail?: CalendarEventDetail }
  | { kind: 'manual'; commandId: Id<'cmd'>; threadId?: Id<'thr'> };

export type AutomationOutcome =
  | {
      status: 'done';
      runId: Id<'run'>;
      matched: boolean;
      /** Proposals created by this attempt. */
      proposals: Id<'prp'>[];
      errorCode: string | null;
    }
  /** AI cannot run now (paused, ceiling, unconfigured, providers down): try again later. */
  | {
      status: 'deferred';
      runId: Id<'run'>;
      errorCode: AiErrorCode | 'calendar_unavailable' | typeof BODY_UNAVAILABLE;
    }
  /** Over the hourly cap: the automation was paused, nothing ran. */
  | { status: 'capped'; runId: Id<'run'> }
  /** The automation is disabled, paused or gone, or the user cancelled the run. */
  | { status: 'inactive'; runId: Id<'run'> | null };

export interface ExecuteOptions {
  host: RunCommandHost;
  signal?: AbortSignal;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
  /** Mail runs: how conditions read content that is not complete yet. */
  conditions?: ConditionContext;
  /** Mail runs: no further attempt follows, so a body still missing is given up on. */
  lastAttempt?: boolean;
}

export function automationRunKey(rule: Pick<RuleRow, 'id'>, target: AutomationTarget): string {
  switch (target.kind) {
    case 'mail':
      return `automation:${rule.id}:${target.eventType}:${target.messageId}`;
    case 'schedule':
      return `schedule:${rule.id}:${target.slot.toISOString()}`;
    case 'event':
      return `event:${rule.id}:${target.event.eventId}:${target.event.instanceKey}:${startInstant(target.event)}`;
    case 'manual':
      return `manual:${rule.id}:${target.commandId}`;
  }
}

/** Scheduled and manual automations keep "since last run". */
const sinceLastRunTrigger = (rule: Pick<RuleRow, 'trigger'>) =>
  rule.trigger.kind !== 'mail.received' && rule.trigger.kind !== 'mail.sent';

/** The run waits for AI (paused, ceiling, providers down): it stays open and resumes later. */
interface DeferredStep {
  kind: 'automation_deferred';
  key: string;
  reason: string;
  at: string;
  [field: string]: unknown;
}

interface StepFailure {
  kind: 'automation_step';
  key: string;
  index: number;
  status: 'failed';
  errorCode: string;
  [field: string]: unknown;
}

/** Opens the automation's run for `target` (the same run again on a retry or resume). */
export async function openAutomationRun(
  deps: AiDeps,
  rule: RuleRow,
  target: AutomationTarget,
): Promise<RunRow> {
  const { run } = await createRun(
    deps.database(),
    { organizationId: ruleWorkspace(rule), userId: rule.ownerId as Id<'usr'> },
    {
      initiator: `automation:${rule.id}`,
      trigger:
        target.kind === 'mail'
          ? target.eventType
          : target.kind === 'schedule' || target.kind === 'event'
            ? 'schedule'
            : 'user',
      idempotencyKey: automationRunKey(rule, target),
    },
    new Date(deps.now()),
  );
  return run;
}

/**
 * Runs `rule` on `target`; see the header. An automation deleted mid-run ends the run quietly
 * (`inactive`): its rows would reference the deleted automation.
 */
export async function executeAutomation(
  deps: AiDeps,
  rule: RuleRow,
  target: AutomationTarget,
  options: ExecuteOptions,
): Promise<AutomationOutcome> {
  try {
    return await executeAutomationOnce(deps, rule, target, options);
  } catch (error) {
    if (!(error instanceof AutomationGoneError) && !foreignKeyViolation(error)) throw error;
    const db = deps.database();
    const [still] = await db
      .select({ id: rules.id })
      .from(rules)
      .where(organizationScope(ruleWorkspace(rule)).where(rules, eq(rules.id, rule.id)));
    if (still) throw error;
    // The run (if it was opened) ends cancelled, not left running.
    const owner = { organizationId: ruleWorkspace(rule), userId: rule.ownerId as Id<'usr'> };
    const run = await loadRunByKey(db, owner, automationRunKey(rule, target));
    if (run) {
      await setRunState(db, owner, run.id, 'cancelled', new Date(deps.now()), {
        errorCode: 'automation_deleted',
      });
    }
    return { status: 'inactive', runId: run?.id ?? null };
  }
}

async function executeAutomationOnce(
  deps: AiDeps,
  rule: RuleRow,
  target: AutomationTarget,
  options: ExecuteOptions,
): Promise<AutomationOutcome> {
  const db: Database = deps.database();
  const deployment: Deployment = deps.options.deployment ?? 'remote';
  const now = () => new Date(deps.now());
  const userId = rule.ownerId as Id<'usr'>;
  const owner = { organizationId: ruleWorkspace(rule), userId };
  const manual = target.kind === 'manual';

  let run: RunRow;
  try {
    run = await openAutomationRun(deps, rule, target);
  } catch (error) {
    if (error instanceof RunInactiveError) return { status: 'inactive', runId: error.runId };
    throw error;
  }
  if (run.state === 'succeeded') {
    // A crash after the run succeeded may have skipped recording its start.
    if (sinceLastRunTrigger(rule)) {
      await recordSucceededStart(db, rule, run.startedAt, options.notifyChanges);
    }
    return { status: 'done', runId: run.id, matched: true, proposals: [], errorCode: null };
  }

  // The plan: made once and committed before any step acts.
  let plan = storedPlan(run);
  if (!plan) {
    const { timeZone } = await loadAiSettings(db, owner);
    // An event instance is checked now (the wake's fresh read, or a re-read): one gone,
    // cancelled, moved or declined is not prepared. A failed calendar read defers the run (it
    // stays open; the next wake resumes it while the event has not started).
    let change: string | null = null;
    if (
      target.kind === 'event' &&
      rule.trigger.kind === 'schedule' &&
      rule.trigger.schedule.pattern.kind === 'beforeEvent'
    ) {
      const { filter } = rule.trigger.schedule.pattern;
      const zone = scheduleZone(rule.trigger.schedule, timeZone);
      try {
        change = target.detail
          ? changeOf(target.detail, target.event, filter, zone)
          : await eventChange(skillServices(deps).calendar, owner, target.event, filter, zone);
      } catch {
        const deferred: DeferredStep = {
          kind: 'automation_deferred',
          key: 'deferred:calendar_unavailable',
          reason: 'calendar_unavailable',
          at: now().toISOString(),
        };
        await updateRun(db, owner, run.id, { steps: [deferred] }, now());
        return { status: 'deferred', runId: run.id, errorCode: 'calendar_unavailable' };
      }
    }
    const made = await makePlan(
      db,
      rule,
      target.kind === 'mail'
        ? { kind: 'message', messageId: target.messageId }
        : target.kind === 'manual' && target.threadId
          ? { kind: 'thread', threadId: target.threadId }
          : target.kind === 'event'
            ? { kind: 'event', event: target.event, change }
            : { kind: 'none' },
      {
        now: now(),
        zone: timeZone,
        checkConditions: target.kind === 'mail',
        conditions: options.conditions,
      },
    );
    if (made.reason === BODY_UNAVAILABLE && !options.lastAttempt) {
      const deferred: DeferredStep = {
        kind: 'automation_deferred',
        key: `deferred:${BODY_UNAVAILABLE}`,
        reason: BODY_UNAVAILABLE,
        at: now().toISOString(),
      };
      await updateRun(db, owner, run.id, { steps: [deferred] }, now());
      return { status: 'deferred', runId: run.id, errorCode: BODY_UNAVAILABLE };
    }
    await updateRun(
      db,
      owner,
      run.id,
      { steps: [made], ...(made.target ? { addInputRefs: [made.target] } : {}) },
      now(),
      { states: ['running'] },
    );
    const reread = await loadRun(db, owner, run.id);
    plan = reread ? storedPlan(reread) : undefined;
    if (!plan) return { status: 'inactive', runId: run.id };
  }
  if (plan.reason === BODY_UNAVAILABLE) {
    await setRunState(db, owner, run.id, 'failed', now(), { errorCode: BODY_UNAVAILABLE });
    return {
      status: 'done',
      runId: run.id,
      matched: false,
      proposals: [],
      errorCode: BODY_UNAVAILABLE,
    };
  }
  if (!plan.matched) {
    await setRunState(db, owner, run.id, 'succeeded', now());
    return { status: 'done', runId: run.id, matched: false, proposals: [], errorCode: null };
  }

  const acting = plan.actions.filter((action) => action.kind !== 'skip');
  if (acting.length > 0) {
    const reserved = await reserveActions(db, run, rule, acting.length, { now: now(), manual });
    if (!reserved.ok) {
      if (reserved.reason === 'hourly_cap') {
        await setRunState(db, owner, run.id, 'failed', now(), { errorCode: 'hourly_cap' });
        const last = reserved.seqs.at(-1);
        if (last) options.notifyChanges?.(ruleWorkspace(rule), last);
        return { status: 'capped', runId: run.id };
      }
      await setRunState(db, owner, run.id, 'cancelled', now(), {
        errorCode: 'automation_inactive',
      });
      return { status: 'inactive', runId: run.id };
    }
  }

  const ctx = runRequestContext(run, deployment);
  const proposals: NewProposal[] = [];
  let firstError: string | null = null;
  const fail = async (action: PlannedAction, errorCode: string) => {
    firstError ??= errorCode;
    const step: StepFailure = {
      kind: 'automation_step',
      key: `step:${action.index}`,
      index: action.index,
      status: 'failed',
      errorCode,
    };
    await updateRun(db, owner, run.id, { steps: [step] }, now());
  };

  try {
    for (const action of plan.actions) {
      options.signal?.throwIfAborted();
      const outcome = await runAction(deps, {
        action,
        plan,
        rule,
        run,
        ctx,
        options,
        proposals,
        now,
      });
      if (outcome.kind === 'deferred') {
        // The run stays open (not a failure): the next attempt resumes it.
        const deferred: DeferredStep = {
          kind: 'automation_deferred',
          key: `deferred:${outcome.code}`,
          reason: outcome.code,
          at: now().toISOString(),
        };
        await updateRun(db, owner, run.id, { steps: [deferred] }, now());
        return { status: 'deferred', runId: run.id, errorCode: outcome.code };
      }
      if (outcome.kind === 'failed') await fail(action, outcome.code);
    }
  } catch (error) {
    if (error instanceof RunInactiveError) return { status: 'inactive', runId: run.id };
    throw error;
  }

  let created: Id<'prp'>[] = [];
  if (proposals.length > 0) {
    const inserted = await db
      .transaction(async (tx) => {
        // An automation deleted meanwhile proposes nothing (its row is held until the proposals
        // are in, so the delete waits or wins; taken before the run's row, the order a delete's
        // cascade to its runs takes), nor does a run cancelled meanwhile.
        const [live] = await tx
          .select({ id: rules.id })
          .from(rules)
          .where(organizationScope(ruleWorkspace(rule)).where(rules, eq(rules.id, rule.id)))
          .for('share');
        if (!live) return null;
        await lockActiveRun(tx, owner, run.id);
        return insertProposals(tx, {
          organizationId: ruleWorkspace(rule),
          userId,
          runId: run.id,
          ruleId: rule.id,
          proposals,
          now: now(),
          actor: `automation:${rule.id}`,
        });
      })
      .catch((error: unknown) => {
        if (error instanceof RunInactiveError) return null;
        throw error;
      });
    if (!inserted) return { status: 'inactive', runId: run.id };
    created = inserted.created;
    await recordRunThreads(
      db,
      owner,
      run.id,
      proposals.flatMap((p) => (p.targetThreadId ? [p.targetThreadId] : [])),
    );
    const last = inserted.seqs.at(-1);
    if (last) options.notifyChanges?.(ruleWorkspace(rule), last);
  }

  const finished = await setRunState(
    db,
    owner,
    run.id,
    firstError ? 'failed' : 'succeeded',
    now(),
    firstError ? { errorCode: firstError } : {},
  );
  // "Since last run" for scheduled and manual runs: the start of the last succeeded run.
  if (finished?.state === 'succeeded' && sinceLastRunTrigger(rule)) {
    await recordSucceededStart(db, rule, finished.startedAt, options.notifyChanges);
  }
  return {
    status: 'done',
    runId: run.id,
    matched: true,
    proposals: created,
    errorCode: firstError,
  };
}

interface ActionInput {
  action: PlannedAction;
  plan: AutomationPlan;
  rule: RuleRow;
  run: RunRow;
  ctx: RequestContext;
  options: ExecuteOptions;
  proposals: NewProposal[];
  now: () => Date;
}

async function runAction(deps: AiDeps, input: ActionInput): Promise<ActionOutcome> {
  const { action, plan, rule, run, ctx, options, proposals, now } = input;
  const db = deps.database();
  const step = `step:${action.index}`;
  switch (action.kind) {
    case 'skip':
      return { kind: 'ok' };
    case 'command': {
      if (plan.mode === 'suggest') {
        proposals.push({
          step,
          action: { kind: 'command', commandType: action.commandType, payload: action.payload },
          targetThreadId: action.threadId,
          targetRef: plan.target,
        });
        return { kind: 'ok' };
      }
      const { response } = await issueRunCommand(
        options.host,
        db,
        run,
        {
          step,
          type: action.commandType,
          payload: action.payload,
          threadIds: [action.threadId],
          mode: 'automation',
          deployment: ctx.deployment,
        },
        now,
      );
      return response.status === 'applied'
        ? { kind: 'ok' }
        : { kind: 'failed', code: response.error.code };
    }
    case 'notify': {
      // Once per run and step (a resumed run finds the notification by its id); none after the
      // run was cancelled.
      const notice = await db.transaction(async (tx) => {
        await lockActiveRun(tx, ctx, run.id);
        return createNotificationIn(tx, {
          id: stableId('ntf', `${run.id}:${step}`),
          organizationId: ruleWorkspace(rule),
          userId: run.userId,
          data: action.data,
        });
      });
      if (notice.seq) options.notifyChanges?.(ruleWorkspace(rule), notice.seq);
      return { kind: 'ok' };
    }
    case 'skill':
    case 'step': {
      // Run by the step kind that planned it (`step-kinds.ts`).
      const runner = runnerOf(action);
      if (!runner) return { kind: 'failed', code: 'unsupported_step' };
      return runner(action, { deps, plan, rule, run, ctx, options, proposals, now });
    }
  }
}

/** Moves the rule's `last_succeeded_run_started_at` forward to `startedAt` (never back). */
async function recordSucceededStart(
  db: Database,
  rule: RuleRow,
  startedAt: Date,
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void,
): Promise<void> {
  const seq = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(rules)
      .set({
        lastSucceededRunStartedAt: startedAt,
        revision: sql`${rules.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(
        organizationScope(ruleWorkspace(rule)).where(
          rules,
          eq(rules.id, rule.id),
          or(
            isNull(rules.lastSucceededRunStartedAt),
            lt(rules.lastSucceededRunStartedAt, startedAt),
          ),
        ),
      )
      .returning();
    return row ? appendAutomationChange(tx, row, `automation:${rule.id}`) : undefined;
  });
  if (seq) notifyChanges?.(ruleWorkspace(rule), seq);
}
