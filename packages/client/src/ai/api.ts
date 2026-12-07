// SPDX-License-Identifier: AGPL-3.0-only

// AI reads and commands the dock and thread surfaces use: approvals (list, decide), proposals
// (accept, reject), Teach, and the synced proposal and AI-state collections.
import {
  AI_COMMANDS,
  AiProposal,
  ApprovalList,
  MAIL_COMMANDS,
  type ApiError,
  type ApprovalRequest,
  type CommandResponse,
  type LabelVerdict,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { userScopes } from '../mail/collections.ts';
import { createSyncedCollection, type SyncedCollection } from '../sync/synced-collection.ts';

/** A command outcome as the UI reads it. */
export type AiCommandOutcome<T = unknown> =
  { ok: true; result: T } | { ok: false; error: Pick<ApiError, 'code' | 'message' | 'details'> };

function outcome<T>(response: CommandResponse): AiCommandOutcome<T> {
  return response.status === 'applied'
    ? { ok: true, result: response.result as T }
    : { ok: false, error: response.error };
}

/** `GET /v1/ai/approvals`: the caller's calls waiting for a decision. */
export async function listApprovals(api: ApiClient): Promise<ApprovalRequest[]> {
  return (await api.request(ApprovalList, 'GET', '/v1/ai/approvals')).approvals;
}

export interface DecideResult {
  runId: string;
  callId: string;
  approved: boolean;
  alwaysInSkill: boolean;
  /** No call is left open: the run continues in the background. */
  resumed: boolean;
}

/** `ai.run.decide`. `alwaysInSkill` is refused by the server for `send` tools. */
export async function decideApproval(
  api: ApiClient,
  decision: { runId: Id<'run'>; callId: string; approve: boolean; alwaysInSkill?: boolean },
): Promise<AiCommandOutcome<DecideResult>> {
  return outcome(await api.commands.send({ type: AI_COMMANDS.decideRun, payload: decision }));
}

export interface AcceptProposalOutcome {
  /** The inner command, for its undo toast. */
  commandId: Id<'cmd'>;
  state: string;
}

export async function acceptProposal(
  api: ApiClient,
  id: Id<'prp'>,
): Promise<AiCommandOutcome<AcceptProposalOutcome>> {
  const result = outcome<AcceptProposalOutcome>(
    await api.commands.send({ type: AI_COMMANDS.acceptProposal, payload: { id } }),
  );
  // The command applies even when the proposal's own command failed (`state: 'failed'`): that
  // is not a success, and there is nothing to undo.
  if (result.ok && result.result.state !== 'accepted') {
    return {
      ok: false,
      error: {
        code: 'conflict',
        message: 'The suggestion could not be applied',
        details: { code: 'proposal_failed', state: result.result.state },
      },
    };
  }
  return result;
}

/** Rejects a proposal; `conflict` with `details.code === 'being_accepted'` while it is accepted. */
export async function rejectProposal(api: ApiClient, id: Id<'prp'>): Promise<AiCommandOutcome> {
  return outcome(await api.commands.send({ type: AI_COMMANDS.rejectProposal, payload: { id } }));
}

/** Undoes an accepted proposal's mail command (`mail.command.undo`). */
export async function undoMailCommand(
  api: ApiClient,
  commandId: Id<'cmd'>,
): Promise<AiCommandOutcome> {
  return outcome(
    await api.commands.send({ type: MAIL_COMMANDS.undo, payload: { commandIds: [commandId] } }),
  );
}

/**
 * `ai.label.teach`: "wrong label" (`no`) or "missed label" (`yes`); with `apply` the label is also
 * removed or applied on the message. Organization labels are refused (`forbidden`,
 * `details.code === 'organization_label'`).
 */
export async function teachLabel(
  api: ApiClient,
  input: { labelId: Id<'lbl'>; messageId: Id<'msg'>; verdict: LabelVerdict; apply: boolean },
): Promise<AiCommandOutcome> {
  return outcome(await api.commands.send({ type: AI_COMMANDS.teachLabel, payload: input }));
}

/** The error's `details.code`, when the server gave one. */
export function detailCode(error: {
  details?: Record<string, unknown> | undefined;
}): string | null {
  const code = error.details?.code;
  return typeof code === 'string' ? code : null;
}

/**
 * The caller's pending proposals (entity `ai_proposal`, user scope; decided ones leave the feed).
 * AI state, providers, automations, briefs and app labels are synced by the AI settings screens.
 */
export function createAiProposalCollection(
  api: ApiClient,
  id = 'ai-proposal',
): SyncedCollection<AiProposal, Id<'prp'>> {
  return createSyncedCollection<AiProposal, Id<'prp'>>({
    id,
    api,
    entity: 'ai_proposal',
    scopes: async () => userScopes(await api.session.get()),
    parse: (data) => AiProposal.parse(data),
    getKey: (row) => row.id,
  });
}
