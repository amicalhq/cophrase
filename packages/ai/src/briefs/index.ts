// SPDX-License-Identifier: AGPL-3.0-only

// Daily briefs and meeting prep notes: storage, the briefs entity and the sanitized rendering contract.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { aiBriefEntity, markBriefsReadCommand } from './store.ts';

export const briefsPart: AiPart = (deps) => ({
  commands: [markBriefsReadCommand(deps)],
  entities: [aiBriefEntity],
});

export {
  deliverSkillBrief,
  runBrief,
  type BriefResult,
  type DeliverBriefInput,
  type RunBriefInput,
} from './brief.ts';
export { runMeetingPrep, type RunMeetingPrepInput } from './meeting-prep.ts';
export {
  footnoteCitations,
  MAX_BRIEF_CHARS,
  MAX_NOTIFY_CHARS,
  sanitizeBriefMarkdown,
  sanitizeNotifyText,
} from './sanitize.ts';
export { briefIdFor, readBrief, storeBrief, toAiBrief, type NewBrief } from './store.ts';
