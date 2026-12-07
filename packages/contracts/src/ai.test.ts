// SPDX-License-Identifier: Apache-2.0

import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  AI_LIMITS,
  AiCapability,
  AiSettings,
  ApprovalPolicy,
  Automation,
  AutomationStep,
  BackfillLabelPayload,
  BriefSettings,
  ClassifyAnswer,
  ClassifyRequest,
  CreateAiProviderPayload,
  CreateAutomationPayload,
  DEFAULT_APPROVAL_POLICY,
  Label,
  LabelDefinition,
  MAX_AI_LABELS,
  MessageCondition,
  NotificationData,
  Schedule,
  ServerEvent,
  SetAppLabelsPayload,
  SkillConfig,
  UpdateUserSettingPayload,
  defaultUserSetting,
} from './index.ts';

const example = (verdict: 'yes' | 'no') => ({
  verdict,
  from: 'shop@example.com',
  subject: 'Your order',
  excerpt: 'x'.repeat(200),
  ref: { mailboxId: newId('mbx'), providerMessageId: 'm1' },
  addedAt: '2026-11-05T10:00:00Z',
});

function classifyRequest(questions: number) {
  return {
    email: {
      from: 'a@example.com',
      to: ['me@example.com'],
      cc: [],
      subject: 'Hello',
      date: '2026-11-05T10:00:00Z',
      text: 'Body',
      headers: { listId: null, authenticated: true, hasAttachment: false, hasInvite: false },
      providerLabels: ['Inbox'],
    },
    questions: Array.from({ length: questions }, (_, i) => ({
      id: `q${i}`,
      name: `Label ${i}`,
      instruction: 'Is this a receipt?',
      examples: [],
    })),
  };
}

describe('AI settings and policy', () => {
  it('defaults: no tiers, the default approval policy, send fixed at ask', () => {
    const ai = defaultUserSetting('ai');
    expect(ai.tiers).toEqual({ classify: null, fast: null, standard: null, strong: null });
    expect(ai.approvalPolicy).toEqual(DEFAULT_APPROVAL_POLICY);
    expect(ApprovalPolicy.parse({})).toEqual(DEFAULT_APPROVAL_POLICY);
  });

  it('refuses lowering the send floor', () => {
    expect(ApprovalPolicy.safeParse({ send: 'auto' }).success).toBe(false);
    expect(ApprovalPolicy.safeParse({ write: 'auto', external: 'auto' }).success).toBe(true);
    expect(
      UpdateUserSettingPayload.safeParse({
        key: 'ai',
        value: { approvalPolicy: { send: 'auto' } },
      }).success,
    ).toBe(false);
  });

  it('maps tiers to provider models', () => {
    const providerId = newId('aip');
    const parsed = AiSettings.parse({ tiers: { fast: { providerId, model: 'small-1' } } });
    expect(parsed.tiers.fast).toEqual({ providerId, model: 'small-1' });
    expect(parsed.tiers.classify).toBeNull();
  });

  it('limits are the derived constants', () => {
    expect(AI_LIMITS).toMatchObject({
      classifyRequestTokens: 8_000,
      skillRequestTokens: 32_000,
      dailyTokens: 3_000_000,
      dailyLabelingCalls: 1_000,
      automationActionsPerHour: 100,
      backfillMaxMessages: 10_000,
    });
  });
});

describe('providers', () => {
  it('needs a base URL for OpenAI-compatible endpoints only', () => {
    const base = { id: newId('aip'), displayName: 'Mine' };
    expect(CreateAiProviderPayload.safeParse({ ...base, providerType: 'openai' }).success).toBe(
      true,
    );
    expect(
      CreateAiProviderPayload.safeParse({ ...base, providerType: 'openai_compatible' }).success,
    ).toBe(false);
    expect(
      CreateAiProviderPayload.safeParse({
        ...base,
        providerType: 'openai_compatible',
        baseUrl: 'http://localhost:11434/v1',
      }).success,
    ).toBe(true);
    expect(
      CreateAiProviderPayload.safeParse({
        ...base,
        providerType: 'openai_compatible',
        baseUrl: 'file:///etc/passwd',
      }).success,
    ).toBe(false);
  });
});

