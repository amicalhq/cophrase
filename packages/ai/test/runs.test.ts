// SPDX-License-Identifier: AGPL-3.0-only

// The run lifecycle on PGlite and Postgres: insert-or-nothing creation scoped to the user, state
// transitions, model output committed in its own statement before any command, a crash between
// the answer and its commands resuming without a second model call (commands replay, none is
// rejected `idempotency_mismatch`), agent steps from `onStepFinish` and `AiRuntimeError.partial`,
// `waiting_for_approval` surviving a restart, usage linked to the run, and `ai.run.cancel`.
import type { CommandResponse } from '@cophrase/contracts';
import { commands, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { CommandRunner } from '@cophrase/server';
import { inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AiRuntimeError } from '../src/runtime/index.ts';
import {
  agentStepRecorder,
  commitModelOutput,
  createRun,
  decideApproval,
  issueRunCommand,
  listPendingApprovals,
  loadRun,
  modelOutputOnce,
  pendingApprovals,
  runCallContext,
  RunInactiveError,
  setRunState,
  stepsOf,
  updateRun,
  waitForApproval,
  type RunCommandHost,
  type RunScope,
} from '../src/runs/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  type Harness,
} from './helpers.ts';
import {
  colleague,
  createAppLabel,
  createTestMailbox,
  mailWithCommands,
  serverAs,
  type Mailbox,
} from './run-helpers.ts';

