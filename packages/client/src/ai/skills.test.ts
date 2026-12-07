// SPDX-License-Identifier: AGPL-3.0-only

import type { AiSkill, BuiltInSkillView, Citation } from '@cophrase/contracts';
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  actionItemCitations,
  dueReminderAt,
  parseActionItems,
  remindMeCommand,
} from './action-items.ts';
import {
  automationUpdate,
  compiledSaveCommands,
  meetingPrepFormOf,
  meetingPrepPayload,
} from './automations.ts';
import { actionOutcomeText, parseSlashCommand, slashSuggestions } from './describe.ts';
import {
  builtInFormOf,
  builtInOverrideOf,
  checkSkillForm,
  customSlashCommands,
  dispositionFilename,
  duplicateSlug,
  emptySkillForm,
  needsReconfirmation,
  skillErrorText,
  skillFormOf,
  skillUpdateOf,
  surfaceSkills,
} from './skills.ts';

const skillId = newId('skl');

function custom(overrides: Partial<AiSkill> = {}): AiSkill {
  return {
    id: skillId,
    key: null,
    slug: 'triage_note',
    origin: 'own',
    basedOn: null,
    name: 'Triage note',
    description: 'A one-line triage note',
    prompt: 'Write one line about what this thread needs.',
    config: {
      context: [{ kind: 'thread' }],
      tools: 'none',
      output: 'text',
      surfaces: ['thread', 'chat'],
      tier: 'fast',
      toolApprovals: {},
      memories: false,
    },
    enabled: true,
    confirmed: true,
    revision: 3,
    ...overrides,
  };
}

describe('custom slash commands', () => {
  it('lists enabled, confirmed chat skills and runs them by slug', () => {
    const commands = customSlashCommands([
      custom(),
      custom({ id: newId('skl'), slug: 'off_skill', enabled: false }),
      custom({ id: newId('skl'), slug: 'imported_one', origin: 'imported', confirmed: false }),
      custom({
        id: newId('skl'),
        slug: 'composer_only',
        config: { ...custom().config, surfaces: ['composer'] },
      }),
      custom({ id: newId('skl'), key: 'summarize', slug: null, origin: 'override' }),
    ]);
    expect(commands.map((c) => c.command)).toEqual(['/triage_note']);
    expect(commands[0]).toMatchObject({ skillKey: 'triage_note', needsThread: true, custom: true });
    expect(slashSuggestions('/tr', commands).map((c) => c.command)).toEqual(['/triage_note']);
    expect(parseSlashCommand('/triage_note please', commands)).toMatchObject({
      command: { skillKey: 'triage_note' },
      text: 'please',
    });
    // Built-ins still parse, and an unknown command does not.
    expect(parseSlashCommand('/summarize', commands)?.command.skillKey).toBe('summarize');
    expect(parseSlashCommand('/nope', commands)).toBeNull();
  });

  it('lists skills per surface: thread, composer (text from a selection), palette (no selection)', () => {
    const selection = [{ kind: 'selection' as const }];
    const skills = [
      custom({ name: 'B thread only', config: { ...custom().config, surfaces: ['thread'] } }),
      custom({
        id: newId('skl'),
        slug: 'polish',
        name: 'Polish',
        config: { ...custom().config, context: selection, surfaces: ['composer', 'palette'] },
      }),
      custom({
        id: newId('skl'),
        slug: 'json_sel',
        name: 'Json from selection',
        config: { ...custom().config, context: selection, output: 'json', surfaces: ['composer'] },
      }),
      custom({
        id: newId('skl'),
        slug: 'gist',
        name: 'A gist',
        config: { ...custom().config, surfaces: ['palette', 'thread', 'composer'] },
      }),
      custom({
        id: newId('skl'),
        slug: 'off',
        enabled: false,
        config: { ...custom().config, surfaces: ['thread', 'composer', 'palette'] },
      }),
      custom({
        id: newId('skl'),
        slug: 'unconfirmed',
        origin: 'imported',
        confirmed: false,
        config: { ...custom().config, surfaces: ['thread', 'palette'] },
      }),
    ];
    const names = (surface: 'thread' | 'composer' | 'palette') =>
      surfaceSkills(skills, surface).map((s) => s.name);
    // The thread surface alone puts a skill in the thread menu; chat is not needed.
    expect(names('thread')).toEqual(['A gist', 'B thread only']);
    expect(names('composer')).toEqual(['Polish']);
    expect(names('palette')).toEqual(['A gist']);
  });

  it('describes action outcomes in plain words', () => {
    expect(
      actionOutcomeText({
        index: 0,
        kind: 'archive',
        outcome: 'proposed',
        reason: 'policy',
        why: 'Newsletter',
      }),
    ).toMatchObject({ title: 'Archive', outcome: 'Suggested, waiting for you', why: 'Newsletter' });
    expect(
      actionOutcomeText({
        index: 1,
        kind: 'label',
        outcome: 'refused',
        reason: 'label_not_allowed',
        why: 'x',
      }).reason,
    ).toBe('Only your own labels can be used.');
  });
});

