// SPDX-License-Identifier: AGPL-3.0-only

// Automations on the client: natural-language rules (compile a sentence into a draft the user
// reviews, then save it with the ordinary commands), the editor's change set (a save writes only
// what changed, so opening and saving a preset or Daily brief automation writes nothing), and
// meeting prep (the preset's settings and the copy the editor must show).
import {
  AI_COMMANDS,
  CompileAutomationResult,
  CreateAutomationPayload,
  MAIL_COMMANDS,
  UpdateAutomationPayload,
  type Automation,
  type AutomationPresetInfo,
  type CompiledAutomation,
  type COMPILE_REFUSALS,
  type SchedulePattern,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';

/** `POST /v1/ai/automations/compile`: a draft (always `suggest`) or a refusal; saves nothing. */
export function compileAutomation(api: ApiClient, text: string): Promise<CompileAutomationResult> {
  return api.request(CompileAutomationResult, 'POST', '/v1/ai/automations/compile', {
    text: text.trim(),
  });
}

export function isCompiled(result: CompileAutomationResult): result is CompiledAutomation {
  return 'draft' in result;
}

/** Why a sentence was not turned into an automation. */
export type CompileRefusalCode = (typeof COMPILE_REFUSALS)[number];

export function compileRefusalText(refusal: CompileRefusalCode): string {
  switch (refusal) {
    case 'not_an_automation':
      return 'That doesn’t describe something to do with mail. Try “When mail from my bank arrives, label it Finance”.';
    case 'needs_ai_condition':
      return 'Judging mail needs an AI label. Create one in Labels, then name it in the rule.';
    case 'unsupported_step':
      return 'Automations can’t send, forward or delete mail.';
  }
}

export interface SaveCommand {
  type: string;
  payload: unknown;
}

/**
 * The commands that save a reviewed draft, in order: `mail.label.create` for each new label the
 * draft (as edited in review) still references, with its `tempId` as the id, then
 * `ai.automation.create`. `created` names labels an earlier, failed save already created, so a
 * retry does not create them twice.
 */
export function compiledSaveCommands(
  compiled: {
    draft: Omit<CreateAutomationPayload, 'id'>;
    newLabels: CompiledAutomation['newLabels'];
  },
  id: Id<'rul'>,
  created: ReadonlySet<string> = new Set(),
): SaveCommand[] {
  const used = new Set<string>();
  for (const c of compiled.draft.conditions ?? []) if (c.kind === 'label') used.add(c.labelId);
  for (const s of compiled.draft.steps) if (s.kind === 'label') used.add(s.labelId);
  const labels: SaveCommand[] = compiled.newLabels
    .filter((label) => used.has(label.tempId) && !created.has(label.tempId))
    .map((label) => ({
      type: MAIL_COMMANDS.createLabel,
      payload: { id: label.tempId, name: label.name, definition: label.definition },
    }));
  const automation = CreateAutomationPayload.parse({ ...compiled.draft, id });
  return [...labels, { type: AI_COMMANDS.createAutomation, payload: automation }];
}

/** The fields an automation editor shows and saves. */
export type AutomationFields = Pick<
  CreateAutomationPayload,
  'name' | 'enabled' | 'trigger' | 'conditions' | 'steps' | 'mode'
>;

export function automationFieldsOf(automation: Automation): AutomationFields {
  return {
    name: automation.name,
    enabled: automation.enabled,
    trigger: automation.trigger,
    conditions: automation.conditions,
    steps: automation.steps,
    mode: automation.mode,
  };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The update an edit stands for: only the fields that differ from `automation` (the snapshot the
 * editor opened), with its revision as `expectedRevision` so a change made elsewhere since is
 * refused (`revision_mismatch`) instead of overwritten; null when nothing changed.
 */
export function automationUpdate(
  automation: Automation,
  next: AutomationFields,
): UpdateAutomationPayload | null {
  const before = automationFieldsOf(automation);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(before) as (keyof AutomationFields)[]) {
    if (key === 'name' ? next.name.trim() !== before.name : !same(next[key], before[key]))
      patch[key] = key === 'name' ? next.name.trim() : next[key];
  }
  if (Object.keys(patch).length === 0) return null;
  return UpdateAutomationPayload.parse({
    id: automation.id,
    expectedRevision: automation.revision,
    ...patch,
  });
}

// ---- Meeting prep ------------------------------------------------------------------------------

/** What the meeting-prep editor must say about which meetings get prepared. */
export const MEETING_PREP_NOTES: readonly string[] = [
  'Meetings created or moved to start within about 10 minutes may be missed.',
  'Meetings whose time passed while the app was closed are skipped, not prepared late.',
  'Calendars hidden from Today are never prepared.',
];

export interface MeetingPrepForm {
  minutesBefore: number;
  minAttendees: number;
  enabled: boolean;
}

/** The form the meeting-prep preset starts with (15 minutes, 2 or more other attendees). */
export function meetingPrepFormOf(preset: Pick<AutomationPresetInfo, 'trigger' | 'enabled'>) {
  const pattern = preset.trigger.kind === 'schedule' ? preset.trigger.schedule.pattern : null;
  return {
    minutesBefore: pattern?.kind === 'beforeEvent' ? pattern.minutesBefore : 15,
    minAttendees: pattern?.kind === 'beforeEvent' ? pattern.filter.minAttendees : 2,
    enabled: preset.enabled,
  } satisfies MeetingPrepForm;
}

/** The `ai.automation.create` payload for a meeting-prep automation from its preset. */
export function meetingPrepPayload(
  preset: AutomationPresetInfo,
  form: MeetingPrepForm,
  id: Id<'rul'>,
): CreateAutomationPayload {
  const trigger = preset.trigger;
  const base: Extract<SchedulePattern, { kind: 'beforeEvent' }> =
    trigger.kind === 'schedule' && trigger.schedule.pattern.kind === 'beforeEvent'
      ? trigger.schedule.pattern
      : {
          kind: 'beforeEvent',
          minutesBefore: 15,
          filter: { minAttendees: 2, includeDeclined: false, includeAllDay: false },
        };
  const timeZone = trigger.kind === 'schedule' ? trigger.schedule.timeZone : 'system';
  return CreateAutomationPayload.parse({
    id,
    name: preset.name,
    enabled: form.enabled,
    trigger: {
      kind: 'schedule',
      schedule: {
        pattern: {
          ...base,
          minutesBefore: form.minutesBefore,
          filter: { ...base.filter, minAttendees: form.minAttendees },
        },
        timeZone,
        missedRun: 'skip',
      },
    },
    conditions: preset.conditions,
    steps: preset.steps,
    mode: preset.mode,
    presetKey: preset.key,
  });
}

/** An automation refusal's `details.code` (or the error code) for automation screens. */
export function automationErrorText(reason: string | undefined, code?: string): string | null {
  switch (reason) {
    case 'event_relative':
      return 'Meeting prep runs before each meeting; it can’t be run now.';
    case 'calendar_unavailable':
      return 'Meeting prep needs the calendar, which this server doesn’t offer.';
    case 'output_not_deliverable':
      return 'A skill with structured output can’t be an automation step.';
    case 'skill_not_confirmed':
      return 'Confirm the imported skill before an automation uses it.';
    case 'endpoint_missing':
      return 'That webhook no longer exists. Choose another.';
    case 'endpoint_disabled':
      return 'That webhook is turned off. Turn it on in AI settings, or choose another.';
    case 'invalid_draft':
      return null;
  }
  if (code === 'revision_mismatch')
    return 'This automation changed elsewhere. Reload it and make your change again.';
  if (code === 'capability_unavailable') return 'This needs a feature the server doesn’t offer.';
  return null;
}
