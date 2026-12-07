// SPDX-License-Identifier: Apache-2.0

// Contracts for custom skills, structured outputs, event-relative schedules, webhooks, memories,
// semantic search, natural-language rules and label mirroring.
import { newId } from '@cophrase/ids';
import { describe, expect, it } from 'vitest';
import {
  AI_LIMITS,
  ActionItems,
  AddMemoryPayload,
  AiBrief,
  AiCapability,
  AiChatRequest,
  AiProposal,
  AiRun,
  AiSettings,
  AutomationStep,
  CompileAutomationResult,
  CompleteSkillConfig,
  ConfigureEmbeddingPayload,
  ContextSpec,
  CreateSkillPayload,
  CreateWebhookPayload,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL_HINTS,
  ExtractMemoriesPayload,
  ImportSkillPayload,
  Label,
  MEMORY_LIMITS,
  NotificationData,
  OUTPUT_SCHEMA_LIMITS,
  RunInitiator,
  Schedule,
  SKILL_FILE_MAX_BYTES,
  SkillActions,
  SkillConfig,
  SkillOutputSchema,
  SkillSlug,
  UpdateLabelPayload,
  WebhookPayload,
  type OutputSchemaNode,
} from './index.ts';

const config = {
  context: [{ kind: 'thread' }],
  tools: 'none',
  output: 'text',
  surfaces: ['thread', 'chat'],
  tier: 'fast',
} as const;

const actionItemsSchema: OutputSchemaNode = {
  type: 'object',
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', description: 'What to do' },
          due: { type: 'string' },
          owner: { type: 'string', enum: ['me', 'other'] },
        },
      },
    },
  },
};

