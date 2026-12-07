// SPDX-License-Identifier: AGPL-3.0-only

// Run lifecycle guarantees on PGlite and Postgres: one run per idempotency key under a race,
// commands after a run finished (never after a cancel), approval expiry (no decision, not listed,
// the sweep cancels), no waiting state without an open call, a cancel stopping a skill run before
// its draft or brief, and chat approvals kept in the approvals library.
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { tool } from 'ai';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runBrief } from '../src/briefs/index.ts';
import {
  APPROVALS_EXPIRE_JOB,
  createRun,
  decideApproval,
  expireApprovals,
  issueRunCommand,
  listPendingApprovals,
  loadRun,
  lockActiveRun,
  setRunState,
  waitForApproval,
  type RunScope,
} from '../src/runs/index.ts';
import { askAi, configureSkills, runSkill } from '../src/skills/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  START,
  type Harness,
} from './helpers.ts';
import { mailWithCommands } from './run-helpers.ts';
import { fakeCalendar, recordingRunner, requestContext, seedMailbox } from './skills-helpers.ts';

const HOUR = 3_600_000;

async function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai run guarantees (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    let threadId: Id<'thr'>;
    let scope: RunScope;
    const now = () => new Date(h.clock.now);
    const db = () => handle.db;
    const count = async (table: string, runId: Id<'run'>) =>
      Number(
        rows<{ n: string }>(
          await handle.db.execute(
            sql`select count(*) as n from ${sql.raw(table)} where run_id = ${runId}`,
          ),
        )[0]!.n,
      );

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle, { mail: mailWithCommands() });
      provider = await h.addProvider('openai');
      scope = { organizationId: h.identity.organizationId, userId: h.identity.userId };
      const mail = await seedMailbox(h);
      const ids = await mail.store({
        providerMessageId: 'r1',
        subject: 'Invoice',
        text: 'Please pay the invoice.',
        internalDate: new Date(START - 2 * HOUR),
      });
      threadId = await mail.threadOf(ids.get('r1')!);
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

    it('creates one run per idempotency key, even when two creates race', async () => {
      const key = `labeling:live:${newId('msg')}`;
      const [a, b] = await Promise.all([
        createRun(db(), scope, { initiator: 'labeling', idempotencyKey: key }, now()),
        createRun(db(), scope, { initiator: 'labeling', idempotencyKey: key }, now()),
      ]);
      expect(a.run.id).toBe(b.run.id);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      const stored = rows<{ n: string }>(
        await handle.db.execute(
          sql`select count(*) as n from ai.ai_runs where idempotency_key = ${key}`,
        ),
      );
      expect(Number(stored[0]!.n)).toBe(1);
      // Same rules as by id: another initiator is refused, a failed run reopens, a cancelled
      // one is refused.
      expect(
        await caught(createRun(db(), scope, { initiator: 'user', idempotencyKey: key }, now())),
      ).toMatchObject({ code: 'conflict', message: 'This run id is taken' });
      await setRunState(db(), scope, a.run.id, 'failed', now(), { errorCode: 'x' });
      const reopened = await createRun(
        db(),
        scope,
        { initiator: 'labeling', idempotencyKey: key },
        now(),
      );
      expect(reopened.run).toMatchObject({ id: a.run.id, state: 'running' });
      await setRunState(db(), scope, a.run.id, 'cancelled', now());
      expect(
        await caught(createRun(db(), scope, { initiator: 'labeling', idempotencyKey: key }, now())),
      ).toMatchObject({ name: 'RunInactiveError', code: 'conflict' });
    });

    it('issues after a finish only when asked, and never after a cancel', async () => {
      const host = h.ai.deps.api();
      const issue = (run: { id: Id<'run'> }, step: string, afterFinish: boolean) =>
        issueRunCommand(
          host,
          db(),
          { ...run, organizationId: scope.organizationId, userId: scope.userId, ruleId: null },
          {
            step,
            type: 'mail.thread.set_read',
            payload: { threadIds: [threadId], read: true },
            threadIds: [threadId],
            afterFinish,
            deployment: 'embedded',
          },
          now,
        );
      const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
      await setRunState(db(), scope, run.id, 'succeeded', now());
      expect(await caught(issue(run, 'a', false))).toMatchObject({ state: 'succeeded' });
      expect((await issue(run, 'b', true)).response.status).toBe('applied');

      const { run: stopped } = await createRun(db(), scope, { initiator: 'user' }, now());
      await setRunState(db(), scope, stopped.id, 'cancelled', now());
      expect(await caught(issue(stopped, 'c', true))).toMatchObject({ state: 'cancelled' });
      expect((await loadRun(db(), scope, stopped.id))!.commandIds).toEqual([]);

      // Stored work in a transaction is refused on a cancelled run too.
      expect(
        await caught(handle.db.transaction((tx) => lockActiveRun(tx, scope, stopped.id))),
      ).toMatchObject({ name: 'RunInactiveError' });
    });

    it('expires approvals: no decision, not listed, and the sweep cancels the run', async () => {
      const call = {
        callId: 'call-1',
        toolKey: 'archive_thread',
        input: { threadId },
        effect: 'write' as const,
        reason: 'policy' as const,
      };
      const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
      await waitForApproval(db(), scope, run.id, [call], now());
      const { run: fresh } = await createRun(db(), scope, { initiator: 'user' }, now());

      h.clock.now += 24 * HOUR;
      await waitForApproval(db(), scope, fresh.id, [call], now());
      expect((await listPendingApprovals(db(), scope, now())).map((a) => a.runId)).toEqual([
        fresh.id,
      ]);
      expect(
        await decideApproval(db(), scope, run.id, { callId: 'call-1', approve: true }, now()),
      ).toBeNull();
      expect(await expireApprovals(db(), now())).toEqual([run.id]);
      expect(await loadRun(db(), scope, run.id)).toMatchObject({
        state: 'cancelled',
        errorCode: 'approval_expired',
      });
      expect((await loadRun(db(), scope, fresh.id))!.state).toBe('waiting_for_approval');
      expect(Object.keys(h.ai.module.jobs ?? {})).toContain(APPROVALS_EXPIRE_JOB);
    });

    it('does not wait when every call it names is already decided', async () => {
      const call = {
        callId: 'call-1',
        toolKey: 'archive_thread',
        input: {},
        effect: 'write' as const,
        reason: 'policy' as const,
      };
      const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
      await waitForApproval(db(), scope, run.id, [call], now());
      await decideApproval(db(), scope, run.id, { callId: 'call-1', approve: true }, now());
      // A resumed agent reporting the same call again does not wait on it twice.
      const again = await waitForApproval(db(), scope, run.id, [call], now());
      expect(again!.state).toBe('running');
    });

    it('stops a draft reply cancelled between its answer and its draft', async () => {
      h.fake.on().always({ text: 'Paid, thanks.' });
      const runId = newId('run');
      const api = h.ai.deps.api();
      const runner = recordingRunner(h);
      configureSkills(h.ai.deps, {
        ...runner.services,
        // The draft's first id is derived right after the answer is stored: cancel there.
        deriveCommandId: async (organizationId, purpose, ...parts) => {
          if (parts.includes('draft:create')) {
            await setRunState(db(), scope, runId, 'cancelled', now());
          }
          return api.deriveCommandId(organizationId, purpose, ...parts);
        },
      });
      const error = await caught(
        runSkill(h.ai.deps, requestContext(h), {
          skillKey: 'draft_reply',
          surface: 'thread',
          invocation: { threadId },
          runId,
        }),
      );
      expect(error).toMatchObject({ name: 'RunInactiveError', state: 'cancelled' });
      expect(runner.calls).toEqual([]);
      const drafts = rows<{ n: string }>(
        await handle.db.execute(
          sql`select count(*) as n from mail.drafts where ai_run_id = ${runId}`,
        ),
      );
      expect(Number(drafts[0]!.n)).toBe(0);
      expect((await loadRun(db(), scope, runId))!.state).toBe('cancelled');
    });

    it('stores no answer, brief or notice for a brief cancelled while the model answers', async () => {
      const runId = newId('run');
      h.fake.on().always({ text: 'Brief.', delayMs: 200 });
      const pending = caught(runBrief(h.ai.deps, requestContext(h), { runId }));
      for (let i = 0; i < 50 && !(await loadRun(db(), scope, runId)); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await setRunState(db(), scope, runId, 'cancelled', now());
      expect(await pending).toMatchObject({ name: 'RunInactiveError', state: 'cancelled' });
      expect(await count('ai.ai_briefs', runId)).toBe(0);
      const notices = rows<{ n: string }>(
        await handle.db.execute(
          sql`select count(*) as n from public.notifications where data ->> 'kind' = 'ai_brief'`,
        ),
      );
      expect(Number(notices[0]!.n)).toBe(0);
      const run = await loadRun(db(), scope, runId);
      expect(run!.steps.some((step) => (step as { kind: string }).kind === 'output')).toBe(false);
    });

    it('keeps chat approvals in the approvals library', async () => {
      h.fake.on().reply({ toolCalls: [{ toolName: 'archive', input: { threadId } }] });
      const result = await askAi(h.ai.deps, requestContext(h), {
        messages: [{ role: 'user', content: 'Archive it' }],
        threadId,
        tools: {
          archive: tool({
            description: 'Archive a thread',
            inputSchema: z.object({ threadId: z.string() }),
            execute: () => Promise.resolve('archived'),
          }),
        },
        decide: () => 'ask',
        describeCall: () => ({ effect: 'write', reason: 'untrusted_other_thread' }),
      });
      expect(result.result.finish).toBe('approval');
      const approvalId = result.result.pending[0]!.approvalId;
      expect(await listPendingApprovals(db(), scope, now())).toEqual([
        {
          runId: result.runId,
          callId: approvalId,
          toolKey: 'archive',
          input: { threadId },
          effect: 'write',
          reason: 'untrusted_other_thread',
          expiresAt: new Date(h.clock.now + 24 * HOUR).toISOString(),
        },
      ]);
      expect((await loadRun(db(), scope, result.runId))!.state).toBe('waiting_for_approval');
      const decided = await decideApproval(
        db(),
        scope,
        result.runId,
        { callId: approvalId, approve: false },
        now(),
      );
      expect(decided).toMatchObject({ resumed: true, run: { state: 'running' } });
    });
  });
}
