// SPDX-License-Identifier: AGPL-3.0-only

// The skill registries assembled from per-file entries: built-ins (`skills/builtins/`), context
// loaders (`skills/loaders/`, one per spec kind) and the system prompt layers (`skills/layers/`,
// in their fixed order: organization slot, user instruction, memories, writing style, then the
// skill prompt), on PGlite and Postgres for the layers as runs see them.
import { BUILT_IN_SKILLS, type ContextSpec } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { organizationSettings } from '@cophrase/db';
import { eq, sql } from 'drizzle-orm';
import { aiRuns } from '../src/schema.ts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UNTRUSTED_NOTICE, createRunTrust } from '../src/runtime/index.ts';
import { askSystemPrompt } from '../src/skills/ask.ts';
import { CONTEXT_LOADERS } from '../src/skills/loaders/index.ts';
import { PROMPT_LAYERS, promptLayers, type PromptLayer } from '../src/skills/layers/index.ts';
import { memoriesLayer } from '../src/skills/layers/memories.ts';
import { organizationInstructionLayer } from '../src/skills/layers/organization-instruction.ts';
import { writingStyleLayer } from '../src/skills/layers/writing-style.ts';
import {
  BUILT_IN_SKILL_DEFINITIONS,
  builtInSkill,
  configureSkills,
  loadContext,
  runSkill,
} from '../src/skills/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  type Harness,
} from './helpers.ts';
import { fakeCalendar, recordingRunner, requestContext } from './skills-helpers.ts';

const settingsWith = (instruction: string | null) =>
  ({ ai: { instruction }, timeZone: 'UTC' }) as Parameters<typeof promptLayers>[0]['settings'];

describe('built-in skills', () => {
  it('lists the built-ins built so far, in order, each known to the contract', () => {
    expect(BUILT_IN_SKILL_DEFINITIONS.map((s) => s.key)).toEqual([
      'summarize',
      'draft_reply',
      'rewrite',
      'ask',
      'brief',
      'extract_actions',
      'meeting_prep',
    ]);
    for (const skill of BUILT_IN_SKILL_DEFINITIONS) {
      expect(BUILT_IN_SKILLS).toContain(skill.key);
      expect(builtInSkill(skill.key)).toBe(skill);
    }
  });

  it('loads memories for draft_reply, rewrite and ask only', () => {
    expect(BUILT_IN_SKILL_DEFINITIONS.filter((s) => s.config.memories).map((s) => s.key)).toEqual([
      'draft_reply',
      'rewrite',
      'ask',
    ]);
  });
});

describe('context loaders', () => {
  it('has one loader per context spec kind', () => {
    expect(Object.keys(CONTEXT_LOADERS).sort()).toEqual(
      [
        'availability',
        'calendarToday',
        'event',
        'eventThreads',
        'message',
        'messageSet',
        'search',
        'selection',
        'thread',
      ].sort(),
    );
  });

  it('notes event context as unavailable without the calendar, reading nothing', async () => {
    const context = await loadContext({
      db: undefined as never,
      ctx: undefined as never,
      specs: [{ kind: 'event' }, { kind: 'eventThreads', days: 30, limit: 5 }] as ContextSpec[],
      invocation: {},
      trust: createRunTrust(),
      now: Date.parse('2026-11-05T12:00:00Z'),
      timeZone: 'UTC',
    });
    expect(context.blocks).toEqual([]);
    expect(context.refs).toEqual([]);
    // Resolved once for both loaders: one note.
    expect(context.notes).toEqual(['The calendar is not available.']);
  });

  it('runs loaders in spec order', async () => {
    const context = await loadContext({
      db: undefined as never,
      ctx: undefined as never,
      specs: [{ kind: 'selection' }, { kind: 'event' }],
      invocation: { selection: 'Hello there' },
      trust: createRunTrust(),
      now: Date.parse('2026-11-05T12:00:00Z'),
      timeZone: 'UTC',
    });
    expect(context.blocks).toHaveLength(1);
    expect(context.blocks[0]).toContain('Hello there');
    expect(context.notes).toEqual(['The calendar is not available.']);
  });
});

