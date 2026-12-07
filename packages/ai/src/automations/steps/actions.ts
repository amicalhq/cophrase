// SPDX-License-Identifier: AGPL-3.0-only

// `actions` output: what an `actions` skill's model-chosen actions become. The answer
// (`SkillActions`, at most `AI_LIMITS.actionsPerSkillRun`) is committed to the skill's run before
// this runs; a resumed run applies it again and every effect replays (command ids, proposal ids and
// notification ids derive from the run and the action's index).
//
// Each action acts on the invoked thread only (the vocabulary has no thread field) and only when
// that thread's newest message is in a mailbox the user owns. A `label` must name one of the
// user's own app labels. Each action is planned with its automation step kind (`STEP_KINDS`, rule
// null outside automations), then decided by the approval policy as a model-chosen call
// (`evaluateCall`, with a synthetic tool: `label`, `archive`, `snooze`, `markRead` are `write`;
// `setReminder`, `notify` are `additive`), with the run's trust and the skill's trust, so the
// untrusted floors and the custom-skill rule apply. No per-tool "always allow" applies to actions.
//
// - `run`: the command is issued through the run (origin `run:<id>`, actor `system:<id>`; in an
//   automation's skill run `automation:<id>`); `notify` writes one `ai_notify` notification.
// - `ask`: the command becomes a pending proposal on the skill's run (`rule_id` the automation's,
//   or null); an asked `notify` is dropped (there is nothing to accept).
// - In an automation in `suggest` mode every command is a proposal.
import { organizationScope, type ScopeOrganizationId } from '@cophrase/db';
import { z } from 'zod';
import {
  AI_LIMITS,
  MAIL_COMMANDS,
  type ApprovalReason,
  type AutomationMode,
  type AutomationStep,
  type SkillAction,
  type ToolEffect,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { labels, messages } from '@cophrase/mail/schema';
import { createNotificationIn, type RequestContext } from '@cophrase/server';
import { desc, eq, isNull } from 'drizzle-orm';
import type { AiDeps } from '../../contribution.ts';
import { loadMessageFacts, type MessageFacts } from '../../labeling/facts.ts';
import { evaluateCall } from '../../policy/policy.ts';
import { insertProposals, proposalId, type NewProposal } from '../../proposals/repository.ts';
import { loadAiSettings } from '../../runtime/settings.ts';
import { issueRunCommand, lockActiveRun, recordRunThreads, type RunRow } from '../../runs/index.ts';
import type { RunInputRef } from '../../schema.ts';
import { stableId } from '../../skills/output.ts';
import { skillServices } from '../../skills/services.ts';
import { planStep } from '../step-kinds.ts';

/**
 * The shape asked of the model (plain JSON Schema: the contract's ids and refinements have no JSON
 * Schema form); the answer is then parsed with the contract's `SkillActions`, and an answer that
 * does not parse fails the run.
 */
export const SkillActionsRequest = z.object({
  actions: z
    .array(
      z.object({
        kind: z.enum(['label', 'archive', 'snooze', 'markRead', 'setReminder', 'notify']),
        reason: z.string().describe('Why, in one short sentence'),
        labelId: z.string().optional().describe('label: one of the listed label ids'),
        forMinutes: z.number().int().optional().describe('snooze: minutes'),
        untilTime: z.string().optional().describe('snooze: local time HH:MM'),
        afterDays: z.number().int().optional().describe('setReminder: days'),
        ifNoReply: z.boolean().optional().describe('setReminder: only if nobody replied'),
        text: z.string().optional().describe('notify: the note'),
      }),
    )
    .max(AI_LIMITS.actionsPerSkillRun),
});

/** The effect each action is decided with. */
export const ACTION_EFFECTS: Record<SkillAction['kind'], ToolEffect> = {
  label: 'write',
  archive: 'write',
  snooze: 'write',
  markRead: 'write',
  setReminder: 'additive',
  notify: 'additive',
};

export interface SkillActionResult {
  index: number;
  kind: SkillAction['kind'];
  /** `ran`: issued or notified; `proposed`: waiting for the user; `refused` and `failed`: neither. */
  outcome: 'ran' | 'proposed' | 'refused' | 'failed';
  /** Why it was proposed or refused (an approval reason, or a refusal code). */
  reason: ApprovalReason | 'label_not_allowed' | 'no_message' | 'not_own_thread' | null;
  /** The model's stated reason (plain text, shown with the proposal). */
  why: string;
  commandId?: Id<'cmd'>;
  proposalId?: Id<'prp'>;
  errorCode?: string;
}

export interface ApplyActionsInput {
  deps: AiDeps;
  ctx: RequestContext;
  run: Pick<RunRow, 'id' | 'organizationId' | 'userId' | 'ruleId'>;
  threadId: Id<'thr'>;
  actions: readonly SkillAction[];
  /** The run read untrusted content (mail, an imported prompt, earlier model turns). */
  readUntrusted: boolean;
  skillTrust: 'builtin' | 'custom';
  /** The automation's mode; null outside automations. */
  mode: AutomationMode | null;
  notifyChanges?: (organizationId: Id<'org'>, seq: string) => void;
}

/**
 * The thread's newest live message, as the automation plan reads it: `no_message` when there is
 * none (or it is in spam or trash), `not_own_thread` when its mailbox is not the user's.
 */
async function threadFacts(
  input: ApplyActionsInput,
): Promise<MessageFacts | 'no_message' | 'not_own_thread'> {
  const db = input.deps.database();
  const [row] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      organizationScope(input.ctx.organizationId).where(
        messages,
        eq(messages.threadId, input.threadId),
        eq(messages.draft, false),
        isNull(messages.deletedAt),
      ),
    )
    .orderBy(desc(messages.internalDate), desc(messages.id))
    .limit(1);
  if (!row) return 'no_message';
  const loaded = await loadMessageFacts(db, input.ctx.organizationId, row.id);
  if (!loaded.ok) return 'no_message';
  if (loaded.facts.ownerUserId !== input.ctx.userId) return 'not_own_thread';
  return loaded.facts;
}

