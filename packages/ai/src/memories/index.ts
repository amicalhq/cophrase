// SPDX-License-Identifier: AGPL-3.0-only

// Memories and writing style: extraction tasks over the user's own words, proposals, accept and
// reject. The AI proposes, the user accepts; accepted ones reach prompts through
// `skills/layers/memories.ts` and `skills/layers/writing-style.ts`. This folder's part of the `ai`
// module (see ../contribution.ts); add commands, entities, jobs and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { memoryCommands } from './commands.ts';
import { aiMemoryEntity } from './store.ts';

export const memoriesPart: AiPart = (deps) => ({
  commands: memoryCommands(deps),
  entities: [aiMemoryEntity],
});

export {
  cleanCandidate,
  extractCandidates,
  MAX_PROPOSALS,
  type Candidate,
  type Extraction,
} from './extract.ts';
export { ownWords, ownWordsFromHtml, ownWordsFromText } from './own-words.ts';
export { memoriesText, noteLine, styleTokens, writingStyleText } from './prompt.ts';
export {
  chatTurnWords,
  sentMailWords,
  STYLE_MESSAGES,
  STYLE_TOKENS,
  type OwnWords,
} from './sources.ts';
export {
  acceptedMemories,
  acceptedStyle,
  aiMemoryEntity,
  MAX_PROPOSED,
  toAiMemory,
  type MemoryRow,
} from './store.ts';