describe('prompt layers', () => {
  it('fixes the order: organization slot, user instruction, memories, writing style', () => {
    expect(PROMPT_LAYERS.map((layer) => layer.key)).toEqual([
      'organization_instruction',
      'user_instruction',
      'memories',
      'writing_style',
    ]);
  });

  it('adds only the layers with text (the user instruction; memories are off here)', async () => {
    const input = (instruction: string | null) => ({
      db: undefined as never,
      ctx: undefined as never,
      settings: settingsWith(instruction),
      skill: { config: { memories: false } },
    });
    // No database here: the workspace's instructions are read in the runs below.
    const text = organizationInstructionLayer.text;
    organizationInstructionLayer.text = () => null;
    try {
      expect(await promptLayers(input('  Be brief.  '))).toEqual([
        "The user's standing instruction for all AI help:\nBe brief.",
      ]);
      expect(await promptLayers(input('   '))).toEqual([]);
      expect(await promptLayers(input(null))).toEqual([]);
    } finally {
      organizationInstructionLayer.text = text;
    }
    expect(askSystemPrompt(['A', 'B'], { prompt: 'P' })).toBe(
      [UNTRUSTED_NOTICE, 'A', 'B', 'P'].join('\n\n'),
    );
    // The user's clock goes last, in their zone (tool results carry UTC instants).
    const clocked = askSystemPrompt(
      ['A'],
      { prompt: 'P' },
      {
        now: Date.parse('2026-12-02T01:00:00Z'),
        timeZone: 'America/New_York',
      },
    );
    expect(clocked.startsWith([UNTRUSTED_NOTICE, 'A', 'P'].join('\n\n'))).toBe(true);
    expect(clocked).toContain('Tuesday, December 1, 2026 at 8:00 PM');
    expect(clocked).toContain('America/New_York');
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`prompt layers in runs (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    const saved = new Map<PromptLayer, PromptLayer['text']>();
    const fill = (layer: PromptLayer, text: PromptLayer['text']) => {
      if (!saved.has(layer)) saved.set(layer, layer.text);
      layer.text = text;
    };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
      provider = await h.addProvider('openai');
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      h.fake.reset();
      await h.setAi(
        fakeAiSettings(provider, { overrides: { instruction: 'Use British English.' } }),
      );
      configureSkills(h.ai.deps, { ...recordingRunner(h).services, calendar: fakeCalendar() });
    });
    afterEach(() => {
      for (const [layer, text] of saved) layer.text = text;
      saved.clear();
    });

    it('puts the layers between the notice and the skill prompt, in order', async () => {
      fill(organizationInstructionLayer, () => 'ORG-LAYER');
      fill(memoriesLayer, ({ skill }) => (skill.config.memories ? 'MEMORIES-LAYER' : null));
      fill(writingStyleLayer, ({ skill }) => (skill.config.memories ? 'STYLE-LAYER' : null));
      h.fake.on({ prompt: 'Make it shorter' }).reply({ text: 'Short.' });
      await runSkill(h.ai.deps, requestContext(h), {
        skillKey: 'rewrite',
        surface: 'composer',
        invocation: { selection: 'A long sentence.' },
        settings: { preset: 'shorter' },
      });
      const prompt = h.fake.calls[0]!.prompt;
      const at = (text: string) => {
        const index = prompt.indexOf(text);
        expect(index, text).toBeGreaterThanOrEqual(0);
        return index;
      };
      const order = [
        at('ORG-LAYER'),
        at('Use British English.'),
        at('MEMORIES-LAYER'),
        at('STYLE-LAYER'),
        at('Rewrite the selected text'),
      ];
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    it("puts the workspace's AI instructions first and records them on the run", async () => {
      await handle.db.insert(organizationSettings).values({
        organizationId: h.identity.organizationId,
        key: 'ai.instructions',
        value: { text: 'Sign as the Acme team.' },
      });
      try {
        h.fake.on({ prompt: 'Make it shorter' }).reply({ text: 'Short.' });
        const result = await runSkill(h.ai.deps, requestContext(h), {
          skillKey: 'rewrite',
          surface: 'composer',
          invocation: { selection: 'A long sentence.' },
          settings: { preset: 'shorter' },
        });
        const prompt = h.fake.calls[0]!.prompt;
        expect(prompt.indexOf('Sign as the Acme team.')).toBeGreaterThan(-1);
        expect(prompt.indexOf('Sign as the Acme team.')).toBeLessThan(
          prompt.indexOf('Use British English.'),
        );
        const [run] = await handle.db.select().from(aiRuns).where(eq(aiRuns.id, result.runId));
        expect((run!.skillSnapshot as { layers: string[] }).layers).toEqual([
          'organization_instruction',
          'user_instruction',
        ]);
        // Activity says so.
        const detail = await h.app.inject({ method: 'GET', url: `/v1/ai/runs/${result.runId}` });
        expect(detail.json<{ promptLayers: string[] }>().promptLayers[0]).toBe(
          'organization_instruction',
        );
      } finally {
        await handle.db.delete(organizationSettings);
      }
    });

    it('leaves memories out of skills without config.memories', async () => {
      fill(memoriesLayer, ({ skill }) => (skill.config.memories ? 'MEMORIES-LAYER' : null));
      h.fake.on({}).reply({ text: 'Brief.' });
      await runSkill(h.ai.deps, requestContext(h), {
        skillKey: 'brief',
        surface: 'palette',
        invocation: { includeMail: false, includeCalendar: false },
      });
      const prompt = h.fake.calls[0]!.prompt;
      expect(prompt).toContain('Use British English.');
      expect(prompt).not.toContain('MEMORIES-LAYER');
    });
  });
}
