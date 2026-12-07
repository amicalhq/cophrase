// SPDX-License-Identifier: AGPL-3.0-only

// Plain-language lines for automations (list rows) and the Daily brief screen's mapping between
// its three fields (time, days, what to include) and the automation it writes.
import {
  type Automation,
  type AutomationStep,
  type AutomationTrigger,
  type CreateAutomationPayload,
  type SchedulePattern,
  type Weekday,
} from '@cophrase/contracts';

export const WEEKDAYS: readonly { key: Weekday; short: string; long: string }[] = [
  { key: 'mon', short: 'Mon', long: 'Monday' },
  { key: 'tue', short: 'Tue', long: 'Tuesday' },
  { key: 'wed', short: 'Wed', long: 'Wednesday' },
  { key: 'thu', short: 'Thu', long: 'Thursday' },
  { key: 'fri', short: 'Fri', long: 'Friday' },
  { key: 'sat', short: 'Sat', long: 'Saturday' },
  { key: 'sun', short: 'Sun', long: 'Sunday' },
];
const ALL_DAYS: Weekday[] = WEEKDAYS.map((day) => day.key);

export function describePattern(pattern: SchedulePattern): string {
  if (pattern.kind === 'interval') {
    const every = pattern.everyMinutes;
    if (every % 60 === 0) return every === 60 ? 'Every hour' : `Every ${every / 60} hours`;
    return `Every ${every} minutes`;
  }
  if (pattern.kind === 'cron') return `On a schedule (${pattern.expression})`;
  if (pattern.kind === 'beforeEvent') return `${pattern.minutesBefore} minutes before each meeting`;
  const days = new Set<string>(pattern.days);
  const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri'];
  const text =
    days.size === 7
      ? 'every day'
      : days.size === 5 && weekdays.every((day) => days.has(day))
        ? 'on weekdays'
        : `on ${WEEKDAYS.filter((day) => days.has(day.key))
            .map((day) => day.short)
            .join(', ')}`;
  return `At ${pattern.at} ${text}`;
}

export function describeTrigger(trigger: AutomationTrigger): string {
  switch (trigger.kind) {
    case 'mail.received':
      return 'When mail arrives';
    case 'mail.sent':
      return 'When I send mail';
    case 'manual':
      return 'When I run it';
    case 'schedule':
      return describePattern(trigger.schedule.pattern);
  }
}

export function describeStep(step: AutomationStep, labelName?: (id: string) => string): string {
  switch (step.kind) {
    case 'label':
      return `Label “${labelName?.(step.labelId) ?? 'a label'}”`;
    case 'archive':
      return 'Archive';
    case 'snooze':
      return step.untilTime ? `Snooze until ${step.untilTime}` : 'Snooze';
    case 'markRead':
      return 'Mark as read';
    case 'star':
      return step.starred ? 'Star' : 'Remove the star';
    case 'setReminder':
      return `Remind me in ${step.afterDays} ${step.afterDays === 1 ? 'day' : 'days'}${step.ifNoReply ? ' if there is no reply' : ''}`;
    case 'notify':
      return 'Notify me';
    case 'runSkill':
      return step.skillKey === 'brief'
        ? 'Write a brief'
        : step.skillKey === 'draft_reply'
          ? 'Draft a reply'
          : 'Run a skill';
    case 'webhook':
      return 'Send to a webhook';
  }
}

export function describeSteps(
  steps: readonly AutomationStep[],
  labelName?: (id: string) => string,
): string {
  return steps.map((step) => describeStep(step, labelName)).join(', then ');
}

export function describeMode(automation: Pick<Automation, 'mode' | 'steps'>): string {
  // Brief and notify steps change no mail, so the mode doesn't matter to them.
  const changesMail = automation.steps.some(
    (step) => step.kind !== 'notify' && !(step.kind === 'runSkill' && step.skillKey === 'brief'),
  );
  if (!changesMail) return 'Runs by itself';
  return automation.mode === 'auto' ? 'Acts by itself' : 'Suggests, you decide';
}

// ---------------------------------------------------------------------------------------------
// Daily brief

export interface BriefInclude {
  mail: boolean;
  calendar: boolean;
}

export interface DailyBriefForm {
  /** Local time, `HH:MM`. */
  at: string;
  days: Weekday[];
  include: BriefInclude;
}

export const DEFAULT_BRIEF_FORM: DailyBriefForm = {
  at: '08:00',
  days: ALL_DAYS,
  include: { mail: true, calendar: true },
};

/** Whether this automation is the Daily brief (made by its preset or screen). */
export function isDailyBrief(automation: Automation): boolean {
  return automation.presetKey === 'daily_brief';
}

/** The brief step's settings: what the brief includes (kept for the full editor to show). */
function briefSettings(include: BriefInclude): Record<string, boolean> {
  return { includeMail: include.mail, includeCalendar: include.calendar };
}

/** The automation a form stands for: a schedule trigger and one brief step (no skill to create). */
export function briefAutomationFields(
  form: DailyBriefForm,
): Pick<CreateAutomationPayload, 'trigger' | 'steps' | 'conditions' | 'mode'> {
  return {
    trigger: {
      kind: 'schedule',
      schedule: {
        pattern: {
          kind: 'daily',
          at: form.at,
          days: ALL_DAYS.filter((d) => form.days.includes(d)),
        },
        timeZone: 'system',
        missedRun: 'run_once',
      },
    },
    conditions: [],
    steps: [
      {
        kind: 'runSkill',
        skillKey: 'brief',
        settings: briefSettings(form.include),
        delivery: 'briefs',
      },
    ],
    mode: 'auto',
  };
}

/** The form an existing Daily brief automation shows. */
export function briefFormOf(automation: Automation): DailyBriefForm {
  const trigger = automation.trigger;
  const step = automation.steps.find((s) => s.kind === 'runSkill' && s.skillKey === 'brief');
  const settings = step?.kind === 'runSkill' ? step.settings : {};
  const pattern = trigger.kind === 'schedule' ? trigger.schedule.pattern : null;
  return {
    at: pattern?.kind === 'daily' ? pattern.at : DEFAULT_BRIEF_FORM.at,
    days: pattern?.kind === 'daily' ? [...pattern.days] : [...DEFAULT_BRIEF_FORM.days],
    include: {
      mail: settings.includeMail !== false,
      calendar: settings.includeCalendar !== false,
    },
  };
}
