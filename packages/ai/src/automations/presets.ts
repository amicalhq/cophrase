// SPDX-License-Identifier: AGPL-3.0-only

// Automation presets: the four automations the preset screens create with `ai.automation.create`
// (`presetKey` set). Each is an ordinary automation; the preset only fills the fields. Labels come
// from label presets (`Expects reply`, `Needs reply`) or the user's choice (auto-archive).
//
// - auto-archive: new mail with label X → archive (suggest by default).
// - follow-up nudge: sent mail labelled Expects reply → a reminder in 3 days if nobody replies.
// - auto-drafts: new mail labelled Needs reply → draft a reply, suggest mode, off by default
//   (the draft is created only when the user accepts the proposal).
// - daily brief: every day at 08:00 in the user's zone → the brief skill into Briefs with a
//   notification; a missed morning runs once when the app opens.
// - meeting prep: 15 minutes before each timed event with 2 or more other attendees → the
//   meeting-prep skill into Briefs with a notification; missed events are skipped (needs the
//   calendar module; its payload is `meetingPrepTemplate()`).
//
// `GET /v1/ai/automations/presets` lists them with their defaults (no label filled in).
import type {
  AutomationMode,
  AutomationPreset,
  AutomationPresetInfo,
  AutomationPresetList,
  AutomationStep,
  AutomationTrigger,
  MessageCondition,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';

export interface AutomationPresetDefinition {
  key: AutomationPreset;
  name: string;
  description: string;
  /** Whether a new automation from this preset starts enabled. */
  enabled: boolean;
  mode: AutomationMode;
  /** The label preset the preset needs, when it needs one the user does not pick. */
  labelPreset: AutomationPresetInfo['labelPreset'];
  /** Whether the user picks the label (auto-archive). */
  picksLabel: boolean;
  trigger: AutomationTrigger;
  /** The automation's conditions and steps for a label (null for the brief). */
  build: (labelId: Id<'lbl'> | null) => { conditions: MessageCondition[]; steps: AutomationStep[] };
}

const labelCondition = (labelId: Id<'lbl'> | null): MessageCondition[] =>
  labelId ? [{ kind: 'label', labelId, negated: false }] : [];

export const AUTOMATION_PRESET_DEFINITIONS: readonly AutomationPresetDefinition[] = [
  {
    key: 'auto_archive',
    name: 'Auto-archive',
    description: 'Archive new mail with a label.',
    enabled: true,
    mode: 'suggest',
    labelPreset: null,
    picksLabel: true,
    trigger: { kind: 'mail.received' },
    build: (labelId) => ({ conditions: labelCondition(labelId), steps: [{ kind: 'archive' }] }),
  },
  {
    key: 'follow_up',
    name: 'Follow-up nudge',
    description: 'Remind me when mail I sent that expects a reply gets none in 3 days.',
    enabled: true,
    mode: 'auto',
    labelPreset: 'expects_reply',
    picksLabel: false,
    trigger: { kind: 'mail.sent' },
    build: (labelId) => ({
      conditions: labelCondition(labelId),
      steps: [{ kind: 'setReminder', afterDays: 3, ifNoReply: true }],
    }),
  },
  {
    key: 'auto_drafts',
    name: 'Auto-drafts',
    description: 'Draft a reply to mail that needs one, for me to review.',
    enabled: false,
    mode: 'suggest',
    labelPreset: 'needs_reply',
    picksLabel: false,
    trigger: { kind: 'mail.received' },
    build: (labelId) => ({
      conditions: labelCondition(labelId),
      steps: [{ kind: 'runSkill', skillKey: 'draft_reply', settings: {}, delivery: 'thread' }],
    }),
  },
  {
    key: 'daily_brief',
    name: 'Daily brief',
    description: 'A brief of new mail and today’s calendar every morning.',
    enabled: true,
    mode: 'auto',
    labelPreset: null,
    picksLabel: false,
    trigger: {
      kind: 'schedule',
      schedule: {
        pattern: {
          kind: 'daily',
          at: '08:00',
          days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
        },
        timeZone: 'system',
        missedRun: 'run_once',
      },
    },
    build: () => ({
      conditions: [],
      steps: [{ kind: 'runSkill', skillKey: 'brief', settings: {}, delivery: 'briefs' }],
    }),
  },
  {
    key: 'meeting_prep',
    name: 'Meeting prep',
    description:
      'A prep note in Briefs 15 minutes before each meeting with 2 or more other people, from recent mail with them.',
    enabled: true,
    mode: 'auto',
    labelPreset: null,
    picksLabel: false,
    trigger: meetingPrepTemplate().trigger,
    build: () => {
      const { conditions, steps } = meetingPrepTemplate();
      return { conditions, steps };
    },
  },
];

export function automationPreset(key: AutomationPreset): AutomationPresetDefinition {
  return AUTOMATION_PRESET_DEFINITIONS.find((preset) => preset.key === key)!;
}

/** The `ai.automation.create` payload (without `id`) for a preset. */
export function presetPayload(key: AutomationPreset, labelId: Id<'lbl'> | null = null) {
  const preset = automationPreset(key);
  return {
    name: preset.name,
    enabled: preset.enabled,
    trigger: preset.trigger,
    mode: preset.mode,
    presetKey: preset.key,
    ...preset.build(labelId),
  };
}

/** The route's listing (`GET /v1/ai/automations/presets`, `AutomationPresetList`). */
export function presetListing(): AutomationPresetList {
  return {
    presets: AUTOMATION_PRESET_DEFINITIONS.map(({ build, ...preset }) => ({
      ...preset,
      ...build(null),
    })),
  };
}

/** The meeting-prep preset's `ai.automation.create` payload (without `id`). */
export function meetingPrepTemplate() {
  return {
    name: 'Meeting prep',
    presetKey: 'meeting_prep' as const,
    enabled: true,
    mode: 'auto' as const,
    trigger: {
      kind: 'schedule' as const,
      schedule: {
        pattern: {
          kind: 'beforeEvent' as const,
          minutesBefore: 15,
          filter: { minAttendees: 2, includeDeclined: false, includeAllDay: false },
        },
        timeZone: 'system' as const,
        missedRun: 'skip' as const,
      },
    },
    conditions: [],
    steps: [
      {
        kind: 'runSkill' as const,
        skillKey: 'meeting_prep',
        settings: {},
        delivery: 'briefs' as const,
      },
    ] satisfies AutomationStep[],
  };
}
