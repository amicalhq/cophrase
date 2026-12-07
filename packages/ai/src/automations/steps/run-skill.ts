// SPDX-License-Identifier: AGPL-3.0-only

// `runSkill`: runs a skill that runs in automations: a built-in or one of the owner's custom
// skills (surface `automation`; an imported one only once confirmed). A `brief` goes to Briefs
// (with its notification) or to one notification and needs no thread; `meeting_prep` needs an
// event-relative trigger, reads the event instance recorded in the run's plan and goes to Briefs
// as a `meeting_prep` note (briefs/meeting-prep.ts) or to one notification; a `draft` skill needs a mail
// or manual trigger and a thread, and creates the draft (`auto`) or proposes its text (`suggest`,
// the draft is created on accept); other text skills go to one notification; an `actions` skill
// (delivery `thread`) acts on the thread under the approval policy, every action a proposal in
// `suggest` mode (`steps/actions.ts`). `json` skills are refused as steps
// (`output_not_deliverable`). A custom skill that needs a thread (its context reads the thread or
// message, or it drafts or acts) is skipped `no_thread` on a run without one. A skill with tools
// runs on the agent path and may wait for the user's approval; its answer then stays in its run.
//
// The skill's answer is committed to its own run (`run:<automation run>:step:<n>`) before
// anything uses it, so a resumed automation run never asks the model twice. AI paused or
// unavailable defers the whole automation run; AI not set up fails the step.
import { BriefSettings } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { createNotificationIn, ServerError } from '@cophrase/server';
import { AutomationGoneError, runBrief } from '../../briefs/brief.ts';
import { runMeetingPrep } from '../../briefs/meeting-prep.ts';
import { sanitizeNotifyText } from '../../briefs/sanitize.ts';
import { lockActiveRun, RunInactiveError } from '../../runs/index.ts';
import { recordAutomationDelivery } from '../../skills/delivery.ts';
import { stableId } from '../../skills/output.ts';
import { loadSkill } from '../../skills/overrides.ts';
import { builtInSkill, type ResolvedSkill } from '../../skills/registry.ts';
import { runSkill } from '../../skills/run.ts';
import { deferrable, failureCode, foreignKeyViolation, type ActionOutcome } from '../outcome.ts';
import type { PlannedAction } from '../plan.ts';
import type { StepKind, StepRunning } from '../step-kinds.ts';

/** A custom skill needs the triggering thread (custom skills are planned against the database). */
function customNeedsThread(skill: Pick<ResolvedSkill, 'config'>): boolean {
  return (
    skill.config.output === 'draft' ||
    skill.config.output === 'actions' ||
    skill.config.context.some((spec) => spec.kind === 'thread' || spec.kind === 'message')
  );
}

export const runSkillStep: StepKind<'runSkill'> = {
  // Built-ins are known here; a custom skill is checked when planned.
  needsThread: (step) =>
    builtInSkill(step.skillKey)
      ? step.skillKey !== 'brief' && step.skillKey !== 'meeting_prep'
      : false,
  async validate(step, { tx, ctx, trigger }) {
    // The automation's owner's skill: a built-in with their override, or their custom skill.
    const skill = await loadSkill(tx, ctx, step.skillKey);
    if (!skill?.config.surfaces.includes('automation')) {
      throw new ServerError('bad_request', 'This skill does not run in automations', {
        skillKey: step.skillKey,
      });
    }
    if (!skill.confirmed) {
      throw new ServerError('forbidden', 'Confirm this skill before it runs', {
        skillKey: step.skillKey,
        code: 'skill_not_confirmed',
      });
    }
    if (skill.config.output === 'json' || skill.config.output === 'labels') {
      throw new ServerError('bad_request', 'This skill’s answer cannot be delivered by a step', {
        skillKey: step.skillKey,
        code: 'output_not_deliverable',
      });
    }
    if (
      skill.config.output === 'draft' &&
      trigger.kind !== 'mail.received' &&
      trigger.kind !== 'mail.sent' &&
      trigger.kind !== 'manual'
    ) {
      throw new ServerError('bad_request', 'A draft reply needs a mail trigger', {
        skillKey: step.skillKey,
      });
    }
    if (
      step.skillKey === 'meeting_prep' &&
      !(trigger.kind === 'schedule' && trigger.schedule.pattern.kind === 'beforeEvent')
    ) {
      throw new ServerError('bad_request', 'Meeting prep needs an event-relative schedule', {
        skillKey: step.skillKey,
      });
    }
    if (step.skillKey === 'brief' && !BriefSettings.safeParse(step.settings).success) {
      throw new ServerError('bad_request', 'A brief includes mail or the calendar', {
        skillKey: step.skillKey,
      });
    }
    if (
      skill.config.output === 'actions' &&
      trigger.kind !== 'mail.received' &&
      trigger.kind !== 'mail.sent' &&
      trigger.kind !== 'manual'
    ) {
      throw new ServerError('bad_request', 'Actions need a mail trigger', {
        skillKey: step.skillKey,
      });
    }
    // Drafts and actions go to their thread; text goes to Briefs (the brief) or a notification.
    const deliveries =
      skill.config.output === 'draft' || skill.config.output === 'actions'
        ? ['thread']
        : step.skillKey === 'brief' || step.skillKey === 'meeting_prep'
          ? ['briefs', 'notification']
          : ['notification'];
    if (!deliveries.includes(step.delivery)) {
      throw new ServerError('bad_request', 'This skill cannot be delivered there', {
        skillKey: step.skillKey,
        delivery: step.delivery,
      });
    }
  },
  async plan(step, { db, index, thread, ownerId, organizationId }) {
    if (!thread && !builtInSkill(step.skillKey)) {
      const custom = await loadSkill(db, { organizationId, userId: ownerId }, step.skillKey);
      if (custom && customNeedsThread(custom)) {
        return { index, kind: 'skip', step: step.kind, reason: 'no_thread' };
      }
    }
    return {
      index,
      kind: 'skill',
      skillKey: step.skillKey,
      settings: step.settings,
      delivery: step.delivery,
      threadId: thread,
    };
  },
  run: runSkillAction,
};

