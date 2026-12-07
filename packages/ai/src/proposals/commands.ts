// SPDX-License-Identifier: AGPL-3.0-only

// `ai.proposal.accept` and `ai.proposal.reject`. Accepting runs the proposed action as the user
// with the run's origin (`automation:<ruleId>` for an automation's proposal, `run:<runId>` for one
// from a skill run outside automations, whose `rule_id` is null; change actor: the user), so its
// undo toast works like any command's. The inner command is issued from `prepare` (no nested commands: `handle` runs in
// the outer transaction) through the proposal's run, with an id derived from the run and the
// proposal (`proposal:<id>`), so a retry of an uncommitted outer command replays it; `handle`
// only records the decision. Before issuing, `prepare` claims the pending proposal
// (`decided_command_id` = that derived id), and reject and the expiry sweep leave a claimed
// proposal alone, so an applied action never sits on a rejected or expired proposal. A draft proposal creates the reply draft then (marked as written by
// AI), never before. A webhook proposal builds its payload then and queues one delivery
// (`webhooks/queue.ts`); no inner command runs and there is no undo.
import { organizationScope } from '@cophrase/db';
import {
  AcceptProposalPayload,
  AI_COMMANDS,
  RejectProposalPayload,
  type ProposalState,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  defineCommand,
  ServerError,
  type CommandIdPurpose,
  type PrepareContext,
} from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { issueRunCommand, loadRun, runCommandId } from '../runs/index.ts';
import { aiProposals } from '../schema.ts';
import { createAiDraft } from '../skills/output.ts';
import { queueRunDelivery } from '../webhooks/queue.ts';
import { claimProposal, ownProposal, proposalDelete, type ProposalRow } from './repository.ts';

interface Accepted {
  commandId: Id<'cmd'>;
  state: ProposalState;
}

function expired(row: ProposalRow, now: number): boolean {
  return row.state === 'expired' || (row.state === 'pending' && row.expiresAt.getTime() <= now);
}

function hostOf(ctx: PrepareContext) {
  return {
    runCommand: ctx.runCommand,
    deriveCommandId: (
      _organizationId: Id<'org'>,
      purpose: CommandIdPurpose,
      ...parts: [string, ...string[]]
    ) => ctx.deriveCommandId(purpose, ...parts),
  };
}