describe('skill form', () => {
  it('checks a new skill as the server will', () => {
    const form = {
      ...emptySkillForm(),
      slug: 'triage_note',
      name: 'Triage note',
      prompt: 'Write one line.',
    };
    const ok = checkSkillForm(form, skillId);
    expect(ok.ok && ok.payload.config.tools).toBe('none');
    expect(checkSkillForm({ ...form, slug: 'summarize' }, skillId)).toEqual({
      ok: false,
      error: 'That command is a built-in skill. Choose another.',
    });
    expect(checkSkillForm({ ...form, slug: 'A' }, skillId).ok).toBe(false);
    const hidden = checkSkillForm({ ...form, name: 'Bad\u200bname' }, skillId);
    expect(hidden.ok).toBe(false);
    expect(hidden.ok ? '' : hidden.error).toContain('hidden or control characters');
    expect(
      checkSkillForm({ ...form, tools: ['archive_thread'], output: 'draft' }, skillId),
    ).toEqual({ ok: false, error: 'A skill that uses tools answers with text.' });
    expect(checkSkillForm({ ...form, surfaces: [] }, skillId).ok).toBe(false);
  });

  it('keeps "always allow" only for tools the skill uses', () => {
    const form = {
      ...emptySkillForm(),
      slug: 'tidy',
      name: 'Tidy',
      prompt: 'Tidy up.',
      tools: ['archive_thread'],
      alwaysAllow: ['archive_thread', 'label_thread'],
    };
    const check = checkSkillForm(form, skillId);
    expect(check.ok && check.payload.config.toolApprovals).toEqual({ archive_thread: 'always' });
  });

  it('updates only what changed, and nothing for an unchanged form', () => {
    const skill = custom();
    expect(skillUpdateOf(skill, skillFormOf(skill))).toEqual({ ok: true, payload: null });
    const changed = skillUpdateOf(skill, { ...skillFormOf(skill), name: 'Renamed' });
    expect(changed).toEqual({
      ok: true,
      payload: { id: skill.id, expectedRevision: 3, name: 'Renamed' },
    });
  });

  it('saves only the override fields a built-in form changed, and nothing when unchanged', () => {
    const view: BuiltInSkillView = {
      key: 'ask',
      name: 'Ask AI',
      description: 'Chat with your mail',
      prompt: 'You are the user’s email assistant.',
      config: {
        context: [{ kind: 'thread' }],
        tools: ['search_mail', 'archive_thread', 'send_draft'],
        output: 'text',
        surfaces: ['chat'],
        tier: 'standard',
        toolApprovals: { archive_thread: 'always' },
        memories: true,
      },
      enabled: true,
    };
    const form = builtInFormOf(view);
    expect(form).toMatchObject({
      slug: 'ask',
      name: 'Ask AI',
      tools: ['search_mail', 'archive_thread', 'send_draft'],
      alwaysAllow: ['archive_thread'],
      tier: 'standard',
      enabled: true,
    });
    expect(builtInOverrideOf(view, form)).toBeNull();
    // Read-only fields never reach the override, even if the form carried a change.
    expect(builtInOverrideOf(view, { ...form, prompt: 'Changed', surfaces: [] })).toBeNull();
    expect(builtInOverrideOf(view, { ...form, tier: 'strong' })).toEqual({
      skillKey: 'ask',
      tier: 'strong',
    });
    expect(builtInOverrideOf(view, { ...form, enabled: false, alwaysAllow: [] })).toEqual({
      skillKey: 'ask',
      enabled: false,
      toolApprovals: {},
    });
    // "Always allow" only for the built-in's own tools.
    expect(
      builtInOverrideOf(view, { ...form, alwaysAllow: ['archive_thread', 'not_its_tool'] }),
    ).toBeNull();
  });

  it('knows when an imported skill must be confirmed again', () => {
    const skill = custom({ origin: 'imported' });
    expect(needsReconfirmation(skill, { ...skillFormOf(skill), name: 'New name' })).toBe(false);
    expect(needsReconfirmation(skill, { ...skillFormOf(skill), surfaces: ['thread'] })).toBe(true);
    expect(needsReconfirmation(custom(), { ...skillFormOf(custom()), surfaces: ['thread'] })).toBe(
      false,
    );
  });

  it('picks a free duplicate command and reads export file names', () => {
    expect(duplicateSlug('summarize', new Set())).toBe('summarize_copy');
    expect(duplicateSlug('summarize', new Set(['summarize_copy']))).toBe('summarize_copy_2');
    expect(dispositionFilename('attachment; filename="triage_note.SKILL.md"', 'x')).toBe(
      'triage_note.SKILL.md',
    );
    expect(dispositionFilename('attachment; filename="../etc"', 'SKILL.md')).toBe('SKILL.md');
    expect(dispositionFilename(undefined, 'SKILL.md')).toBe('SKILL.md');
  });

  it('words every skill refusal code', () => {
    for (const code of [
      'slug_taken',
      'custom_skill_limit',
      'skill_not_confirmed',
      'imported_approvals',
      'export_not_supported',
      'skill_file_unsafe',
    ]) {
      expect(skillErrorText(code)).not.toBe('Couldn’t save the skill.');
    }
  });
});

