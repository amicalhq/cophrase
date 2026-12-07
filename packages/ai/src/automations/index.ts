// SPDX-License-Identifier: AGPL-3.0-only

// Automation commands, conditions, steps, modes, the hourly cap and presets.
// This folder's part of the `ai` module (see ../contribution.ts); add commands, entities, jobs
// and routes here, not in module.ts.
import type { AiPart } from '../contribution.ts';
import { automationCommands } from './commands.ts';
import { presetListing } from './presets.ts';
import { automationEntity } from './repository.ts';

export const automationsPart: AiPart = (deps) => ({
  commands: automationCommands(deps),
  entities: [automationEntity],
  routes: (api) => {
    api.fastify.get(
      '/v1/ai/automations/presets',
      { config: { apiScope: 'read', summary: 'Automation presets' } },
      () => presetListing(),
    );
  },
});

export { reserveActions, storedCap, type CapStep } from './cap.ts';
export { checkDefinition } from './commands.ts';
export { deferrable, failureCode, foreignKeyViolation, type ActionOutcome } from './outcome.ts';
export {
  planStep,
  runnerOf,
  stepKindOf,
  STEP_KINDS,
  type StepKind,
  type StepKindName,
  type StepKindRegistry,
  type StepOf,
  type StepPlanning,
  type StepRunning,
  type StepValidation,
  type StepValidationMemo,
  validationMemo,
} from './step-kinds.ts';
export {
  automationRunKey,
  executeAutomation,
  openAutomationRun,
  type AutomationOutcome,
  type AutomationTarget,
} from './execute.ts';
export { makePlan, storedPlan, type AutomationPlan, type PlannedAction } from './plan.ts';
export {
  AUTOMATION_PRESET_DEFINITIONS,
  automationPreset,
  presetListing,
  meetingPrepTemplate,
  presetPayload,
  type AutomationPresetDefinition,
} from './presets.ts';
export { automationEntity, mailRules, ownRule, toAutomation, type RuleRow } from './repository.ts';
