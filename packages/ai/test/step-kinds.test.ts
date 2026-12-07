// SPDX-License-Identifier: AGPL-3.0-only

// The automation step-kind registry: one entry per step kind, `checkDefinition` (exported) calling
// each kind's `validate`, planning through the registry (`no_thread` for kinds that need a
// thread), and a kind's own `step` action planned, committed and run through the registry by
// `executeAutomation`, without plan or execute knowing the kind. On PGlite and Postgres.
import type { AutomationStep, AutomationTrigger } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import { ServerError } from '@cophrase/server';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  checkDefinition,
  executeAutomation,
  planStep,
  runnerOf,
  STEP_KINDS,
  storedPlan,
  validationMemo,
  type StepKind,
  type StepPlanning,
} from '../src/automations/index.ts';
import { loadRun } from '../src/runs/index.ts';
import { rules } from '../src/schema.ts';
import { eq } from 'drizzle-orm';
import { createAiDatabase, DRIVERS, type Harness } from './helpers.ts';
import { addMailbox, createLabel, seed } from './labeling-helpers.ts';
import {
  commandsOf,
  createAutomation,
  hostOf,
  pipelineHarness,
  resetPipeline,
  ruleRow,
} from './pipeline-helpers.ts';

const ALL_KINDS = [
  'archive',
  'label',
  'markRead',
  'notify',
  'runSkill',
  'setReminder',
  'snooze',
  'star',
  'webhook',
];

const planning = (overrides: Partial<StepPlanning> = {}): StepPlanning => ({
  db: undefined as never,
  ruleId: newId('rul'),
  ownerId: newId('usr'),
  organizationId: newId('org'),
  index: 0,
  mode: 'auto',
  thread: null,
  facts: null,
  now: new Date('2026-11-05T12:00:00Z'),
  zone: 'UTC',
  ...overrides,
});