describe('action items', () => {
  const threadId = newId('thr');

  it('parses the answer like the server', () => {
    expect(parseActionItems(null)).toBeNull();
    const parsed = parseActionItems({
      items: [
        { text: 'Send the deck', due: '2026-11-13', owner: 'me', sourceRef: 'm2' },
        { text: '  ' },
        { text: 'Book a room' },
      ],
    });
    expect(parsed?.items).toEqual([
      { text: 'Send the deck', due: '2026-11-13', owner: 'me', sourceRef: 'm2' },
      { text: 'Book a room', due: null, owner: null, sourceRef: null },
    ]);
  });

  it('maps items to citations by first use of their tags', () => {
    const a: Citation = { kind: 'message', threadId, messageId: newId('msg') };
    const b: Citation = { kind: 'message', threadId, messageId: newId('msg') };
    const items = parseActionItems({
      items: [
        { text: 'One', sourceRef: 'm2' },
        { text: 'Two', sourceRef: 'm1' },
        { text: 'Three', sourceRef: 'm2' },
        { text: 'Four' },
      ],
    })!.items;
    expect(actionItemCitations(items, [a, b])).toEqual([a, b, a, null]);
    expect(actionItemCitations(items, [a])).toEqual([null, null, null, null]);
  });

  it('reminds at 09:00 on the due day in the user’s zone, or asks for a time', () => {
    const now = new Date('2026-11-06T12:00:00Z');
    const command = remindMeCommand(threadId, { due: '2026-11-13' }, 'America/New_York', now);
    expect(command?.type).toBe('mail.thread.set_reminder');
    expect(command?.payload).toEqual({
      threadId,
      at: '2026-11-13T14:00:00.000Z',
      ifNoReply: false,
    });
    expect(remindMeCommand(threadId, { due: null }, 'UTC', now)).toBeNull();
    // Already past: the client asks for a time.
    expect(remindMeCommand(threadId, { due: '2026-11-06' }, 'UTC', now)).toBeNull();
    expect(dueReminderAt('2026-11-07', 'Europe/London', now)?.toISOString()).toBe(
      '2026-11-07T09:00:00.000Z',
    );
  });
});

