// SPDX-License-Identifier: AGPL-3.0-only

// Skill runs in Activity, on PGlite and Postgres: a summary, a draft reply (its draft commands
// linked to the thread), a chat turn and a daily brief from a scheduled automation each appear
// with their trigger and skill; a cancelled skill run is not reopened by a retry.
import {
  ActivityPage as ActivityPageSchema,
  type ActivityEntry,
  type AutomationTrigger,
} from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runBrief } from '../src/briefs/index.ts';
import { createRun, setRunState } from '../src/runs/index.ts';
import { askAi, configureSkills, runSkill } from '../src/skills/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  START,
  type Harness,
} from './helpers.ts';
import { createRule, getJson } from './run-helpers.ts';
import { fakeCalendar, recordingRunner, requestContext, seedMailbox } from './skills-helpers.ts';

const HOUR = 3_600_000;
const SCHEDULE = {
  kind: 'schedule',
  schedule: {
    pattern: { kind: 'daily', at: '08:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
    timeZone: 'system',
    missedRun: 'run_once',
  },
} as unknown as AutomationTrigger;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai Activity of skill runs (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let threadId: Id<'thr'>;
    let provider: Id<'aip'>;

    const activity = async () => {
      const response = await getJson(h.app, '/v1/ai/activity');
      expect(response.status).toBe(200);
      return ActivityPageSchema.parse(response.body);
    };
    const entry = (runs: ActivityEntry[], id: Id<'run'>) => {
      const found = runs.find((run) => run.id === id);
      expect(found).toBeDefined();
      return found!;
    };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle);
      provider = await h.addProvider('openai');
      const mail = await seedMailbox(h);
      const ids = await mail.store({
        providerMessageId: 'a1',
        subject: 'Contract renewal',
        text: 'Please sign the renewal by Thursday.',
        internalDate: new Date(START - 2 * HOUR),
      });
      threadId = await mail.threadOf(ids.get('a1')!);
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      await h.setAi(fakeAiSettings(provider));
      h.fake.reset();
      h.clock.now = START;
      configureSkills(h.ai.deps, { ...recordingRunner(h).services, calendar: fakeCalendar() });
    });

    it('shows summaries, drafts, chat turns and briefs with their trigger', async () => {
      h.fake.on().always({ text: 'Sign by Thursday.' });
      const ctx = requestContext(h);
      const summary = await runSkill(h.ai.deps, ctx, {
        skillKey: 'summarize',
        surface: 'thread',
        invocation: { threadId },
      });
      h.clock.now += 1_000;
      const draft = await runSkill(h.ai.deps, ctx, {
        skillKey: 'draft_reply',
        surface: 'thread',
        invocation: { threadId },
      });
      h.clock.now += 1_000;
      const chat = await askAi(h.ai.deps, ctx, {
        messages: [{ role: 'user', content: 'What is due?' }],
        threadId,
      });
      h.clock.now += 1_000;
      const ruleId = await createRule(handle, h.identity, 'Daily brief', SCHEDULE);
      const brief = await runBrief(h.ai.deps, ctx, { ruleId, lastSucceededRunStartedAt: null });

      const { runs } = await activity();
      expect(runs.map((run) => run.id)).toEqual([
        brief.skill.runId,
        chat.runId,
        draft.runId,
        summary.runId,
      ]);
      expect(entry(runs, summary.runId)).toMatchObject({
        skillKey: 'summarize',
        state: 'succeeded',
        trigger: { kind: 'user', ruleName: null },
        commands: [],
        threads: [{ id: threadId, subject: 'Contract renewal' }],
      });
      const draftEntry = entry(runs, draft.runId);
      expect(draftEntry).toMatchObject({
        skillKey: 'draft_reply',
        trigger: { kind: 'user', ruleName: null },
        threads: [{ id: threadId, subject: 'Contract renewal' }],
      });
      expect(draftEntry.commands.map((c) => [c.type, c.status, c.threadIds])).toEqual([
        ['mail.draft.create', 'applied', [threadId]],
        ['mail.draft.save', 'applied', [threadId]],
      ]);
      expect(entry(runs, chat.runId)).toMatchObject({
        skillKey: 'ask',
        trigger: { kind: 'user', ruleName: null },
        threads: [{ id: threadId }],
      });
      expect(entry(runs, brief.skill.runId)).toMatchObject({
        skillKey: 'brief',
        initiator: `automation:${ruleId}`,
        ruleId,
        state: 'succeeded',
        trigger: { kind: 'schedule', ruleName: 'Daily brief' },
      });
    });

    it('does not reopen a cancelled skill run on retry', async () => {
      const runId = newId('run');
      await createRun(
        handle.db,
        requestContext(h),
        { id: runId, initiator: 'user', skill: { key: 'summarize' } },
        new Date(h.clock.now),
      );
      await setRunState(handle.db, requestContext(h), runId, 'cancelled', new Date(h.clock.now));
      h.fake.on().always({ text: 'Summary.' });
      await expect(
        runSkill(h.ai.deps, requestContext(h), {
          skillKey: 'summarize',
          surface: 'thread',
          invocation: { threadId },
          runId,
        }),
      ).rejects.toMatchObject({ code: 'conflict', message: 'This run was cancelled' });
      expect(h.fake.callsOf()).toHaveLength(0);
    });
  });
}