describe('step-kind registry', () => {
  it('treats a kind this build does not know as unsupported, never throwing', async () => {
    const mystery = { kind: 'mystery' } as unknown as AutomationStep;
    expect(await planStep(mystery, planning({ index: 2, thread: newId('thr') }))).toEqual({
      index: 2,
      kind: 'skip',
      step: 'mystery',
      reason: 'unsupported',
    });
    expect(runnerOf({ index: 0, kind: 'step', step: 'mystery' as never, data: {} })).toBeNull();
  });

  it('memoizes a definition check’s shared reads per key', async () => {
    const memo = validationMemo();
    let loads = 0;
    const load = () => {
      loads += 1;
      return Promise.resolve(['mbx_a']);
    };
    expect(await memo('readableMailboxes', load)).toEqual(['mbx_a']);
    expect(await memo('readableMailboxes', load)).toEqual(['mbx_a']);
    expect(await memo('other', load)).toEqual(['mbx_a']);
    expect(loads).toBe(2);
    // A new check starts empty.
    await validationMemo()('readableMailboxes', load);
    expect(loads).toBe(3);
  });

  it('has one entry per step kind of the contract', () => {
    expect(Object.keys(STEP_KINDS).sort()).toEqual(ALL_KINDS);
    for (const kind of Object.values(STEP_KINDS)) {
      expect(kind.plan).toBeTypeOf('function');
      expect(kind.needsThread).toBeTypeOf('function');
    }
  });

  it('skips thread steps without a thread, plans a brief without one', async () => {
    for (const step of [
      { kind: 'archive' },
      { kind: 'label', labelId: newId('lbl') },
      { kind: 'notify' },
      { kind: 'runSkill', skillKey: 'draft_reply', settings: {}, delivery: 'thread' },
    ] as AutomationStep[]) {
      expect(await planStep(step, planning({ index: 3 }))).toEqual({
        index: 3,
        kind: 'skip',
        step: step.kind,
        reason: 'no_thread',
      });
    }
    expect(
      await planStep(
        {
          kind: 'runSkill',
          skillKey: 'brief',
          settings: { includeMail: true, includeCalendar: false },
          delivery: 'briefs',
        },
        planning(),
      ),
    ).toMatchObject({ kind: 'skill', skillKey: 'brief', threadId: null, delivery: 'briefs' });
  });

  it('plans mail steps as commands on the thread', async () => {
    const thread = newId('thr');
    const at = planning({ thread, index: 1 });
    expect(await planStep({ kind: 'snooze', forMinutes: 30 }, at)).toEqual({
      index: 1,
      kind: 'command',
      commandType: 'mail.thread.snooze',
      payload: { threadIds: [thread], until: '2026-11-05T12:30:00.000Z' },
      threadId: thread,
    });
    expect(await planStep({ kind: 'star', starred: true }, at)).toMatchObject({
      kind: 'command',
      payload: { threadIds: [thread], starred: true },
    });
  });

  it('plans a webhook step as its own step action (endpoint and content setting only)', async () => {
    const endpointId = newId('awh');
    expect(
      await planStep({ kind: 'webhook', endpointId, includeContent: true }, planning()),
    ).toEqual({
      index: 0,
      kind: 'step',
      step: 'webhook',
      data: { endpointId, includeContent: true },
    });
  });

  it('runs skill and step actions through their kind, commands and notifications in execute', () => {
    expect(
      runnerOf({
        index: 0,
        kind: 'skill',
        skillKey: 'brief',
        settings: {},
        delivery: 'briefs',
        threadId: null,
      }),
    ).toBe(STEP_KINDS.runSkill.run);
    expect(runnerOf({ index: 0, kind: 'step', step: 'webhook', data: {} })).toBe(
      STEP_KINDS.webhook.run ?? null,
    );
    expect(
      runnerOf({
        index: 0,
        kind: 'command',
        commandType: 'mail.thread.archive',
        payload: {},
        threadId: newId('thr'),
      }),
    ).toBeNull();
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`step kinds and checkDefinition (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let ctx: RequestContext;
    const original = STEP_KINDS.webhook;
    const registry = STEP_KINDS as unknown as Record<string, StepKind<never>>;

    const check = (trigger: AutomationTrigger, steps: AutomationStep[]) =>
      handle.db.transaction((tx) =>
        checkDefinition(tx, ctx, trigger, steps, new Date(h.clock.now)),
      );
    const refusal = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ServerError);
      const server = error as ServerError;
      return { code: server.code, details: server.details };
    };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      ({ h } = await pipelineHarness(handle));
      ctx = {
        deployment: 'remote',
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        actor: `user:${h.identity.userId}`,
        authMethod: 'local',
        role: 'owner',
      };
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetPipeline(handle);
      await handle.db.execute(sql`delete from public.notifications`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      h.fake.reset();
    });
    afterEach(() => {
      registry.webhook = original as never;
    });

    it('checks each step through its kind', async () => {
      const mailbox = await addMailbox(handle, h.identity);
      expect(mailbox).toBeTruthy();
      const own = await createLabel(h.command, 'Own', null);
      await check({ kind: 'mail.received' }, [
        { kind: 'label', labelId: own },
        { kind: 'archive' },
        { kind: 'runSkill', skillKey: 'draft_reply', settings: {}, delivery: 'thread' },
      ]);
      expect(
        await refusal(check({ kind: 'mail.received' }, [{ kind: 'label', labelId: newId('lbl') }])),
      ).toMatchObject({ code: 'not_found' });
      expect(
        await refusal(
          check({ kind: 'manual' }, [
            { kind: 'runSkill', skillKey: 'summarize', settings: {}, delivery: 'notification' },
          ]),
        ),
      ).toMatchObject({ code: 'bad_request', details: { skillKey: 'summarize' } });
      expect(
        await refusal(
          check(
            {
              kind: 'schedule',
              schedule: {
                pattern: { kind: 'daily', at: '08:00', days: ['mon'] },
                timeZone: 'system',
                missedRun: 'skip',
              },
            },
            [{ kind: 'runSkill', skillKey: 'draft_reply', settings: {}, delivery: 'thread' }],
          ),
        ),
      ).toMatchObject({ code: 'bad_request', details: { skillKey: 'draft_reply' } });
      expect(
        await refusal(
          check({ kind: 'manual' }, [
            { kind: 'webhook', endpointId: newId('awh'), includeContent: false },
          ]),
        ),
      ).toMatchObject({ code: 'not_found' });
      // Through the command too.
      const response = await h.command('ai.automation.create', {
        id: newId('rul'),
        name: 'Hook',
        trigger: { kind: 'manual' },
        steps: [{ kind: 'webhook', endpointId: newId('awh') }],
        mode: 'auto',
      });
      expect(response).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
    });

    it('passes each step its index and the trigger', async () => {
      const seen: { index: number; trigger: string }[] = [];
      registry.webhook = {
        ...original,
        validate: (_step: unknown, input: { index: number; trigger: AutomationTrigger }) => {
          seen.push({ index: input.index, trigger: input.trigger.kind });
        },
      };
      await check({ kind: 'manual' }, [
        { kind: 'archive' },
        { kind: 'webhook', endpointId: newId('awh'), includeContent: false },
      ]);
      expect(seen).toEqual([{ index: 1, trigger: 'manual' }]);
    });

    it("plans, commits and runs a kind's own step action through the registry", async () => {
      const ran: { index: number; data: Record<string, unknown>; runId: Id<'run'> }[] = [];
      registry.webhook = {
        needsThread: () => false,
        validate: () => {},
        plan: (step: { endpointId: string }, input: StepPlanning) => ({
          index: input.index,
          kind: 'step',
          step: 'webhook',
          data: { endpointId: step.endpointId, thread: input.thread },
        }),
        run: (
          action: { kind: string; index: number; data?: Record<string, unknown> },
          input: { run: { id: Id<'run'> } },
        ) => {
          ran.push({ index: action.index, data: action.data!, runId: input.run.id });
          return Promise.resolve({ kind: 'ok' });
        },
      } as never;
      const endpointId = newId('awh');
      const mailbox = await addMailbox(handle, h.identity);
      const message = await seed(handle, mailbox, h.clock.now);
      const ruleId = await createAutomation(h, {
        name: 'Hook',
        trigger: { kind: 'manual' },
        steps: [{ kind: 'markRead' }, { kind: 'webhook', endpointId }],
        mode: 'auto',
      });
      const rule = await ruleRow(h, ruleId);
      const commandId = newId('cmd');
      const outcome = await executeAutomation(
        h.ai.deps,
        rule,
        { kind: 'manual', commandId, threadId: message.threadId },
        { host: hostOf(h) },
      );
      expect(outcome).toMatchObject({ status: 'done', matched: true, errorCode: null });
      const runId = (outcome as { runId: Id<'run'> }).runId;
      expect(ran).toEqual([{ index: 1, data: { endpointId, thread: message.threadId }, runId }]);
      const run = await loadRun(handle.db, h.identity, runId);
      expect(storedPlan(run!)?.actions.map((a) => a.kind)).toEqual(['command', 'step']);
      // A repeated execution finds the run succeeded and runs nothing again.
      await executeAutomation(
        h.ai.deps,
        rule,
        { kind: 'manual', commandId, threadId: message.threadId },
        { host: hostOf(h) },
      );
      expect(ran).toHaveLength(1);
    });

    it('fails a step action whose kind has no runner, and still runs the others', async () => {
      registry.webhook = {
        needsThread: () => false,
        validate: () => {},
        plan: (_step: unknown, input: StepPlanning) => ({
          index: input.index,
          kind: 'step',
          step: 'webhook',
          data: {},
        }),
      } as never;
      const mailbox = await addMailbox(handle, h.identity);
      const message = await seed(handle, mailbox, h.clock.now);
      const ruleId = await createAutomation(h, {
        name: 'Hook',
        trigger: { kind: 'manual' },
        steps: [{ kind: 'webhook', endpointId: newId('awh') }, { kind: 'markRead' }],
        mode: 'auto',
      });
      const outcome = await executeAutomation(
        h.ai.deps,
        await ruleRow(h, ruleId),
        { kind: 'manual', commandId: newId('cmd'), threadId: message.threadId },
        { host: hostOf(h) },
      );
      expect(outcome).toMatchObject({ status: 'done', errorCode: 'unsupported_step' });
      const issued = await commandsOf(h, `automation:${ruleId}`);
      expect(issued.map((c) => [c.type, c.status])).toEqual([['mail.thread.set_read', 'applied']]);
    });

    it('skips a stored step of an unknown kind and runs the others', async () => {
      const mailbox = await addMailbox(handle, h.identity);
      const message = await seed(handle, mailbox, h.clock.now);
      const ruleId = await createAutomation(h, {
        name: 'Unknown kind',
        trigger: { kind: 'manual' },
        steps: [{ kind: 'markRead' }],
        mode: 'auto',
      });
      // A definition with a kind this build does not know.
      await handle.db
        .update(rules)
        .set({ steps: [{ kind: 'mystery' }, { kind: 'markRead' }] as never })
        .where(eq(rules.id, ruleId));
      const outcome = await executeAutomation(
        h.ai.deps,
        await ruleRow(h, ruleId),
        { kind: 'manual', commandId: newId('cmd'), threadId: message.threadId },
        { host: hostOf(h) },
      );
      expect(outcome).toMatchObject({ status: 'done', errorCode: null });
      const run = await loadRun(handle.db, h.identity, (outcome as { runId: Id<'run'> }).runId);
      expect(storedPlan(run!)?.actions.map((a) => a.kind)).toEqual(['skip', 'command']);
      const issued = await commandsOf(h, `automation:${ruleId}`);
      expect(issued.map((c) => c.type)).toEqual(['mail.thread.set_read']);
      // Saving it again is refused.
      expect(
        await refusal(
          check({ kind: 'manual' }, [{ kind: 'mystery' } as unknown as AutomationStep]),
        ),
      ).toMatchObject({ code: 'bad_request', details: { problem: 'unsupported' } });
    });

    it('checks several provider label steps with one mailbox read', async () => {
      const mailbox = await addMailbox(handle, h.identity);
      const [a, b] = await handle.db
        .execute(
          sql`select id from mail.labels where mailbox_id = ${mailbox.id} and source = 'provider' limit 2`,
        )
        .then((r) => (r as { rows: { id: Id<'lbl'> }[] }).rows.map((row) => row.id));
      expect(a && b).toBeTruthy();
      await check({ kind: 'mail.received' }, [
        { kind: 'label', labelId: a! },
        { kind: 'label', labelId: b! },
      ]);
    });
  });
}