describe('automation drafts', () => {
  const lbl = newId('lbl');
  const compiled = {
    draft: {
      name: 'Receipts',
      enabled: true,
      trigger: { kind: 'mail.received' as const },
      conditions: [{ kind: 'label' as const, labelId: lbl, negated: false }],
      steps: [{ kind: 'archive' as const }],
      mode: 'suggest' as const,
    },
    newLabels: [
      {
        tempId: lbl,
        name: 'Receipts',
        definition: {
          kind: 'ai' as const,
          instruction: 'Receipts and invoices',
          threshold: 0.7,
          examples: [],
          appliesTo: 'received' as const,
        },
      },
    ],
    notes: [],
  };

  it('creates new labels first, then the automation (suggest by default)', () => {
    const id = newId('rul');
    const commands = compiledSaveCommands(compiled, id);
    expect(commands.map((c) => c.type)).toEqual(['mail.label.create', 'ai.automation.create']);
    expect(commands[0]!.payload).toMatchObject({ id: lbl, name: 'Receipts' });
    expect(commands[1]!.payload).toMatchObject({ id, mode: 'suggest', name: 'Receipts' });
    // A retry after the label was created: the label is not created again.
    const edited = compiledSaveCommands(
      { ...compiled, draft: { ...compiled.draft, enabled: false } },
      id,
      new Set([lbl]),
    );
    expect(edited.map((c) => c.type)).toEqual(['ai.automation.create']);
    expect(edited[0]!.payload).toMatchObject({ enabled: false });
    // A label the reviewed draft no longer uses is not created.
    const unused = compiledSaveCommands(
      { ...compiled, draft: { ...compiled.draft, conditions: [] } },
      id,
    );
    expect(unused.map((c) => c.type)).toEqual(['ai.automation.create']);
  });

  it('saves nothing when an automation is unchanged, and only changed fields otherwise', () => {
    const automation = {
      id: newId('rul'),
      name: 'Daily brief',
      position: 1,
      enabled: true,
      trigger: {
        kind: 'schedule' as const,
        schedule: {
          pattern: { kind: 'daily' as const, at: '08:00', days: ['mon' as const] },
          timeZone: 'system' as const,
          missedRun: 'run_once' as const,
        },
      },
      conditions: [],
      steps: [
        {
          kind: 'runSkill' as const,
          skillKey: 'brief',
          settings: { includeMail: true, includeCalendar: true },
          delivery: 'briefs' as const,
        },
      ],
      mode: 'auto' as const,
      presetKey: 'daily_brief' as const,
      nextRunAt: null,
      lastSucceededRunStartedAt: null,
      pausedReason: null,
      revision: 2,
    };
    const fields = {
      name: automation.name,
      enabled: automation.enabled,
      trigger: automation.trigger,
      conditions: automation.conditions,
      steps: automation.steps,
      mode: automation.mode,
    };
    expect(automationUpdate(automation, fields)).toBeNull();
    expect(automationUpdate(automation, { ...fields, name: ' Morning brief ' })).toEqual({
      id: automation.id,
      expectedRevision: 2,
      name: 'Morning brief',
    });
  });

  it('builds meeting prep from its preset (always skip, the chosen minutes and attendees)', () => {
    const preset = {
      key: 'meeting_prep' as const,
      name: 'Meeting prep',
      description: '',
      enabled: true,
      mode: 'auto' as const,
      labelPreset: null,
      picksLabel: false,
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
      ],
    };
    expect(meetingPrepFormOf(preset)).toEqual({
      minutesBefore: 15,
      minAttendees: 2,
      enabled: true,
    });
    const payload = meetingPrepPayload(
      preset,
      { minutesBefore: 30, minAttendees: 1, enabled: true },
      newId('rul'),
    );
    expect(payload.presetKey).toBe('meeting_prep');
    expect(payload.trigger).toMatchObject({
      schedule: {
        missedRun: 'skip',
        pattern: { kind: 'beforeEvent', minutesBefore: 30, filter: { minAttendees: 1 } },
      },
    });
  });
});
