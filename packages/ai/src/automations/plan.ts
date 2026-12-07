// SPDX-License-Identifier: AGPL-3.0-only

// An automation run's plan: whether the conditions held on the triggering message and what each
// configured step becomes (a command with its payload, a skill to run, a notification), resolved
// once and committed to the run before anything acts on it. A resumed run reads the stored plan,
// so conditions are not evaluated again against a thread its own steps already changed, and
// every command it issues carries the same payload under the same derived id.
//
// Steps act on the triggering message's thread. A step that needs a thread is skipped
// (`no_thread`) for a schedule or a manual run without one. Each step kind plans itself
// (`step-kinds.ts`, one file per kind in `steps/`). An event-relative run records its event
// instance (`event`, read by run-skill steps and webhook payloads); an instance that changed
// since it was listed does not match (`event_changed`).
import { organizationScope } from '@cophrase/db';
import type {
  AutomationMode,
  AutomationStep,
  EventInstanceRef,
  NotificationData,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { messages } from '@cophrase/mail/schema';
import { desc, eq, isNull } from 'drizzle-orm';
import {
  BODY_UNAVAILABLE,
  FilterEvaluator,
  type EvaluationContext,
  type Truth,
} from '../labeling/filters.ts';
import { loadMessageFacts, type MessageFacts } from '../labeling/facts.ts';
import { areaStepsOf, type RunRow } from '../runs/steps.ts';
import type { RunInputRef } from '../schema.ts';
import { ruleWorkspace, type RuleRow } from './repository.ts';
import { planStep } from './step-kinds.ts';

export type PlannedAction =
  /** A mail command on the thread (auto: issued; suggest: proposed). */
  | { index: number; kind: 'command'; commandType: string; payload: unknown; threadId: Id<'thr'> }
  /** A run-skill step (`draft_reply` on the thread, `brief` to Briefs). */
  | {
      index: number;
      kind: 'skill';
      skillKey: string;
      settings: Record<string, unknown>;
      delivery: 'thread' | 'notification' | 'briefs';
      threadId: Id<'thr'> | null;
    }
  /** A notification about the thread (plain text, never HTML). */
  | { index: number; kind: 'notify'; data: NotificationData }
  /** A step that cannot run for this target, or a step kind with no executor. */
  | {
      index: number;
      kind: 'skip';
      step: AutomationStep['kind'];
      reason: 'no_thread' | 'unsupported';
    }
  /**
   * A step kind's own action (a webhook delivery), run by that kind's `run`. `data` is stored in
   * the plan as JSON and read back unchanged on resume.
   */
  | {
      index: number;
      kind: 'step';
      step: AutomationStep['kind'];
      data: Record<string, unknown>;
    };

export interface AutomationPlan {
  kind: 'automation_plan';
  key: 'plan';
  matched: boolean;
  /** Why it did not match or could not run (a skipped message, conditions not met). */
  reason: string | null;
  mode: AutomationMode;
  threadId: Id<'thr'> | null;
  messageId: Id<'msg'> | null;
  target: RunInputRef | null;
  /** The rule's last succeeded run start when the plan was made ("since last run"). */
  since: string | null;
  /** The event instance of an event-relative run (absent in plans made before them). */
  event?: EventInstanceRef | null;
  /** `event_changed`: why the instance is not prepared (gone, cancelled, moved, declined). */
  change?: string | null;
  actions: PlannedAction[];
  at: string;
  [field: string]: unknown;
}

export function storedPlan(run: Pick<RunRow, 'steps'>): AutomationPlan | undefined {
  return areaStepsOf<AutomationPlan>(run, 'automation_plan')[0];
}

/** What the conditions see of a message whose content is not complete yet. */
export interface ConditionContext extends EvaluationContext {
  /**
   * An earlier automation on this message is still waiting for its body. It may yet set a label,
   * so no answer to a condition on labels can be trusted now, a "no" no more than a "yes".
   */
  afterHeld?: boolean;
}

/** Automations can change what these conditions read. */
const readsLabels = (rule: Pick<RuleRow, 'conditions'>) =>
  rule.conditions.some((c) => c.kind === 'label' || c.kind === 'providerCategory');

/** What a run acts on: the triggering message, a thread chosen for a manual run, or nothing. */
export type PlanTarget =
  | { kind: 'message'; messageId: Id<'msg'> }
  | { kind: 'thread'; threadId: Id<'thr'> }
  /** An event instance; `change` says why it is no longer prepared (null: it still is). */
  | { kind: 'event'; event: EventInstanceRef; change: string | null }
  | { kind: 'none' };

/** The newest live message of a thread in the organization (a manual run's message). */
async function latestMessage(
  db: Executor,
  organizationId: ScopeOrganizationId,
  threadId: Id<'thr'>,
): Promise<Id<'msg'> | null> {
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      organizationScope(organizationId).where(
        messages,
        eq(messages.threadId, threadId),
        eq(messages.draft, false),
        isNull(messages.deletedAt),
      ),
    )
    .orderBy(desc(messages.internalDate), desc(messages.id))
    .limit(1);
  return row?.id ?? null;
}