/** The user's own app labels (the only labels an action may add). */
export async function ownAppLabels(
  deps: AiDeps,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<{ id: Id<'lbl'>; name: string }[]> {
  return deps
    .database()
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .where(
      organizationScope(ctx.organizationId).where(
        labels,
        eq(labels.source, 'app'),
        eq(labels.ownerType, 'user'),
        eq(labels.ownerId, ctx.userId),
      ),
    )
    .orderBy(labels.name)
    .limit(200);
}

function stepOf(action: SkillAction): AutomationStep {
  const { reason: _reason, ...step } = action;
  return step;
}

/** Applies a committed `actions` answer (see the header). Call outside any open transaction. */
export async function applySkillActions(input: ApplyActionsInput): Promise<SkillActionResult[]> {
  const { deps, ctx, run, threadId } = input;
  const db = deps.database();
  const now = () => new Date(deps.now());
  const settings = await loadAiSettings(db, ctx);
  const found = await threadFacts(input);
  const facts = typeof found === 'string' ? null : found;
  const allowedLabels = new Set((await ownAppLabels(deps, ctx)).map((l) => l.id));
  const target: RunInputRef | null = facts
    ? {
        messageId: facts.row.id,
        threadId,
        mailboxId: facts.row.mailboxId,
        providerMessageId: facts.row.providerMessageId,
        providerThreadId: facts.row.providerThreadId,
      }
    : null;
  const results: SkillActionResult[] = [];
  const proposals: NewProposal[] = [];
  for (const [index, action] of input.actions.entries()) {
    const base = { index, kind: action.kind, why: action.reason };
    const step = `action:${index}`;
    if (!facts) {
      results.push({
        ...base,
        outcome: 'refused',
        reason: found as 'no_message' | 'not_own_thread',
      });
      continue;
    }
    if (action.kind === 'label' && !allowedLabels.has(action.labelId)) {
      results.push({ ...base, outcome: 'refused', reason: 'label_not_allowed' });
      continue;
    }
    const planned = await planStep(stepOf(action), {
      db,
      ruleId: run.ruleId,
      ownerId: ctx.userId,
      organizationId: ctx.organizationId,
      index,
      mode: input.mode ?? 'auto',
      thread: threadId,
      facts,
      now: now(),
      zone: settings.timeZone,
    });
    const effect = ACTION_EFFECTS[action.kind];
    const verdict =
      input.mode === 'suggest'
        ? { action: 'ask' as const, reason: 'suggest_mode' as const }
        : evaluateCall(
            { key: `action.${action.kind}`, effect, threadOf: () => threadId },
            {},
            { readUntrusted: input.readUntrusted },
            {
              policy: settings.ai.approvalPolicy,
              toolApprovals: {},
              invokedThreadId: threadId,
              skillTrust: input.skillTrust,
            },
          );
    if (planned.kind === 'command' && planned.threadId === threadId) {
      if (verdict.action === 'ask') {
        proposals.push({
          step,
          action: { kind: 'command', commandType: planned.commandType, payload: planned.payload },
          targetThreadId: threadId,
          targetRef: target,
        });
        results.push({
          ...base,
          outcome: 'proposed',
          reason: verdict.reason,
          proposalId: proposalId(run.id, step),
        });
        continue;
      }
      const { response } = await issueRunCommand(
        skillServices(deps),
        db,
        run,
        {
          step,
          type: planned.commandType,
          payload: planned.payload,
          threadIds: [threadId],
          mode: 'run',
          deployment: ctx.deployment,
        },
        now,
      );
      results.push(
        response.status === 'applied'
          ? { ...base, outcome: 'ran', reason: null, commandId: response.id }
          : {
              ...base,
              outcome: 'failed',
              reason: null,
              commandId: response.id,
              errorCode: response.error.code,
            },
      );
      continue;
    }
    const notifyData = planned.kind === 'notify' ? planned.data : null;
    if (notifyData?.kind === 'ai_notify') {
      if (verdict.action === 'ask') {
        results.push({ ...base, outcome: 'refused', reason: verdict.reason });
        continue;
      }
      const notice = await db.transaction(async (tx) => {
        await lockActiveRun(tx, ctx, run.id);
        return createNotificationIn(tx, {
          id: stableId('ntf', `${run.id}:${step}`),
          organizationId: ctx.organizationId,
          userId: ctx.userId,
          data: { ...notifyData, ruleId: run.ruleId },
        });
      });
      if (notice.seq) input.notifyChanges?.(ctx.organizationId, notice.seq);
      results.push({ ...base, outcome: 'ran', reason: null });
      continue;
    }
    // A plan that is neither a command on this thread nor a notification (never for this
    // vocabulary): refused.
    results.push({ ...base, outcome: 'refused', reason: 'not_own_thread' });
  }
  if (proposals.length > 0) {
    const inserted = await db.transaction(async (tx) => {
      await lockActiveRun(tx, ctx, run.id);
      return insertProposals(tx, {
        organizationId: ctx.organizationId,
        userId: ctx.userId,
        runId: run.id,
        ruleId: run.ruleId,
        proposals,
        now: now(),
        actor: run.ruleId ? `automation:${run.ruleId}` : `system:${run.id}`,
      });
    });
    await recordRunThreads(db, ctx, run.id, [threadId]);
    const last = inserted.seqs.at(-1);
    if (last) input.notifyChanges?.(ctx.organizationId, last);
  }
  return results;
}

/** Mail commands an action may become (for tests and the review: never send, star or delete). */
export const ACTION_COMMANDS: readonly string[] = [
  MAIL_COMMANDS.setLabels,
  MAIL_COMMANDS.archive,
  MAIL_COMMANDS.snooze,
  MAIL_COMMANDS.setRead,
  MAIL_COMMANDS.setReminder,
];