describe('labels', () => {
  it('fills AI label defaults and bounds examples and instructions', () => {
    const parsed = LabelDefinition.parse({ kind: 'ai', instruction: 'Receipts and invoices' });
    expect(parsed).toMatchObject({ threshold: 0.7, examples: [], appliesTo: 'received' });
    expect(
      LabelDefinition.safeParse({
        kind: 'ai',
        instruction: 'x',
        examples: Array.from({ length: 11 }, () => example('yes')),
      }).success,
    ).toBe(false);
    expect(
      LabelDefinition.safeParse({
        kind: 'ai',
        instruction: 'x',
        examples: [{ ...example('no'), excerpt: 'x'.repeat(201) }],
      }).success,
    ).toBe(false);
    expect(LabelDefinition.safeParse({ kind: 'ai', instruction: 'x'.repeat(501) }).success).toBe(
      false,
    );
    expect(
      LabelDefinition.safeParse({ kind: 'ai', instruction: 'x', threshold: 0.4 }).success,
    ).toBe(false);
  });

  it('parses every message condition kind, negatable', () => {
    const conditions = [
      { kind: 'label', labelId: newId('lbl') },
      { kind: 'from', match: { domains: ['Example.com'] } },
      { kind: 'to', match: { addresses: ['me@example.com'] } },
      { kind: 'toMe' },
      { kind: 'listMail', negated: true },
      { kind: 'firstTimeSender' },
      { kind: 'authenticated' },
      { kind: 'hasAttachment' },
      { kind: 'hasInvite' },
      { kind: 'header', name: 'X-Mailer', contains: 'bulk' },
      { kind: 'subjectContains', value: 'invoice' },
      { kind: 'bodyContains', value: 'unsubscribe' },
      { kind: 'providerCategory', value: 'category_promotions' },
    ];
    for (const condition of conditions) {
      expect(MessageCondition.safeParse(condition).success, condition.kind).toBe(true);
    }
    expect(MessageCondition.parse({ kind: 'from', match: { domains: ['Example.com'] } })).toEqual({
      kind: 'from',
      match: { addresses: [], domains: ['example.com'] },
      negated: false,
    });
    expect(MessageCondition.safeParse({ kind: 'from', match: {} }).success).toBe(false);
    expect(MessageCondition.safeParse({ kind: 'ai', instruction: 'x' }).success).toBe(false);
  });

  it('parses a plain label, without an AI definition', () => {
    const label = Label.parse({
      id: newId('lbl'),
      ownerType: 'user',
      mailboxId: null,
      source: 'app',
      type: 'user',
      systemId: null,
      isFolder: false,
      name: 'Later',
      parentId: null,
      color: null,
      definition: null,
      unreadCount: 0,
      totalCount: 0,
      revision: 1,
    });
    expect(label.definition).toBeNull();
    expect(label.syncToProvider).toBe(false);
    expect(MAX_AI_LABELS).toBe(30);
  });

  it('needs a run id for AI assignments', () => {
    const messageId = newId('msg');
    const labelId = newId('lbl');
    const ai = { messages: [{ messageId, add: [{ labelId, assignedBy: 'ai', confidence: 0.9 }] }] };
    expect(SetAppLabelsPayload.safeParse(ai).success).toBe(false);
    expect(SetAppLabelsPayload.safeParse({ ...ai, runId: newId('run') }).success).toBe(true);
    expect(
      SetAppLabelsPayload.safeParse({
        messages: [{ messageId, add: [{ labelId, assignedBy: 'rule' }] }],
      }).success,
    ).toBe(true);
  });

  it('backfill needs a confirmed message count unless estimating', () => {
    const labelId = newId('lbl');
    expect(BackfillLabelPayload.parse({ labelId, estimateOnly: true }).days).toBe(14);
    expect(BackfillLabelPayload.safeParse({ labelId }).success).toBe(false);
    expect(BackfillLabelPayload.safeParse({ labelId, confirmedMessages: 2800 }).success).toBe(true);
    expect(BackfillLabelPayload.safeParse({ labelId, confirmedMessages: 10_001 }).success).toBe(
      false,
    );
  });
});

describe('classify', () => {
  it('carries 1 to 30 unique questions with at most 3 examples', () => {
    expect(ClassifyRequest.safeParse(classifyRequest(30)).success).toBe(true);
    expect(ClassifyRequest.safeParse(classifyRequest(31)).success).toBe(false);
    expect(ClassifyRequest.safeParse(classifyRequest(0)).success).toBe(false);
    const duplicated = classifyRequest(2);
    duplicated.questions[1]!.id = 'q0';
    expect(ClassifyRequest.safeParse(duplicated).success).toBe(false);
    const plain = { verdict: 'yes', from: 'a@example.com', subject: 'Hi', excerpt: 'Body' };
    const withExamples = (count: number) => {
      const request = classifyRequest(1);
      return {
        ...request,
        questions: [
          { ...request.questions[0], examples: Array.from({ length: count }, () => plain) },
        ],
      };
    };
    expect(ClassifyRequest.safeParse(withExamples(3)).success).toBe(true);
    expect(ClassifyRequest.safeParse(withExamples(4)).success).toBe(false);
  });

  it('checks answers one by one', () => {
    expect(ClassifyAnswer.safeParse({ id: 'q0', p: 0.8 }).success).toBe(true);
    expect(ClassifyAnswer.safeParse({ id: 'q0', p: 1.2 }).success).toBe(false);
    expect(ClassifyAnswer.safeParse({ id: 'q0', p: 'yes' }).success).toBe(false);
  });
});