async function runSkillAction(action: PlannedAction, input: StepRunning): Promise<ActionOutcome> {
  if (action.kind !== 'skill') return { kind: 'failed', code: 'internal' };
  const { deps, plan, rule, run, ctx, options, proposals } = input;
  const db = deps.database();
  const step = `step:${action.index}`;
  const childRunId = stableId('run', `${run.id}:${step}`);
  try {
    const includes = action.skillKey === 'brief' ? BriefSettings.safeParse(action.settings) : null;
    const brief = includes?.success ? includes.data : null;
    if (action.skillKey === 'brief' && action.delivery === 'briefs') {
      await runBrief(deps, ctx, {
        includeMail: brief?.includeMail ?? true,
        includeCalendar: brief?.includeCalendar ?? true,
        ruleId: rule.id,
        lastSucceededRunStartedAt: plan.since ? new Date(plan.since) : null,
        surface: 'automation',
        runId: childRunId,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.notifyChanges ? { notifyChanges: options.notifyChanges } : {}),
      });
      return { kind: 'ok' };
    }
    if (action.skillKey === 'meeting_prep' && action.delivery === 'briefs') {
      // Without its event (a plan that carries none) there is nothing to prepare.
      if (!plan.event) return { kind: 'failed', code: 'no_event' };
      await runMeetingPrep(deps, ctx, {
        event: plan.event,
        ruleId: rule.id,
        runId: childRunId,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.notifyChanges ? { notifyChanges: options.notifyChanges } : {}),
      });
      return { kind: 'ok' };
    }
    const suggest = plan.mode === 'suggest';
    const result = await runSkill(deps, ctx, {
      skillKey: action.skillKey,
      surface: 'automation',
      invocation:
        action.skillKey === 'brief'
          ? {
              lastSucceededRunStartedAt: plan.since ? new Date(plan.since) : null,
              includeMail: brief?.includeMail ?? true,
              includeCalendar: brief?.includeCalendar ?? true,
            }
          : {
              ...(action.threadId ? { threadId: action.threadId } : {}),
              // A custom skill reading mail since the last run.
              lastSucceededRunStartedAt: plan.since ? new Date(plan.since) : null,
              // An event-relative run's instance (the `event` and `eventThreads` context).
              ...(plan.event ? { event: plan.event } : {}),
            },
      settings: action.settings,
      ruleId: rule.id,
      automationMode: plan.mode,
      runId: childRunId,
      draftDelivery: suggest ? 'text' : 'create',
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.notifyChanges ? { notifyChanges: options.notifyChanges } : {}),
    });
    // A skill with tools waiting for the user's approval: the user is told (`ai_approval`), and
    // a notification step's answer is delivered when the resumed run finishes (skills/delivery.ts).
    if (result.waitingForApproval) {
      const notificationId = stableId('ntf', `${run.id}:${step}`);
      if (action.delivery === 'notification') {
        await recordAutomationDelivery(
          db,
          ctx,
          result.runId,
          {
            notificationId,
            data: {
              kind: 'ai_notify',
              ruleId: rule.id,
              mailboxId: (plan.target?.mailboxId as Id<'mbx'> | undefined) ?? null,
              threadId: action.threadId,
            },
          },
          input.now(),
        );
      }
      const notice = await db.transaction(async (tx) => {
        await lockActiveRun(tx, ctx, run.id);
        return createNotificationIn(tx, {
          id: stableId('ntf', `${run.id}:${step}:approval`),
          organizationId: rule.organizationId,
          userId: run.userId,
          data: { kind: 'ai_approval', runId: result.runId },
        });
      });
      if (notice.seq) options.notifyChanges?.(rule.organizationId, notice.seq);
      return { kind: 'ok' };
    }
    if (action.delivery === 'notification' && result.output === 'text') {
      // The output as one plain-text notification (once per run and step).
      const notice = await db.transaction(async (tx) => {
        await lockActiveRun(tx, ctx, run.id);
        return createNotificationIn(tx, {
          id: stableId('ntf', `${run.id}:${step}`),
          organizationId: rule.organizationId,
          userId: run.userId,
          data: {
            kind: 'ai_notify',
            ruleId: rule.id,
            mailboxId: (plan.target?.mailboxId as Id<'mbx'> | undefined) ?? null,
            threadId: action.threadId,
            text: sanitizeNotifyText(result.text).slice(0, 300),
          },
        });
      });
      if (notice.seq) options.notifyChanges?.(rule.organizationId, notice.seq);
      return { kind: 'ok' };
    }
    if (suggest && result.output === 'draft' && action.threadId) {
      proposals.push({
        step,
        action: { kind: 'draft', threadId: action.threadId, text: result.text },
        targetThreadId: action.threadId,
        targetRef: plan.target,
      });
    }
    return { kind: 'ok' };
  } catch (error) {
    if (deferrable(error)) return { kind: 'deferred', code: error.code };
    // The automation was deleted meanwhile (the caller ends the run quietly).
    if (error instanceof AutomationGoneError || foreignKeyViolation(error)) throw error;
    if (error instanceof RunInactiveError && error.runId === run.id) throw error;
    return { kind: 'failed', code: failureCode(error) };
  }
}
