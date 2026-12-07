// SPDX-License-Identifier: AGPL-3.0-only

// The skill registry, per-user overrides, context loaders, output handlers and built-in skills.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { customSkillCommands } from './custom.ts';
import { aiSkillEntity, setSkillOverrideCommand } from './overrides.ts';

export const skillsPart: AiPart = (deps) => ({
  commands: [setSkillOverrideCommand(deps), ...customSkillCommands(deps)],
  entities: [aiSkillEntity],
});

export { askAi, type AskInput, type AskResult } from './ask.ts';
export {
  CitationRegistry,
  citationsIn,
  loadContext,
  MESSAGE_SET_LIMIT,
  SINCE_LAST_RUN_FIRST_MS,
  SINCE_LAST_RUN_MAX_MS,
  sinceLastRunWindow,
  type LoadContextInput,
  type LoadedContext,
  type LoadedThread,
  type SkillInvocation,
} from './context.ts';
export {
  assertRunnableOutput,
  createAiDraft,
  runProvenance,
  stableId,
  textToHtml,
  type CreatedDraft,
} from './output.ts';
export { loadSkill, toAiSkill } from './overrides.ts';
export {
  allowToolInCustomSkill,
  checkConfig,
  checkSkillRoom,
  checkSlugFree,
  customRowById,
  customRowBySlug,
  loadCustomSkillById,
  needsConfirmation,
  resolveCustomRow,
  rowConfirmed,
  sameSchema,
  type SkillRow,
} from './custom.ts';
export { zodOfOutputSchema } from './json-schema.ts';
export {
  BUILT_IN_SKILL_DEFINITIONS,
  builtInSkill,
  resolveSkill,
  REWRITE_PRESETS,
  skillTrustOf,
  type BuiltInSkill,
  type ResolvedSkill,
  type RewritePreset,
  type SkillOverride,
} from './registry.ts';
export {
  ACTION_ITEMS_SCHEMA,
  dueInstant,
  parseActionItems,
  remindMeCommand,
  REMINDER_HOUR,
  type RemindMe,
} from './builtins/extract-actions.ts';
export {
  actionsInstruction,
  assertRunnable,
  runnableSkill,
  runSkill,
  trustFor,
  type RunSkillInput,
  type SkillResult,
  type SkillSettings,
} from './run.ts';
export {
  reusableOutput,
  skillStepsOf,
  startSkillRun,
  updateSkillRun,
  type SkillRunStep,
  type StartSkillRunInput,
} from './steps.ts';
export {
  configureSkills,
  skillServices,
  type SkillCalendar,
  type SkillCommandIdDeriver,
  type SkillCommandRunner,
  type SkillProvenance,
  type SkillServices,
} from './services.ts';