describe('automations', () => {
  it('parses presets: daily brief schedule and follow-up reminder', () => {
    const brief = CreateAutomationPayload.parse({
      id: newId('rul'),
      name: 'Daily brief',
      trigger: {
        kind: 'schedule',
        schedule: { pattern: { kind: 'daily', at: '08:00', days: ['mon', 'tue'] } },
      },
      steps: [{ kind: 'runSkill', skillKey: 'brief', delivery: 'briefs' }],
      presetKey: 'daily_brief',
    });
    expect(brief.mode).toBe('suggest');
    expect(brief.trigger).toMatchObject({
      schedule: { timeZone: 'system', missedRun: 'run_once' },
    });
    expect(AutomationStep.parse({ kind: 'setReminder', afterDays: 3 })).toEqual({
      kind: 'setReminder',
      afterDays: 3,
      ifNoReply: true,
    });
  });

  it('bounds schedules, steps and snoozes; has no send step', () => {
    const at = (pattern: unknown) => Schedule.safeParse({ pattern }).success;
    expect(at({ kind: 'interval', everyMinutes: 15 })).toBe(true);
    expect(at({ kind: 'interval', everyMinutes: 5 })).toBe(false);
    expect(at({ kind: 'daily', at: '24:00', days: ['mon'] })).toBe(false);
    expect(at({ kind: 'daily', at: '08:00', days: ['mon', 'mon'] })).toBe(false);
    expect(at({ kind: 'cron', expression: '0 8 * * 1-5' })).toBe(true);
    expect(at({ kind: 'cron', expression: '0 8 * *' })).toBe(false);
    expect(
      Schedule.safeParse({
        pattern: { kind: 'interval', everyMinutes: 60 },
        timeZone: 'America/New_York',
        missedRun: 'skip',
      }).success,
    ).toBe(true);
    expect(AutomationStep.safeParse({ kind: 'send' }).success).toBe(false);
    expect(AutomationStep.safeParse({ kind: 'snooze' }).success).toBe(false);
    expect(AutomationStep.safeParse({ kind: 'snooze', forMinutes: 60 }).success).toBe(true);
    expect(
      AutomationStep.safeParse({ kind: 'snooze', forMinutes: 60, untilTime: '08:00' }).success,
    ).toBe(false);
    expect(
      Automation.shape.steps.safeParse(Array.from({ length: 11 }, () => ({ kind: 'archive' })))
        .success,
    ).toBe(false);
  });
});

describe('skills', () => {
  it('takes tool keys as strings, or none', () => {
    const config = {
      context: [{ kind: 'thread' }, { kind: 'messageSet', sinceLastRun: true }],
      tools: ['search_mail', 'archive_thread'],
      output: 'text',
      surfaces: ['thread', 'chat'],
      tier: 'standard',
    };
    expect(SkillConfig.parse(config).toolApprovals).toEqual({});
    expect(SkillConfig.safeParse({ ...config, tools: 'none' }).success).toBe(true);
    expect(SkillConfig.safeParse({ ...config, tools: ['Not A Key'] }).success).toBe(false);
    expect(
      SkillConfig.safeParse({ ...config, context: [{ kind: 'messageSet', sinceLastRun: false }] })
        .success,
    ).toBe(false);
  });
});

describe('events, notifications and capabilities', () => {
  it('parses ai_chat events addressed to one user', () => {
    const event = {
      type: 'ai_chat',
      userId: newId('usr'),
      runId: newId('run'),
      seq: 0,
      chunk: { type: 'text-delta', id: 't1', delta: 'Hi' },
    };
    expect(ServerEvent.parse(event)).toEqual(event);
    expect(ServerEvent.safeParse({ ...event, userId: undefined }).success).toBe(false);
  });

  it('parses the AI notifications', () => {
    for (const data of [
      { kind: 'ai_paused', reason: 'daily_ceiling' },
      { kind: 'ai_brief', briefId: newId('brf') },
      { kind: 'ai_approval', runId: newId('run') },
      { kind: 'ai_proposals', count: 3 },
      { kind: 'automation_paused', ruleId: newId('rul'), reason: 'hourly_cap' },
      {
        kind: 'ai_notify',
        ruleId: newId('rul'),
        mailboxId: newId('mbx'),
        threadId: newId('thr'),
        text: 'Big client wrote',
      },
    ]) {
      expect(NotificationData.safeParse(data).success, data.kind).toBe(true);
    }
    expect(NotificationData.safeParse({ kind: 'ai_paused', reason: 'Sample limit' }).success).toBe(
      false,
    );
  });

  it('parses the ai capability', () => {
    expect(
      AiCapability.safeParse({
        version: 1,
        runsWhileClosed: false,
        localModels: true,
        semanticSearch: false,
        webhookSubscriptions: true,
      }).success,
    ).toBe(true);
    expect(AiCapability.safeParse({ version: 1 }).success).toBe(false);
  });
});

describe('brief settings', () => {
  const step = (settings: Record<string, unknown>) =>
    AutomationStep.safeParse({ kind: 'runSkill', skillKey: 'brief', settings, delivery: 'briefs' });

  it('includes mail and the calendar by default, and refuses neither', () => {
    expect(BriefSettings.parse({})).toEqual({ includeMail: true, includeCalendar: true });
    expect(step({}).success).toBe(true);
    expect(step({ includeMail: false }).success).toBe(true);
    expect(step({ includeCalendar: false }).success).toBe(true);
    expect(step({ includeMail: false, includeCalendar: false }).success).toBe(false);
    expect(step({ includeMail: 'no' }).success).toBe(false);
  });
});