export function proposalCommands(deps: AiDeps) {
  const accept = defineCommand({
    type: AI_COMMANDS.acceptProposal,
    apiScope: 'person',
    payload: AcceptProposalPayload,
    async prepare(ctx, payload): Promise<Accepted> {
      const db = deps.database();
      const proposal = await ownProposal(db, ctx, payload.id);
      if (!proposal) throw new ServerError('not_found', 'No such proposal');
      // Already decided by an earlier accept: the same answer.
      if (
        (proposal.state === 'accepted' || proposal.state === 'failed') &&
        proposal.decidedCommandId
      ) {
        return { commandId: proposal.decidedCommandId, state: proposal.state };
      }
      const run = await loadRun(db, ctx, proposal.runId);
      if (!run) throw new ServerError('not_found', 'No such proposal');
      const now = () => new Date(deps.now());
      const action = proposal.action;
      // Claim the proposal before anything runs, so a reject or the expiry sweep committing
      // meanwhile cannot leave an applied action on a proposal that is not accepted. The claim
      // is the inner command's derived id: a retried accept (any outer id) takes it again.
      const claimId = await runCommandId(
        hostOf(ctx),
        run,
        action.kind === 'command'
          ? `proposal:${proposal.id}`
          : action.kind === 'webhook'
            ? `proposal:${proposal.id}:webhook`
            : `proposal:${proposal.id}:draft:create`,
      );
      const claimed = await claimProposal(db, ctx, proposal.id, claimId, now());
      if (!claimed) {
        const current = await ownProposal(db, ctx, payload.id);
        if (!current) throw new ServerError('not_found', 'No such proposal');
        if (
          (current.state === 'accepted' || current.state === 'failed') &&
          current.decidedCommandId === claimId
        ) {
          return { commandId: claimId, state: current.state };
        }
        if (expired(current, deps.now())) {
          throw new ServerError('conflict', 'This proposal expired', { code: 'expired' });
        }
        throw new ServerError('conflict', 'This proposal was dismissed', {
          code: current.state === 'pending' ? 'being_accepted' : current.state,
        });
      }
      if (action.kind === 'command') {
        const { response } = await issueRunCommand(
          hostOf(ctx),
          db,
          run,
          {
            step: `proposal:${proposal.id}`,
            type: action.commandType,
            payload: action.payload,
            threadIds: proposal.targetThreadId ? [proposal.targetThreadId] : [],
            mode: 'user',
            afterFinish: true,
            ctx,
          },
          now,
        );
        return {
          commandId: response.id,
          state: response.status === 'applied' ? 'accepted' : 'failed',
        };
      }
      if (action.kind === 'webhook') {
        // An automation's webhook step: the payload is built now (content read at accept time,
        // with the `includeContent` the proposal showed) and one delivery is queued under the
        // proposal (its id derives from the run and step), so a retried accept queues nothing
        // more. No inner command runs: the claim id stands for the decision (nothing to undo).
        if (!proposal.ruleId) return { commandId: claimId, state: 'failed' };
        const queued = await queueRunDelivery(deps, {
          run,
          automationId: proposal.ruleId,
          step: `proposal:${proposal.id}`,
          endpointId: action.endpointId,
          includeContent: action.includeContent,
          messageId: (proposal.targetRef?.messageId as Id<'msg'> | undefined) ?? null,
          requireRunning: false,
        });
        return { commandId: claimId, state: queued.ok ? 'accepted' : 'failed' };
      }
      const parentMessageId = proposal.targetRef?.messageId as Id<'msg'> | undefined;
      if (!parentMessageId) throw new ServerError('not_found', 'The message is gone');
      // A rejected create or save throws: the outer command is rejected, the proposal stays
      // pending and claimed, and a retried accept replays what applied.
      const draft = await createAiDraft(
        hostOf(ctx),
        db,
        ctx,
        {
          runId: run.id,
          ruleId: proposal.ruleId,
          parentMessageId,
          threadId: action.threadId,
          text: action.text,
          step: `proposal:${proposal.id}:draft`,
          acceptedByUser: true,
        },
        now,
      );
      return { commandId: draft.commandIds[0]!, state: 'accepted' };
    },
    async handle(ctx, payload, tx, prepared): Promise<Accepted> {
      const proposal = await ownProposal(tx, ctx, payload.id, true);
      if (!proposal) throw new ServerError('not_found', 'No such proposal');
      if (proposal.state === 'pending') {
        // Claimed by this accept in `prepare` (nothing else clears or changes the claim).
        if (proposal.decidedCommandId !== prepared.commandId) {
          throw new ServerError('conflict', 'This proposal was dismissed', {
            code: 'being_accepted',
          });
        }
        const [row] = await tx
          .update(aiProposals)
          .set({
            state: prepared.state,
            decidedCommandId: prepared.commandId,
            revision: sql`${aiProposals.revision} + 1`,
            updatedAt: new Date(deps.now()),
          })
          .where(
            organizationScope(ctx.organizationId).where(
              aiProposals,
              eq(aiProposals.id, proposal.id),
            ),
          )
          .returning();
        ctx.recordChange(proposalDelete(row!));
      }
      return prepared;
    },
  });

  const reject = defineCommand({
    type: AI_COMMANDS.rejectProposal,
    apiScope: 'triage',
    payload: RejectProposalPayload,
    async handle(ctx, payload, tx): Promise<{ id: Id<'prp'>; state: ProposalState }> {
      const proposal = await ownProposal(tx, ctx, payload.id, true);
      if (!proposal) throw new ServerError('not_found', 'No such proposal');
      if (proposal.state !== 'pending') return { id: proposal.id, state: proposal.state };
      // An accept claimed it and may have applied its action already: it finishes the accept.
      if (proposal.decidedCommandId !== null) {
        throw new ServerError('conflict', 'This proposal is being accepted', {
          code: 'being_accepted',
        });
      }
      const [row] = await tx
        .update(aiProposals)
        .set({
          state: 'rejected',
          revision: sql`${aiProposals.revision} + 1`,
          updatedAt: new Date(deps.now()),
        })
        .where(
          organizationScope(ctx.organizationId).where(aiProposals, eq(aiProposals.id, proposal.id)),
        )
        .returning();
      ctx.recordChange(proposalDelete(row!));
      return { id: row!.id, state: row!.state };
    },
  });

  return [accept, reject];
}
