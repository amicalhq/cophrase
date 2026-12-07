// SPDX-License-Identifier: AGPL-3.0-only

// `ai.automation.create`, `ai.automation.update` (also enable, disable, and resume after the
// hourly cap with `enabled: true`), `ai.automation.delete` and `ai.automation.run_now`.
//
// Automations belong to the caller. Each step is checked by its kind (`step-kinds.ts`): label
// steps must name a label the caller can use (their own or the organization's app label, or a
// provider label of a mailbox they can read); run-skill steps a skill that runs in automations
// (`draft_reply`, `brief`). Schedules need a valid zone and
// cron expression whose runs are at least `AI_LIMITS.scheduleMinMinutes` apart (`too_frequent`,
// checked in the schedule's zone), and at most `AI_LIMITS.scheduledAutomationsPerUser` scheduled
// automations per user (`conflict`, code `scheduled_automation_limit`). A scheduled automation keeps `next_run_at` (the next slot after now, in the
// schedule's zone) and the organization's scheduler job is moved to it in the same transaction.
// Event-relative schedules (`beforeEvent`) need the calendar module (`capability_unavailable`
// without it); their `next_run_at` is the next near event slot or a rescan
// (`scheduler/patterns.ts`).
//
// `run_now` runs the automation in `prepare` (outside the transaction; its commands are inner
// commands with ids derived from its run, the run keyed by this command's id), so a retry of an
// uncommitted outer command resumes the same run and its commands replay; `handle` only returns
// the run. A manual run skips the conditions (the user chose the thread).
import { organizationScope, idInUse } from '@cophrase/db';
import {
  AI_COMMANDS,
  AI_LIMITS,
  CreateAutomationPayload,
  DeleteAutomationPayload,
  RunAutomationPayload,
  UpdateAutomationPayload,
  type Automation,
  type AutomationStep,
  type AutomationTrigger,
} from '@cophrase/contracts';
import type { Executor, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  defineCommand,
  ServerError,
  type CommandIdPurpose,
  type PrepareContext,
  type RequestContext,
} from '@cophrase/server';
import { count, eq, max, ne, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { proposalDelete } from '../proposals/repository.ts';
import { loadAiSettings } from '../runtime/settings.ts';
import { aiProposals, rules } from '../schema.ts';
import { ensureSchedulerTx } from '../scheduler/job.ts';
import { resolutionAt, resolveSchedule } from '../scheduler/patterns.ts';
import { scheduleProblem } from '../scheduler/schedule.ts';
import { skillServices } from '../skills/services.ts';
import { executeAutomation } from './execute.ts';
import { automationDelete, automationUpsert, ownRule, toAutomation } from './repository.ts';
import { stepKindOf, validationMemo } from './step-kinds.ts';

/**
 * Refuses a schedule-triggered automation past `AI_LIMITS.scheduledAutomationsPerUser` (counting
 * the user's scheduled automations, enabled or not, other than `except`). Serialized per user by
 * an advisory transaction lock, so two creates cannot both take the last place.
 */
async function checkScheduledLimit(
  tx: Transaction,
  ctx: RequestContext,
  except: Id<'rul'> | null,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`ai.rules.scheduled:${ctx.organizationId}:${ctx.userId}`}, 0))`,
  );
  const [row] = await tx
    .select({ n: count() })
    .from(rules)
    .where(
      organizationScope(ctx.organizationId).where(
        rules,
        eq(rules.ownerType, 'user'),
        eq(rules.ownerId, ctx.userId),
        sql`${rules.trigger} ->> 'kind' = 'schedule'`,
        except ? ne(rules.id, except) : undefined,
      ),
    );
  if (Number(row?.n ?? 0) >= AI_LIMITS.scheduledAutomationsPerUser) {
    throw new ServerError('conflict', 'You have the most scheduled automations allowed', {
      code: 'scheduled_automation_limit',
      limit: AI_LIMITS.scheduledAutomationsPerUser,
    });
  }
}

/**
 * Refuses triggers and steps the caller cannot use: the trigger (a valid schedule) here, each step
 * through its kind's `validate` (`step-kinds.ts`). Exported for compiled drafts, which are checked
 * the same way before the editor shows them. `calendarAvailable` (the calendar module is
 * composed) is checked for event-relative schedules when given; saving always gives it.
 */
export async function checkDefinition(
  tx: Executor,
  ctx: RequestContext,
  trigger: AutomationTrigger,
  steps: readonly AutomationStep[],
  now: Date,
  options: { calendarAvailable?: boolean } = {},
): Promise<void> {
  if (
    trigger.kind === 'schedule' &&
    trigger.schedule.pattern.kind === 'beforeEvent' &&
    options.calendarAvailable === false
  ) {
    throw new ServerError('capability_unavailable', 'Event-relative schedules need the calendar', {
      problem: 'calendar_unavailable',
    });
  }
  if (trigger.kind === 'schedule') {
    const { timeZone } = await loadAiSettings(tx, ctx);
    const problem = scheduleProblem(trigger.schedule, { zone: timeZone, now });
    if (problem) throw new ServerError('bad_request', 'This schedule is not valid', { problem });
  }
  const memo = validationMemo();
  for (const [index, step] of steps.entries()) {
    const kind = stepKindOf(step);
    if (!kind) {
      throw new ServerError('bad_request', 'This step is not available', {
        problem: 'unsupported',
      });
    }
    await kind.validate?.(step, { tx, ctx, trigger, index, now, memo });
  }
}

/**
 * The first `next_run_at` after now for a scheduled automation (null for other triggers): the
 * next slot. An event-relative schedule wakes at once: its slots come from calendar reads, which
 * cannot run inside this transaction (the embedded database refuses statements outside it), so
 * the scheduler resolves them right after commit (its first wake runs an instance whose slot
 * passed within the grace window if its event has not started, then moves to the next slot).
 */
async function firstSlot(
  tx: Executor,
  ctx: RequestContext,
  trigger: AutomationTrigger,
  now: Date,
): Promise<Date | null> {
  if (trigger.kind !== 'schedule') return null;
  if (trigger.schedule.pattern.kind === 'beforeEvent') return now;
  const { timeZone } = await loadAiSettings(tx, ctx);
  const resolution = await resolveSchedule(trigger.schedule, {
    userZone: timeZone,
    now,
    owner: { organizationId: ctx.organizationId, userId: ctx.userId },
  });
  return resolutionAt(resolution);
}

async function scheduleIfDue(tx: Transaction, ctx: RequestContext, next: Date | null) {
  if (next) await ensureSchedulerTx(tx, ctx.organizationId, next);
}

export function automationCommands(deps: AiDeps) {
  const now = () => new Date(deps.now());
  const calendarAvailable = () => skillServices(deps).calendar !== undefined;

  const create = defineCommand({
    type: AI_COMMANDS.createAutomation,
    apiScope: 'person',
    payload: CreateAutomationPayload,
    async handle(ctx, payload, tx): Promise<Automation> {
      const taken = await idInUse(tx, rules, payload.id);
      if (taken) throw new ServerError('conflict', 'An automation with this id exists');
      await checkDefinition(tx, ctx, payload.trigger, payload.steps, now(), {
        calendarAvailable: calendarAvailable(),
      });
      if (payload.trigger.kind === 'schedule') await checkScheduledLimit(tx, ctx, null);
      const [last] = await tx
        .select({ position: max(rules.position) })
        .from(rules)
        .where(
          organizationScope(ctx.organizationId).where(
            rules,
            eq(rules.ownerType, 'user'),
            eq(rules.ownerId, ctx.userId),
          ),
        );
      const next = payload.enabled ? await firstSlot(tx, ctx, payload.trigger, now()) : null;
      const [row] = await tx
        .insert(rules)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            ownerType: 'user',
            ownerId: ctx.userId,
            name: payload.name,
            position: (last?.position ?? -1) + 1,
            enabled: payload.enabled,
            trigger: payload.trigger,
            conditions: payload.conditions,
            steps: payload.steps,
            mode: payload.mode,
            presetKey: payload.presetKey ?? null,
            nextRunAt: next,
            revision: 1,
          }),
        )
        .returning();
      await scheduleIfDue(tx, ctx, next);
      ctx.recordChange(automationUpsert(row!));
      return toAutomation(row!);
    },
  });

  const update = defineCommand({
    type: AI_COMMANDS.updateAutomation,
    apiScope: 'person',
    payload: UpdateAutomationPayload,
    async handle(ctx, payload, tx): Promise<Automation> {
      const current = await ownRule(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such automation');
      if (payload.expectedRevision !== undefined && payload.expectedRevision !== current.revision) {
        throw new ServerError('revision_mismatch', 'The automation was changed elsewhere', {
          id: current.id,
          expectedRevision: payload.expectedRevision,
          currentRevision: current.revision,
        });
      }
      const trigger = payload.trigger ?? current.trigger;
      const steps = payload.steps ?? current.steps;
      if (payload.trigger || payload.steps) {
        await checkDefinition(tx, ctx, trigger, steps, now(), {
          calendarAvailable: calendarAvailable(),
        });
      }
      if (trigger.kind === 'schedule' && current.trigger.kind !== 'schedule') {
        await checkScheduledLimit(tx, ctx, current.id);
      }
      const enabled = payload.enabled ?? current.enabled;
      // Resuming (`enabled: true`) clears an hourly-cap pause.
      const pausedReason = payload.enabled === true ? null : current.pausedReason;
      // A new schedule, or turning it back on, starts from the next slot after now (no catch-up).
      const retime =
        payload.trigger !== undefined || (payload.enabled === true && !current.enabled);
      const next = !enabled
        ? current.nextRunAt
        : retime || (current.pausedReason && !pausedReason)
          ? await firstSlot(tx, ctx, trigger, now())
          : trigger.kind === 'schedule'
            ? current.nextRunAt
            : null;
      const [row] = await tx
        .update(rules)
        .set({
          ...(payload.name !== undefined ? { name: payload.name } : {}),
          ...(payload.conditions !== undefined ? { conditions: payload.conditions } : {}),
          ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
          trigger,
          steps,
          enabled,
          pausedReason,
          nextRunAt: trigger.kind === 'schedule' ? next : null,
          revision: sql`${rules.revision} + 1`,
          updatedAt: now(),
        })
        .where(organizationScope(ctx.organizationId).where(rules, eq(rules.id, current.id)))
        .returning();
      if (enabled && !pausedReason) await scheduleIfDue(tx, ctx, row!.nextRunAt);
      ctx.recordChange(automationUpsert(row!));
      return toAutomation(row!);
    },
  });

  const remove = defineCommand({
    type: AI_COMMANDS.deleteAutomation,
    apiScope: 'settings',
    payload: DeleteAutomationPayload,
    async handle(ctx, payload, tx): Promise<{ id: Id<'rul'> }> {
      const current = await ownRule(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such automation');
      // Its pending proposals go with it (the foreign key cascades): they leave the feed too.
      const pending = await tx
        .select({ id: aiProposals.id, userId: aiProposals.userId, revision: aiProposals.revision })
        .from(aiProposals)
        .where(
          organizationScope(ctx.organizationId).where(
            aiProposals,
            eq(aiProposals.ruleId, current.id),
            eq(aiProposals.state, 'pending'),
          ),
        );
      await tx
        .delete(rules)
        .where(organizationScope(ctx.organizationId).where(rules, eq(rules.id, current.id)));
      for (const proposal of pending) {
        ctx.recordChange(proposalDelete({ ...proposal, revision: proposal.revision + 1 }));
      }
      ctx.recordChange(automationDelete(current));
      return { id: current.id };
    },
  });

  const runNow = defineCommand({
    type: AI_COMMANDS.runAutomation,
    apiScope: 'person',
    payload: RunAutomationPayload,
    async prepare(ctx: PrepareContext, payload): Promise<{ runId: Id<'run'> }> {
      const rule = await ownRule(deps.database(), ctx, payload.id);
      if (!rule) throw new ServerError('not_found', 'No such automation');
      // An event-relative automation runs per event instance; there is none to run by hand.
      if (
        rule.trigger.kind === 'schedule' &&
        rule.trigger.schedule.pattern.kind === 'beforeEvent'
      ) {
        throw new ServerError('bad_request', 'This automation runs before each event', {
          code: 'event_relative',
        });
      }
      const host = {
        runCommand: ctx.runCommand,
        deriveCommandId: (
          _organizationId: Id<'org'>,
          purpose: CommandIdPurpose,
          ...parts: [string, ...string[]]
        ) => ctx.deriveCommandId(purpose, ...parts),
      };
      const outcome = await executeAutomation(
        deps,
        rule,
        {
          kind: 'manual',
          commandId: ctx.commandId,
          ...(payload.threadId ? { threadId: payload.threadId } : {}),
        },
        { host },
      );
      switch (outcome.status) {
        case 'done':
          return { runId: outcome.runId };
        case 'deferred':
          throw new ServerError('conflict', 'AI cannot run now', {
            code: outcome.errorCode,
            runId: outcome.runId,
          });
        case 'capped':
          throw new ServerError('conflict', 'This automation reached its hourly limit', {
            code: 'hourly_cap',
            runId: outcome.runId,
          });
        case 'inactive':
          throw new ServerError('conflict', 'This automation is paused', {
            code: 'automation_inactive',
          });
      }
    },
    async handle(ctx, payload, tx, prepared): Promise<{ runId: Id<'run'> }> {
      if (!(await ownRule(tx, ctx, payload.id))) {
        throw new ServerError('not_found', 'No such automation');
      }
      return { runId: prepared.runId };
    },
  });

  return [create, update, remove, runNow];
}