const Answer = z.object({
  labels: z.array(z.object({ id: z.string(), p: z.number() })),
  archive: z.boolean(),
});

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai runs (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: Mailbox;
    let provider: Id<'aip'>;
    let scope: RunScope;
    const now = () => new Date(h.clock.now);
    const db = () => handle.db;
    const host = (): RunCommandHost => h.ai.deps.api();

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle, { mail: mailWithCommands() });
      provider = await h.addProvider('openai');
      mailbox = await createTestMailbox(handle, h.identity);
      scope = { organizationId: h.identity.organizationId, userId: h.identity.userId };
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      h.fake.reset();
      h.ai.deps.adapters = h.fake.adapters();
      await h.setAi(fakeAiSettings(provider));
    });

    describe('creation', () => {
      it('creates once per id, scoped to the user, and refuses a taken id', async () => {
        const id = newId('run');
        const first = await createRun(
          db(),
          scope,
          { id, initiator: 'user', trigger: 'user', skill: { key: 'summarize', revision: 0 } },
          now(),
        );
        expect(first.created).toBe(true);
        expect(first.run).toMatchObject({ state: 'running', skillKey: 'summarize' });
        expect(stepsOf(first.run, 'trigger')).toEqual([
          { kind: 'trigger', trigger: 'user', at: now().toISOString() },
        ]);
        const again = await createRun(
          db(),
          scope,
          { id, initiator: 'user', trigger: 'user', skill: { key: 'summarize' } },
          now(),
        );
        expect(again).toMatchObject({ created: false, run: { id } });
        expect(again.run.steps).toHaveLength(1);

        // Another skill or initiator under the same id, or another user, is refused alike.
        const other = await colleague(handle, h.identity);
        for (const attempt of [
          () => createRun(db(), scope, { id, initiator: 'user', skill: { key: 'rewrite' } }, now()),
          () => createRun(db(), scope, { id, initiator: 'labeling' }, now()),
          () =>
            createRun(db(), other, { id, initiator: 'user', skill: { key: 'summarize' } }, now()),
        ]) {
          const error = await caught(attempt());
          expect(error).toMatchObject({ code: 'conflict', message: 'This run id is taken' });
        }
        expect(await loadRun(db(), other, id)).toBeUndefined();
      });

      it('takes the rule from an automation initiator', async () => {
        const ruleId = newId('rul');
        await handle.db.execute(sql`
          insert into ai.rules (id, organization_id, owner_type, owner_id, name, position, trigger, steps)
          values (${ruleId}, ${scope.organizationId}, 'user', ${scope.userId}, 'Archive', 0,
            '{"kind":"mail.received"}'::jsonb, '[{"kind":"archive"}]'::jsonb)`);
        const { run } = await createRun(db(), scope, { initiator: `automation:${ruleId}` }, now());
        expect(run.ruleId).toBe(ruleId);
      });
    });

    describe('states', () => {
      it('moves only along allowed transitions and never resurrects a cancelled run', async () => {
        const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
        expect(await setRunState(db(), scope, run.id, 'running', now())).toBeNull();
        const waiting = await setRunState(db(), scope, run.id, 'waiting_for_approval', now());
        expect(waiting).toMatchObject({ state: 'waiting_for_approval', finishedAt: null });
        expect(await setRunState(db(), scope, run.id, 'succeeded', now())).toBeNull();
        expect(await setRunState(db(), scope, run.id, 'running', now())).toMatchObject({
          state: 'running',
        });
        const cancelled = await setRunState(db(), scope, run.id, 'cancelled', now(), {
          errorCode: 'cancelled_by_user',
        });
        expect(cancelled).toMatchObject({ state: 'cancelled', errorCode: 'cancelled_by_user' });
        expect(cancelled!.finishedAt).not.toBeNull();
        for (const state of ['running', 'succeeded', 'failed'] as const) {
          expect(await setRunState(db(), scope, run.id, state, now())).toBeNull();
        }
        // A retry with the same id is refused (a conflict), and the run stays cancelled.
        expect(
          await caught(createRun(db(), scope, { id: run.id, initiator: 'user' }, now())),
        ).toMatchObject({ name: 'RunInactiveError', code: 'conflict', state: 'cancelled' });
        expect((await loadRun(db(), scope, run.id))!.state).toBe('cancelled');

        // A cancelled run commits no output and issues no command.
        expect(
          await caught(
            commitModelOutput(db(), scope, run.id, 'answer', { value: { ok: true } }, now()),
          ),
        ).toBeInstanceOf(RunInactiveError);
        let asked = 0;
        expect(
          await caught(
            modelOutputOnce(
              db(),
              scope,
              run.id,
              'answer',
              () => {
                asked += 1;
                return Promise.resolve({ value: 1 });
              },
              now,
            ),
          ),
        ).toBeInstanceOf(RunInactiveError);
        expect(asked).toBe(0);
        const seeded = await mailbox.seed();
        const issued = await caught(
          issueRunCommand(
            host(),
            db(),
            run,
            {
              step: 'archive',
              type: 'mail.thread.archive',
              payload: { threadIds: [seeded.threadId], archived: true },
              deployment: 'embedded',
            },
            now,
          ),
        );
        expect(issued).toMatchObject({ name: 'RunInactiveError', state: 'cancelled' });
        expect((await loadRun(db(), scope, run.id))!.commandIds).toEqual([]);
      });

      it('reopens a failed run on retry', async () => {
        const { run } = await createRun(db(), scope, { initiator: 'labeling' }, now());
        await setRunState(db(), scope, run.id, 'failed', now(), { errorCode: 'unreachable' });
        const retried = await createRun(db(), scope, { id: run.id, initiator: 'labeling' }, now());
        expect(retried.run).toMatchObject({ state: 'running', errorCode: null, finishedAt: null });
      });
    });

    describe('model output before commands', () => {
      it('commits the answer first, and a crash between commands resumes without asking again', async () => {
        const label = await createAppLabel(handle, h.identity);
        const seeded = await mailbox.seed();
        const runId = newId('run');
        h.fake.on().reply({
          text: JSON.stringify({ labels: [{ id: label, p: 0.91 }], archive: true }),
        });

        // What the first command sees: the answer is already committed in the run row.
        const answerCommittedAtFirstCommand: boolean[] = [];
        const watching = (inner: RunCommandHost, crashAt?: number): RunCommandHost => {
          let calls = 0;
          const runCommand: CommandRunner = async (request, ctx, internal) => {
            calls += 1;
            const run = await loadRun(db(), scope, runId);
            answerCommittedAtFirstCommand.push(
              run !== undefined && stepsOf(run, 'model').some((s) => s.key === 'answer'),
            );
            if (calls === crashAt) throw new Error('process killed');
            return inner.runCommand(request, ctx, internal);
          };
          return { runCommand, deriveCommandId: inner.deriveCommandId };
        };

        const process = async (via: RunCommandHost) => {
          const { run } = await createRun(
            db(),
            scope,
            {
              id: runId,
              initiator: 'labeling',
              trigger: 'mail.received',
              tier: 'fast',
              inputRefs: [
                {
                  messageId: seeded.messageId,
                  threadId: seeded.threadId,
                  mailboxId: mailbox.id,
                  providerMessageId: seeded.providerMessageId,
                },
              ],
            },
            now(),
          );
          const { value, fromStore } = await modelOutputOnce(
            db(),
            scope,
            run.id,
            'answer',
            () => h.runtime.structured(runCallContext(run), 'fast', Answer, { prompt: 'Label it' }),
            now,
          );
          const outcomes: { replayed: boolean; response: CommandResponse }[] = [];
          outcomes.push(
            await issueRunCommand(
              via,
              db(),
              run,
              {
                step: `labels:${seeded.messageId}`,
                type: 'mail.message.set_app_labels',
                payload: {
                  runId: run.id,
                  messages: [
                    {
                      messageId: seeded.messageId,
                      add: value.labels.map((l) => ({
                        labelId: l.id,
                        assignedBy: 'ai',
                        confidence: l.p,
                      })),
                    },
                  ],
                },
                threadIds: [seeded.threadId],
                deployment: 'embedded',
              },
              now,
            ),
          );
          if (value.archive) {
            outcomes.push(
              await issueRunCommand(
                via,
                db(),
                run,
                {
                  step: 'archive',
                  type: 'mail.thread.archive',
                  payload: { threadIds: [seeded.threadId], archived: true },
                  threadIds: [seeded.threadId],
                  deployment: 'embedded',
                },
                now,
              ),
            );
          }
          await setRunState(db(), scope, run.id, 'succeeded', now());
          return { fromStore, outcomes };
        };

        // Killed after the first command, before the second.
        const crash = await caught(process(watching(host(), 2)));
        expect(crash).toMatchObject({ message: 'process killed' });
        expect(answerCommittedAtFirstCommand[0]).toBe(true);
        expect(h.fake.callsOf()).toHaveLength(1);
        const afterCrash = await loadRun(db(), scope, runId);
        expect(afterCrash).toMatchObject({ state: 'running', providerId: provider });
        expect(afterCrash!.commandIds).toHaveLength(2);

        // The re-claimed run resumes from the stored answer.
        const resumed = await process(watching(host()));
        expect(resumed.fromStore).toBe(true);
        expect(h.fake.callsOf()).toHaveLength(1);
        expect(resumed.outcomes.map((o) => [o.replayed, o.response.status])).toEqual([
          [true, 'applied'],
          [false, 'applied'],
        ]);
        const final = await loadRun(db(), scope, runId);
        expect(final!.state).toBe('succeeded');
        const stored = await handle.db
          .select({ id: commands.id, status: commands.status, origin: commands.origin })
          .from(commands)
          .where(inArray(commands.id, final!.commandIds as Id<'cmd'>[]));
        expect(stored).toHaveLength(2);
        expect(stored.every((c) => c.status === 'applied' && c.origin === `run:${runId}`)).toBe(
          true,
        );
        expect(stepsOf(final!, 'command_result').map((s) => s.status)).toEqual([
          'applied',
          'applied',
        ]);

        // The model call is linked to the run.
        const usage = rows<{ run_id: string }>(
          await handle.db.execute(sql`select run_id from ai.ai_usage`),
        );
        expect(usage).toEqual([{ run_id: runId }]);
      });

      it('keeps the first answer when two commit under the same key', async () => {
        const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
        const first = await commitModelOutput(
          db(),
          scope,
          run.id,
          'answer',
          { value: { text: 'one', skip: undefined }, model: 'fake-fast', providerId: provider },
          now(),
        );
        expect(first).toEqual({ value: { text: 'one' }, committed: true });
        const second = await commitModelOutput(
          db(),
          scope,
          run.id,
          'answer',
          { value: { text: 'two' } },
          now(),
        );
        expect(second).toEqual({ value: { text: 'one' }, committed: false });
        const row = await loadRun(db(), scope, run.id);
        expect(stepsOf(row!, 'model')).toHaveLength(1);
        expect(row).toMatchObject({ model: 'fake-fast', providerId: provider });
      });
    });

    describe('steps', () => {
      it('records agent steps once from onStepFinish and the partial of a failure', async () => {
        const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
        const recorder = agentStepRecorder(db(), scope, run.id, now);
        const step = (n: number) => ({
          text: `step ${n}`,
          toolCalls: [{ toolCallId: `call-${n}`, toolName: 'get_thread', input: { n } }],
          toolResults: [{ toolCallId: `call-${n}`, toolName: 'get_thread', output: { ok: n } }],
        });
        await recorder.onStepFinish(step(0));
        await recorder.onStepFinish(step(1));
        const error = new AiRuntimeError('provider_unreachable');
        error.partial = { steps: [step(0), step(1), step(2)], readUntrusted: true };
        await recorder.recordPartial(error);
        await recorder.recordPartial(new Error('not a runtime error'));
        const row = await loadRun(db(), scope, run.id);
        expect(stepsOf(row!, 'agent_step').map((s) => [s.key, s.text])).toEqual([
          ['agent:0', 'step 0'],
          ['agent:1', 'step 1'],
          ['agent:2', 'step 2'],
        ]);
      });

      it('appends area steps, input refs and label results', async () => {
        const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
        const seeded = await mailbox.seed();
        const ref = {
          messageId: seeded.messageId,
          threadId: seeded.threadId,
          mailboxId: mailbox.id,
        };
        expect(
          await updateRun(
            db(),
            scope,
            run.id,
            {
              steps: [{ kind: 'output', key: 'out', text: 'Hello' }],
              addInputRefs: [ref],
              addLabelResults: [
                {
                  messageId: seeded.messageId,
                  labelId: newId('lbl'),
                  p: 0.4,
                  threshold: 0.7,
                  applied: false,
                  status: 'below',
                },
              ],
            },
            now(),
          ),
        ).toBe(true);
        await updateRun(
          db(),
          scope,
          run.id,
          { steps: [{ kind: 'output', key: 'out', text: 'Again' }], addInputRefs: [ref] },
          now(),
        );
        const row = await loadRun(db(), scope, run.id);
        expect(row!.steps).toEqual([{ kind: 'output', key: 'out', text: 'Hello' }]);
        expect(row!.inputRefs).toEqual([ref]);
        expect(row!.labelResults).toHaveLength(1);
        // Someone else's scope writes nothing.
        const other = await colleague(handle, h.identity);
        expect(await updateRun(db(), other, run.id, { model: 'x' }, now())).toBe(false);
      });
    });

    describe('waiting for approval', () => {
      it('persists pending calls across a restart and resumes when all are decided', async () => {
        const { run } = await createRun(
          db(),
          scope,
          { initiator: 'user', skill: { key: 'ask' } },
          now(),
        );
        const waiting = await waitForApproval(
          db(),
          scope,
          run.id,
          [
            {
              callId: 'call-1',
              toolKey: 'archive_thread',
              input: { threadId: 'thr_x' },
              effect: 'write',
              reason: 'untrusted_other_thread',
            },
            {
              callId: 'call-2',
              toolKey: 'send_draft',
              input: { draftId: 'drf_x' },
              effect: 'send',
              reason: 'send',
            },
          ],
          now(),
        );
        expect(waiting!.state).toBe('waiting_for_approval');

        // A fresh server on the same database (an app restart) still sees them.
        const restarted = await serverAs(h, h.identity);
        try {
          const approvals = await listPendingApprovals(restarted.app.cophrase.db, scope, now());
          expect(approvals).toEqual([
            expect.objectContaining({
              runId: run.id,
              callId: 'call-1',
              toolKey: 'archive_thread',
              effect: 'write',
              reason: 'untrusted_other_thread',
              expiresAt: new Date(h.clock.now + 24 * 3_600_000).toISOString(),
            }),
            expect.objectContaining({ runId: run.id, callId: 'call-2', reason: 'send' }),
          ]);
          const detail = await restarted.getJson(`/v1/ai/runs/${run.id}`);
          expect(detail.status).toBe(200);
          expect(detail.body).toMatchObject({
            state: 'waiting_for_approval',
            toolCalls: [
              { callId: 'call-1', outcome: 'pending' },
              { callId: 'call-2', outcome: 'pending' },
            ],
          });
        } finally {
          await restarted.close();
        }

        // Another user cannot see or answer them.
        const other = await colleague(handle, h.identity);
        expect(await listPendingApprovals(db(), other, now())).toEqual([]);
        expect(
          await decideApproval(db(), other, run.id, { callId: 'call-1', approve: true }, now()),
        ).toBeNull();

        const one = await decideApproval(
          db(),
          scope,
          run.id,
          { callId: 'call-1', approve: true },
          now(),
        );
        expect(one).toMatchObject({ resumed: false, run: { state: 'waiting_for_approval' } });
        expect(
          await decideApproval(db(), scope, run.id, { callId: 'call-1', approve: false }, now()),
        ).toBeNull();
        const two = await decideApproval(
          db(),
          scope,
          run.id,
          { callId: 'call-2', approve: false },
          now(),
        );
        expect(two).toMatchObject({ resumed: true, run: { state: 'running' } });
        expect(pendingApprovals(two!.run)).toEqual([]);
        const detail = await h.app.inject({ method: 'GET', url: `/v1/ai/runs/${run.id}` });
        expect(detail.json()).toMatchObject({
          state: 'running',
          toolCalls: [
            { callId: 'call-1', toolKey: 'archive_thread', outcome: 'approved' },
            { callId: 'call-2', toolKey: 'send_draft', outcome: 'denied' },
          ],
        });
      });
    });

    describe('ai.run.cancel', () => {
      it("cancels the caller's run and answers not_found for anyone else's", async () => {
        const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
        const other = await colleague(handle, h.identity);
        const theirs = await serverAs(h, other);
        try {
          const refused = await theirs.app.inject({
            method: 'POST',
            url: '/v1/commands',
            payload: { id: newId('cmd'), type: 'ai.run.cancel', payload: { runId: run.id } },
          });
          expect(refused.json()).toMatchObject({
            status: 'rejected',
            error: { code: 'not_found' },
          });
          const unknown = await theirs.app.inject({
            method: 'POST',
            url: '/v1/commands',
            payload: { id: newId('cmd'), type: 'ai.run.cancel', payload: { runId: newId('run') } },
          });
          expect(unknown.json()).toMatchObject({ error: { code: 'not_found' } });
        } finally {
          await theirs.close();
        }
        expect((await loadRun(db(), scope, run.id))!.state).toBe('running');
        expect(await h.command('ai.run.cancel', { runId: run.id })).toMatchObject({
          status: 'applied',
          result: { state: 'cancelled' },
        });
        expect(await h.command('ai.run.cancel', { runId: run.id })).toMatchObject({
          status: 'applied',
          result: { state: 'cancelled' },
        });
      });
    });
  });
}
