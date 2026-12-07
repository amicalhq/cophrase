// SPDX-License-Identifier: AGPL-3.0-only

// Suggest-mode proposals: creation, accept and reject, and expiry.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { proposalCommands } from './commands.ts';
import { PROPOSALS_EXPIRE_JOB, proposalsExpireJob } from './expire.ts';
import { proposalEntity } from './repository.ts';

export const proposalsPart: AiPart = (deps) => ({
  commands: proposalCommands(deps),
  entities: [proposalEntity],
  jobs: { [PROPOSALS_EXPIRE_JOB]: proposalsExpireJob(deps) },
});

export { expireProposals, PROPOSALS_EXPIRE_EVERY_MS, PROPOSALS_EXPIRE_JOB } from './expire.ts';
export {
  actionHash,
  claimProposal,
  insertProposals,
  ownProposal,
  proposalEntity,
  proposalId,
  toAiProposal,
  type NewProposal,
  type ProposalRow,
} from './repository.ts';