describe('custom skills', () => {
  it('limits slugs and keeps built-in keys out', () => {
    expect(SkillSlug.safeParse('weekly_digest').success).toBe(true);
    for (const bad of [
      'a',
      'Weekly',
      '1st',
      'has-dash',
      'x'.repeat(33),
      'summarize',
      'meeting_prep',
    ]) {
      expect(SkillSlug.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('defaults memories off and needs a schema for json only', () => {
    expect(SkillConfig.parse(config)).toMatchObject({ memories: false, toolApprovals: {} });
    expect(
      CompleteSkillConfig.safeParse({ ...config, output: 'json', outputSchema: actionItemsSchema })
        .success,
    ).toBe(true);
    expect(CompleteSkillConfig.safeParse({ ...config, output: 'json' }).success).toBe(false);
    expect(
      CompleteSkillConfig.safeParse({ ...config, outputSchema: actionItemsSchema }).success,
    ).toBe(false);
  });

  it('creates a custom skill with a whole config', () => {
    const payload = {
      id: newId('skl'),
      slug: 'triage_note',
      name: 'Triage note',
      prompt: 'Write one line on what this thread needs from me.',
      config,
    };
    expect(CreateSkillPayload.parse(payload)).toMatchObject({ description: '', enabled: true });
    expect(
      CreateSkillPayload.safeParse({ ...payload, config: { ...config, tier: undefined } }).success,
    ).toBe(false);
    expect(CreateSkillPayload.safeParse({ ...payload, prompt: 'x'.repeat(8_001) }).success).toBe(
      false,
    );
  });

  it('caps an imported file', () => {
    const base = { id: newId('skl') };
    expect(
      ImportSkillPayload.safeParse({ ...base, file: '---\nname: x\n---\nDo it' }).success,
    ).toBe(true);
    expect(
      ImportSkillPayload.safeParse({ ...base, file: 'x'.repeat(SKILL_FILE_MAX_BYTES + 1) }).success,
    ).toBe(false);
  });

  it('loads event context with defaults', () => {
    expect(ContextSpec.parse({ kind: 'event' })).toEqual({ kind: 'event' });
    expect(ContextSpec.parse({ kind: 'eventThreads' })).toEqual({
      kind: 'eventThreads',
      days: 30,
      limit: 5,
    });
    expect(ContextSpec.safeParse({ kind: 'eventThreads', days: 91 }).success).toBe(false);
    expect(ContextSpec.safeParse({ kind: 'eventThreads', limit: 11 }).success).toBe(false);
  });

  it('picks custom skills by slug in chat', () => {
    const base = { messages: [{ role: 'user' }] };
    expect(AiChatRequest.safeParse({ ...base, skillKey: 'triage_note' }).success).toBe(true);
    expect(AiChatRequest.safeParse({ ...base, skillKey: 'Not A Slug' }).success).toBe(false);
  });
});

describe('json output schemas', () => {
  it('refuses property names that reach the prototype chain', () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const properties = JSON.parse(`{"${name}":{"type":"string"}}`) as Record<
        string,
        OutputSchemaNode
      >;
      const parsed = SkillOutputSchema.safeParse({ type: 'object', properties });
      // Refused, or (`__proto__`, which the record parser drops) never an own key that could
      // reach a prototype.
      expect(!parsed.success || !Object.hasOwn(parsed.data.properties ?? {}, name)).toBe(true);
      expect(Object.getPrototypeOf(parsed.success ? (parsed.data.properties ?? {}) : {})).toBe(
        Object.prototype,
      );
      expect(
        SkillOutputSchema.safeParse({
          type: 'object',
          properties: { ok: { type: 'string' } },
          required: [name],
        }).success,
      ).toBe(false);
    }
  });

  it('accepts the subset within the limits', () => {
    expect(SkillOutputSchema.safeParse(actionItemsSchema).success).toBe(true);
  });

  it('refuses shapes outside the subset', () => {
    for (const bad of [
      { type: 'string' },
      { type: 'object', properties: { a: { type: 'null' } } },
      { type: 'object', properties: { a: { type: 'string', format: 'email' } } },
      { type: 'object', properties: { a: { type: 'array' } } },
      { type: 'object', properties: { a: { type: 'string', items: { type: 'string' } } } },
      { type: 'object', properties: { a: { type: 'boolean', enum: [true] } } },
      { type: 'object', required: ['missing'], properties: {} },
      { type: 'object', properties: { $ref: { type: 'string' } } },
    ]) {
      expect(SkillOutputSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('caps depth, properties and size', () => {
    let deep: OutputSchemaNode = { type: 'string' };
    for (let level = 0; level < OUTPUT_SCHEMA_LIMITS.depth; level += 1) {
      deep = { type: 'object', properties: { next: deep } };
    }
    expect(SkillOutputSchema.safeParse(deep).success).toBe(false);
    expect(
      SkillOutputSchema.safeParse((deep.properties as Record<string, OutputSchemaNode>).next)
        .success,
    ).toBe(true);

    const wide = (n: number): OutputSchemaNode => ({
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`p${i}`, { type: 'string' }]),
      ),
    });
    expect(SkillOutputSchema.safeParse(wide(OUTPUT_SCHEMA_LIMITS.properties)).success).toBe(true);
    expect(SkillOutputSchema.safeParse(wide(OUTPUT_SCHEMA_LIMITS.properties + 1)).success).toBe(
      false,
    );

    const big: OutputSchemaNode = {
      type: 'object',
      properties: Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [
          `p${i}`,
          { type: 'string', description: 'd'.repeat(450) },
        ]),
      ),
    };
    expect(SkillOutputSchema.safeParse(big).success).toBe(false);
  });
});

describe('skill outputs', () => {
  const thread = { reason: 'A receipt' };

  it('takes only the safe vocabulary for actions, with a reason', () => {
    const ok = SkillActions.safeParse({
      actions: [
        { kind: 'label', labelId: newId('lbl'), ...thread },
        { kind: 'archive', ...thread },
        { kind: 'snooze', forMinutes: 60, ...thread },
        { kind: 'markRead', ...thread },
        { kind: 'setReminder', afterDays: 3, ...thread },
        { kind: 'notify', text: 'Look at this', ...thread },
      ],
    });
    expect(ok.success).toBe(true);
    for (const bad of [
      { kind: 'star', starred: true, ...thread },
      { kind: 'runSkill', skillKey: 'summarize', delivery: 'thread', ...thread },
      { kind: 'webhook', endpointId: newId('awh'), ...thread },
      { kind: 'archive' },
      { kind: 'archive', reason: 'r'.repeat(201) },
      { kind: 'snooze', ...thread },
    ]) {
      expect(SkillActions.safeParse({ actions: [bad] }).success, JSON.stringify(bad)).toBe(false);
    }
    const many = Array.from({ length: AI_LIMITS.actionsPerSkillRun + 1 }, () => ({
      kind: 'archive',
      ...thread,
    }));
    expect(SkillActions.safeParse({ actions: many }).success).toBe(false);
  });

  it('parses action items', () => {
    const item = { text: 'Send the contract', due: '2026-11-12', owner: 'me', sourceRef: 'm2' };
    expect(
      ActionItems.safeParse({ items: [item, { ...item, due: null, owner: null }] }).success,
    ).toBe(true);
    expect(ActionItems.safeParse({ items: [{ ...item, due: 'next week' }] }).success).toBe(false);
    expect(ActionItems.safeParse({ items: Array.from({ length: 21 }, () => item) }).success).toBe(
      false,
    );
  });
});

describe('event-relative schedules', () => {
  const pattern = { kind: 'beforeEvent', minutesBefore: 15 };

  it('defaults the filter and always skips missed runs', () => {
    const parsed = Schedule.parse({ pattern, missedRun: 'skip' });
    expect(parsed.pattern).toEqual({
      ...pattern,
      filter: { minAttendees: 2, includeDeclined: false, includeAllDay: false },
    });
    expect(Schedule.safeParse({ pattern }).success).toBe(false);
    expect(Schedule.safeParse({ pattern, missedRun: 'run_once' }).success).toBe(false);
  });

  it('bounds minutes, attendees and calendars', () => {
    for (const bad of [
      { ...pattern, minutesBefore: 4 },
      { ...pattern, minutesBefore: 241 },
      { ...pattern, filter: { minAttendees: 0 } },
      { ...pattern, filter: { calendarIds: [] } },
      { ...pattern, filter: { calendarIds: [newId('lbl')] } },
    ]) {
      expect(Schedule.safeParse({ pattern: bad, missedRun: 'skip' }).success).toBe(false);
    }
    expect(
      Schedule.safeParse({
        pattern: { ...pattern, filter: { calendarIds: [newId('cal')], includeAllDay: true } },
        missedRun: 'skip',
      }).success,
    ).toBe(true);
  });

  it('stores meeting prep as a brief kind with its event', () => {
    const brief = {
      id: newId('brf'),
      kind: 'daily',
      eventRef: null,
      ruleId: null,
      runId: newId('run'),
      periodStart: '2026-10-06T00:00:00Z',
      periodEnd: '2026-11-05T00:00:00Z',
      content: 'Notes',
      citations: [],
      readAt: null,
      createdAt: '2026-11-05T00:00:00Z',
      revision: 0,
    };
    expect(AiBrief.parse(brief)).toMatchObject({ kind: 'daily', eventRef: null });
    const eventId = newId('cev');
    expect(
      AiBrief.parse({
        ...brief,
        kind: 'meeting_prep',
        eventRef: { eventId, instanceKey: eventId, start: '2026-11-05T15:00:00Z' },
      }).kind,
    ).toBe('meeting_prep');
  });
});

describe('webhooks', () => {
  it('adds a webhook step without content by default', () => {
    expect(AutomationStep.parse({ kind: 'webhook', endpointId: newId('awh') })).toMatchObject({
      includeContent: false,
    });
    expect(AutomationStep.safeParse({ kind: 'webhook', endpointId: newId('rul') }).success).toBe(
      false,
    );
  });

  it('registers http(s) endpoints only', () => {
    const base = { id: newId('awh'), name: 'Zap' };
    expect(
      CreateWebhookPayload.safeParse({ ...base, url: 'https://hooks.example.com/x' }).success,
    ).toBe(true);
    expect(
      CreateWebhookPayload.safeParse({ ...base, url: 'http://localhost:8080/x' }).success,
    ).toBe(true);
    for (const url of ['ftp://example.com/x', 'file:///etc/passwd', 'not a url']) {
      expect(CreateWebhookPayload.safeParse({ ...base, url }).success, url).toBe(false);
    }
  });

  it('describes the version 1 payload, content optional', () => {
    const payload = {
      version: 1,
      type: 'automation.step',
      id: 'dlv_1',
      automationId: newId('rul'),
      runId: newId('run'),
      trigger: 'mail.received',
      occurredAt: '2026-11-05T10:00:00Z',
      message: {
        id: newId('msg'),
        threadId: newId('thr'),
        mailboxId: newId('mbx'),
        providerMessageId: 'p1',
        providerThreadId: 't1',
        direction: 'inbound',
        labelIds: [],
        hasAttachment: false,
      },
      event: null,
    };
    expect(WebhookPayload.safeParse(payload).success).toBe(true);
    expect(
      WebhookPayload.safeParse({
        ...payload,
        message: { ...payload.message, from: 'a@example.com', subject: 'Hi', text: 'Body' },
      }).success,
    ).toBe(true);
  });
});

describe('runs, proposals and notifications', () => {
  it('allows the indexing initiator', () => {
    expect(RunInitiator.safeParse('indexing').success).toBe(true);
    expect(RunInitiator.safeParse('embedding').success).toBe(false);
  });

  it('records the custom skill and internal task of a run', () => {
    const run = {
      id: newId('run'),
      initiator: 'indexing',
      ruleId: null,
      skillKey: null,
      skillId: null,
      task: 'embed',
      tier: null,
      providerId: null,
      model: null,
      state: 'succeeded',
      errorCode: null,
      startedAt: '2026-11-05T10:00:00Z',
      finishedAt: null,
      labelResults: [],
      commandIds: [],
    };
    expect(AiRun.safeParse(run).success).toBe(true);
    expect(AiRun.safeParse({ ...run, task: 'summarize' }).success).toBe(false);
  });

  it('allows proposals and notify notices without a rule', () => {
    const proposal = {
      id: newId('prp'),
      runId: newId('run'),
      ruleId: null,
      action: { kind: 'command', commandType: 'mail.thread.archive', payload: {} },
      targetThreadId: newId('thr'),
      state: 'pending',
      expiresAt: '2026-11-12T10:00:00Z',
      decidedCommandId: null,
      createdAt: '2026-11-05T10:00:00Z',
      revision: 0,
    };
    expect(AiProposal.safeParse(proposal).success).toBe(true);
    for (const data of [
      { kind: 'ai_notify', ruleId: null, mailboxId: null, threadId: newId('thr'), text: 'Hi' },
      { kind: 'webhook_failing', endpointId: newId('awh') },
      { kind: 'ai_memories', count: 2 },
    ]) {
      expect(NotificationData.safeParse(data).success, data.kind).toBe(true);
    }
    expect(NotificationData.safeParse({ kind: 'ai_memories', count: 0 }).success).toBe(false);
  });
});

describe('memories', () => {
  it('limits text by kind', () => {
    const id = newId('amr');
    expect(AddMemoryPayload.parse({ id, text: 'I prefer short replies' }).kind).toBe('memory');
    expect(
      AddMemoryPayload.safeParse({ id, text: 'x'.repeat(MEMORY_LIMITS.memoryChars + 1) }).success,
    ).toBe(false);
    expect(
      AddMemoryPayload.safeParse({
        id,
        kind: 'writing_style',
        text: 'x'.repeat(MEMORY_LIMITS.writingStyleChars),
      }).success,
    ).toBe(true);
  });

  it('extracts memories from a chat run only', () => {
    expect(ExtractMemoriesPayload.safeParse({ kind: 'writing_style' }).success).toBe(true);
    expect(ExtractMemoriesPayload.safeParse({ kind: 'memory' }).success).toBe(false);
    expect(ExtractMemoriesPayload.safeParse({ kind: 'memory', runId: newId('run') }).success).toBe(
      true,
    );
  });
});

describe('semantic search', () => {
  it('defaults the window and lists the fitting models', () => {
    expect(
      ConfigureEmbeddingPayload.parse({ providerId: newId('aip'), model: 'nomic-embed-text' })
        .windowDays,
    ).toBe(365);
    const fitting = EMBEDDING_MODEL_HINTS.filter((h) => h.fits);
    expect(fitting.map((h) => h.model)).toEqual([
      'nomic-embed-text',
      'text-embedding-3-small',
      'text-embedding-3-large',
    ]);
    for (const hint of fitting) {
      expect(hint.dimensions ?? hint.nativeDimensions).toBe(EMBEDDING_DIMENSIONS);
    }
  });

  it('keeps semantic search off until the user opts in', () => {
    const settings = AiSettings.parse({});
    expect(settings.semanticSearch).toEqual({ acknowledgedAt: null });
    expect(settings.memories).toEqual({ enabled: null });
    expect(
      AiCapability.safeParse({ version: 1, runsWhileClosed: true, localModels: false }).success,
    ).toBe(false);
  });

  it('has the skill and webhook limits', () => {
    expect(AI_LIMITS).toMatchObject({
      customSkillsPerUser: 50,
      webhookTimeoutMs: 10_000,
      webhookAttempts: 8,
      webhookMaxAgeHours: 24,
      webhookContentTokens: 6_000,
      actionsPerSkillRun: 10,
      meetingPrepRunsPerDay: 20,
      memoryTokens: 2_000,
      embeddingChunkTokens: 512,
      embeddingDailyTokens: 1_000_000,
      embeddingMaxChunks: 200_000,
    });
  });
});

describe('natural-language rules', () => {
  const draft = {
    name: 'Archive receipts',
    trigger: { kind: 'mail.received' },
    steps: [{ kind: 'archive' }],
    mode: 'suggest',
  };

  it('returns a suggest-mode draft with new labels, or a refusal', () => {
    const tempId = newId('lbl');
    const compiled = CompileAutomationResult.parse({
      draft: { ...draft, conditions: [{ kind: 'label', labelId: tempId }] },
      newLabels: [
        { tempId, name: 'Receipts', definition: { kind: 'ai', instruction: 'Purchase receipts' } },
      ],
      notes: [],
    });
    expect('draft' in compiled && compiled.draft.mode).toBe('suggest');
    expect(
      CompileAutomationResult.safeParse({
        draft: { ...draft, mode: 'auto' },
        newLabels: [],
        notes: [],
      }).success,
    ).toBe(false);
    expect(
      CompileAutomationResult.safeParse({
        draft: { ...draft, id: newId('rul') },
        newLabels: [],
        notes: [],
      }).success,
    ).toBe(false);
    expect(
      CompileAutomationResult.safeParse({ refused: 'unsupported_step', notes: ['No sending'] })
        .success,
    ).toBe(true);
  });
});

describe('label mirroring', () => {
  it('defaults mirrors and accepts syncToProvider on update', () => {
    const label = {
      id: newId('lbl'),
      ownerType: 'user',
      mailboxId: null,
      source: 'app',
      type: 'user',
      systemId: null,
      isFolder: false,
      name: 'Receipts',
      parentId: null,
      color: null,
      definition: null,
      unreadCount: 0,
      totalCount: 0,
      revision: 0,
    };
    expect(Label.parse(label).mirrors).toEqual([]);
    expect(
      Label.parse({
        ...label,
        syncToProvider: true,
        mirrors: [{ mailboxId: newId('mbx'), status: 'error', errorCode: 'name_taken' }],
      }).mirrors,
    ).toHaveLength(1);
    expect(UpdateLabelPayload.safeParse({ id: label.id, syncToProvider: true }).success).toBe(true);
  });
});