function refOf(facts: MessageFacts): RunInputRef {
  return {
    messageId: facts.row.id,
    threadId: facts.row.threadId!,
    mailboxId: facts.row.mailboxId,
    providerMessageId: facts.row.providerMessageId,
    providerThreadId: facts.row.providerThreadId,
  };
}

/**
 * Plans a run of `rule` on `target`: re-reads the message as it is now (a deleted message, a
 * draft or one in spam or trash does not match), evaluates the conditions in memory (ANDed; none
 * means always; only mail triggers have them, a manual run skips them) and resolves every step.
 * Conditions that cannot be decided without a body give an unmatched plan with the reason
 * `body_unavailable`, for the caller to wait on or give up: it is not a "no".
 */
export async function makePlan(
  db: Executor,
  rule: RuleRow,
  target: PlanTarget,
  options: {
    now: Date;
    zone: string;
    checkConditions: boolean;
    conditions?: ConditionContext | undefined;
  },
): Promise<AutomationPlan> {
  const base = {
    kind: 'automation_plan' as const,
    key: 'plan' as const,
    mode: rule.mode,
    since: rule.lastSucceededRunStartedAt?.toISOString() ?? null,
    event: target.kind === 'event' ? target.event : null,
    at: options.now.toISOString(),
  };
  if (target.kind === 'event' && target.change) {
    return {
      ...base,
      matched: false,
      reason: 'event_changed',
      change: target.change,
      threadId: null,
      messageId: null,
      target: null,
      actions: [],
    };
  }
  let facts: MessageFacts | null = null;
  const messageId =
    target.kind === 'message'
      ? target.messageId
      : target.kind === 'thread'
        ? await latestMessage(db, ruleWorkspace(rule), target.threadId)
        : null;
  if (target.kind === 'message' || target.kind === 'thread') {
    const loaded = messageId ? await loadMessageFacts(db, ruleWorkspace(rule), messageId) : null;
    if (!loaded?.ok || loaded.facts.ownerUserId !== rule.ownerId) {
      return {
        ...base,
        matched: false,
        reason: loaded && !loaded.ok ? loaded.reason : 'not_found',
        threadId: target.kind === 'thread' ? target.threadId : null,
        messageId,
        target: null,
        actions: [],
      };
    }
    facts = loaded.facts;
    if (options.checkConditions && rule.conditions.length > 0) {
      const holds: Truth =
        options.conditions?.afterHeld && readsLabels(rule)
          ? 'unknown'
          : await new FilterEvaluator(db, facts, options.conditions).matchesAll(rule.conditions);
      if (holds !== true) {
        return {
          ...base,
          matched: false,
          reason: holds === 'unknown' ? BODY_UNAVAILABLE : 'conditions',
          threadId: facts.row.threadId,
          messageId,
          target: refOf(facts),
          actions: [],
        };
      }
    }
  }
  const thread = facts?.row.threadId ?? null;
  // One step at a time: a kind's plan may read the database.
  const actions: PlannedAction[] = [];
  for (const [index, step] of rule.steps.entries()) {
    actions.push(
      await planStep(step, {
        db,
        ruleId: rule.id,
        ownerId: rule.ownerId as Id<'usr'>,
        organizationId: ruleWorkspace(rule),
        index,
        mode: rule.mode,
        thread,
        facts,
        now: options.now,
        zone: options.zone,
      }),
    );
  }
  return {
    ...base,
    matched: true,
    reason: null,
    threadId: thread,
    messageId: facts?.row.id ?? null,
    target: facts ? refOf(facts) : null,
    actions,
  };
}
