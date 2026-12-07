// SPDX-License-Identifier: AGPL-3.0-only

// The built-in skills, one file each; this list fixes their order (settings and the palette list
// them in it).
import type { BuiltInSkill } from '../registry.ts';
import { ask } from './ask.ts';
import { brief } from './brief.ts';
import { draftReply } from './draft-reply.ts';
import { extractActions } from './extract-actions.ts';
import { meetingPrep } from './meeting-prep.ts';
import { rewrite } from './rewrite.ts';
import { summarize } from './summarize.ts';

export const BUILT_IN_SKILL_DEFINITIONS: readonly BuiltInSkill[] = [
  summarize,
  draftReply,
  rewrite,
  ask,
  brief,
  extractActions,
  meetingPrep,
];
