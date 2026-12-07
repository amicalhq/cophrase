// SPDX-License-Identifier: AGPL-3.0-only

// The read-only Activity log on PGlite and Postgres: every command type a run can issue (app
// labels, labels, archive, snooze, mark read, star, reminder, draft) appears with its trigger,
// reason (rule, label results with `p` and threshold) and threads, with the provenance the issuer
// chose; commands found by origin or through an accepted proposal appear too; per-thread lists,
// filters and paging; and nobody sees another user's runs, even in the same organization.
import type { ActivityEntry, ActivityPage, ActivityRunDetail } from '@cophrase/contracts';
import {
  ActivityPage as ActivityPageSchema,
  ActivityRunDetail as DetailSchema,
} from '@cophrase/contracts';
import { changes, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { teachTarget } from '../src/activity/index.ts';
import {
  createRun,
  issueRunCommand,
  runProvenance,
  runRequestContext,
  setRunState,
  updateRun,
  type RunCommandHost,
  type RunRow,
  type RunScope,
} from '../src/runs/index.ts';
import { aiProposals } from '../src/schema.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  type Harness,
} from './helpers.ts';
import {
  colleague,
  createAppLabel,
  createRule,
  createTestMailbox,
  getJson,
  mailWithCommands,
  serverAs,
  type Mailbox,
  type SeededMessage,
} from './run-helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`ai Activity (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: Mailbox;
    let scope: RunScope;
    const now = () => new Date(h.clock.now);
    const db = () => handle.db;
    const host = (): RunCommandHost => h.ai.deps.api();

    const activity = async (query = ''): Promise<ActivityPage> => {
      const response = await getJson(h.app, `/v1/ai/activity${query}`);
      expect(response.status).toBe(200);
      return ActivityPageSchema.parse(response.body);
    };
    const entryOf = (page: ActivityPage, runId: Id<'run'>): ActivityEntry => {
      const entry = page.runs.find((run) => run.id === runId);
      expect(entry).toBeDefined();
      return entry!;
    };
    const actorsOf = async (commandId: Id<'cmd'>) =>
      [
        ...new Set(
          (
            await handle.db
              .select({ actor: changes.actor })
              .from(changes)
              .where(eq(changes.commandId, commandId))
          ).map((row) => row.actor),
        ),
      ].sort();
    const issue = (
      run: RunRow,
      step: string,
      type: string,
      payload: unknown,
      threadIds: Id<'thr'>[],
      mode?: 'run' | 'tool' | 'automation' | 'user',
    ) =>
      issueRunCommand(
        host(),
        db(),
        run,
        { step, type, payload, threadIds, mode, deployment: 'embedded' },
        now,
      );

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle, { mail: mailWithCommands() });
      const provider = await h.addProvider('openai');
      await h.setAi(fakeAiSettings(provider));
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
    });

    it('shows every command a run can issue with its trigger, reason and thread', async () => {
      const aiLabel = await createAppLabel(handle, h.identity, 'Receipts');
      const stepLabel = await createAppLabel(handle, h.identity, 'Follow up');
      const mail: Record<string, SeededMessage> = {};
      for (const name of [
        'labeled',
        'archive',
        'snooze',
        'read',
        'star',
        'label',
        'remind',
        'draft',
        'tool',
      ]) {
        mail[name] = await mailbox.seed(`About ${name}`);
      }
      const ruleId = await createRule(handle, h.identity, 'Tidy receipts');

      // A labeling pass on new mail: label results with p and threshold, one label applied.
      const { run: labeling } = await createRun(
        db(),
        scope,
        {
          initiator: 'labeling',
          tier: 'classify',
          inputRefs: [
            {
              messageId: mail.labeled!.messageId,
              threadId: mail.labeled!.threadId,
              mailboxId: mailbox.id,
              providerMessageId: mail.labeled!.providerMessageId,
            },
          ],
        },
        now(),
      );
      const below = newId('lbl');
      await updateRun(
        db(),
        scope,
        labeling.id,
        {
          labelResults: [
            {
              messageId: mail.labeled!.messageId,
              labelId: aiLabel,
              p: 0.86,
              threshold: 0.7,
              applied: true,
              status: 'ok',
            },
            {
              messageId: mail.labeled!.messageId,
              labelId: below,
              p: 0.2,
              threshold: 0.7,
              applied: false,
              status: 'below',
            },
          ],
        },
        now(),
      );
      const labeled = await issue(
        labeling,
        `labels:${mail.labeled!.messageId}`,
        'mail.message.set_app_labels',
        {
          runId: labeling.id,
          messages: [
            {
              messageId: mail.labeled!.messageId,
              add: [{ labelId: aiLabel, assignedBy: 'ai', confidence: 0.86 }],
            },
          ],
        },
        [mail.labeled!.threadId],
      );
      expect(labeled.response.status).toBe('applied');
      await setRunState(db(), scope, labeling.id, 'succeeded', now());

      // An automation on new mail running each configured step.
      const { run: automation } = await createRun(
        db(),
        scope,
        { initiator: `automation:${ruleId}` },
        now(),
      );
      const until = new Date(h.clock.now + 86_400_000).toISOString();
      const steps: [string, string, unknown, SeededMessage][] = [
        [
          'archive',
          'mail.thread.archive',
          { threadIds: [mail.archive!.threadId], archived: true },
          mail.archive!,
        ],
        [
          'snooze',
          'mail.thread.snooze',
          { threadIds: [mail.snooze!.threadId], until },
          mail.snooze!,
        ],
        [
          'read',
          'mail.thread.set_read',
          { threadIds: [mail.read!.threadId], read: true },
          mail.read!,
        ],
        [
          'star',
          'mail.thread.set_starred',
          { threadIds: [mail.star!.threadId], starred: true },
          mail.star!,
        ],
        [
          'label',
          'mail.thread.set_labels',
          { threadIds: [mail.label!.threadId], add: [stepLabel] },
          mail.label!,
        ],
        [
          'remind',
          'mail.thread.set_reminder',
          { threadId: mail.remind!.threadId, at: until, ifNoReply: true },
          mail.remind!,
        ],
        [
          'draft',
          'mail.draft.create',
          { id: newId('drf'), kind: 'reply', parentMessageId: mail.draft!.messageId },
          mail.draft!,
        ],
      ];
      const automationCommands = new Map<string, Id<'cmd'>>();
      for (const [step, type, payload, target] of steps) {
        const outcome = await issue(automation, step, type, payload, [target.threadId]);
        expect(outcome.response, `${type}: ${JSON.stringify(outcome.response)}`).toMatchObject({
          status: 'applied',
        });
        automationCommands.set(type, outcome.response.id);
      }
      await setRunState(db(), scope, automation.id, 'succeeded', now());

      // A chat run's model-chosen tool call.
      const { run: chat } = await createRun(
        db(),
        scope,
        { initiator: 'user', trigger: 'user', skill: { key: 'ask' } },
        now(),
      );
      const tool = await issue(
        chat,
        'call-1',
        'mail.thread.archive',
        { threadIds: [mail.tool!.threadId], archived: true },
        [mail.tool!.threadId],
        'tool',
      );
      await setRunState(db(), scope, chat.id, 'succeeded', now());

      const page = await activity();
      expect(page.runs.map((run) => run.id)).toEqual([chat.id, automation.id, labeling.id]);

      const labelingEntry = entryOf(page, labeling.id);
      expect(labelingEntry).toMatchObject({
        initiator: 'labeling',
        state: 'succeeded',
        trigger: { kind: 'labeling', ruleName: null },
        labelResults: [
          { labelId: aiLabel, p: 0.86, threshold: 0.7, applied: true, status: 'ok' },
          { labelId: below, p: 0.2, threshold: 0.7, applied: false, status: 'below' },
        ],
        commands: [
          {
            id: labeled.response.id,
            type: 'mail.message.set_app_labels',
            status: 'applied',
            threadIds: [mail.labeled!.threadId],
          },
        ],
        threads: [{ id: mail.labeled!.threadId, subject: 'About labeled' }],
      });

      const automationEntry = entryOf(page, automation.id);
      expect(automationEntry.trigger).toEqual({ kind: 'mail.received', ruleName: 'Tidy receipts' });
      expect(automationEntry.ruleId).toBe(ruleId);
      expect(automationEntry.commands.map((c) => [c.type, c.status, c.threadIds])).toEqual(
        steps.map(([, type, , target]) => [type, 'applied', [target.threadId]]),
      );
      expect(new Set(automationEntry.threads.map((t) => t.id))).toEqual(
        new Set(steps.map(([, , , target]) => target.threadId)),
      );

      const chatEntry = entryOf(page, chat.id);
      expect(chatEntry).toMatchObject({
        trigger: { kind: 'user', ruleName: null },
        skillKey: 'ask',
        commands: [
          { id: tool.response.id, type: 'mail.thread.archive', threadIds: [mail.tool!.threadId] },
        ],
        threads: [{ id: mail.tool!.threadId, subject: 'About tool' }],
      });

      // Provenance: the labeling pass and the tool as the run's system actor, automation steps
      // as the automation, under origin `run:` or `automation:` respectively.
      expect(await actorsOf(labeled.response.id)).toEqual([`system:${labeling.id}`]);
      expect(await actorsOf(tool.response.id)).toEqual([`system:${chat.id}`]);
      for (const id of automationCommands.values()) {
        expect(await actorsOf(id)).toEqual([`automation:${ruleId}`]);
      }

      // Per thread: only the runs that touched it.
      const perThread = await getJson(h.app, `/v1/ai/threads/${mail.snooze!.threadId}/activity`);
      expect(perThread.status).toBe(200);
      expect(ActivityPageSchema.parse(perThread.body).runs.map((r) => r.id)).toEqual([
        automation.id,
      ]);
      const labeledThread = ActivityPageSchema.parse(
        (await getJson(h.app, `/v1/ai/activity?threadId=${mail.labeled!.threadId}`)).body,
      );
      expect(labeledThread.runs.map((r) => r.id)).toEqual([labeling.id]);

      // The run detail: the same entry plus usage and tool calls.
      const detail = await getJson(h.app, `/v1/ai/runs/${automation.id}`);
      expect(detail.status).toBe(200);
      const parsed: ActivityRunDetail = DetailSchema.parse(detail.body);
      expect(parsed.commands).toEqual(automationEntry.commands);
      expect(parsed.usage).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0 });

      // What Teach needs: the label result of the caller's run for that message and label.
      expect(
        await teachTarget(db(), scope, { messageId: mail.labeled!.messageId, labelId: aiLabel }),
      ).toMatchObject({ runId: labeling.id, p: 0.86, threshold: 0.7, applied: true });
    });

    it('finds commands by origin and through accepted proposals, with threads from the change log', async () => {
      const seeded = await mailbox.seed('Proposal thread');
      const other = await mailbox.seed('Direct thread');
      const ruleId = await createRule(handle, h.identity, 'Suggest archive');
      const { run } = await createRun(
        db(),
        scope,
        { initiator: `automation:${ruleId}`, trigger: 'schedule' },
        now(),
      );
      await setRunState(db(), scope, run.id, 'succeeded', now());

      // Accepting a proposal runs the command as the user with the automation's origin.
      const proposalId = newId('prp');
      const accepted = await host().runCommand(
        {
          id: await host().deriveCommandId(scope.organizationId, 'proposal', proposalId),
          type: 'mail.thread.archive',
          payload: { threadIds: [seeded.threadId], archived: true },
        },
        runRequestContext(run, 'embedded'),
        runProvenance(run, 'user'),
      );
      expect(accepted.response.status).toBe('applied');
      await handle.db.insert(aiProposals).values({
        id: proposalId,
        organizationId: scope.organizationId,
        runId: run.id,
        ruleId,
        userId: scope.userId,
        action: {
          kind: 'command',
          commandType: 'mail.thread.archive',
          payload: { threadIds: [seeded.threadId], archived: true },
        },
        actionHash: 'hash',
        targetThreadId: seeded.threadId,
        state: 'accepted',
        expiresAt: new Date(h.clock.now + 7 * 86_400_000),
        decidedCommandId: accepted.response.id,
      });

      // A command issued under the run's origin without the run helper.
      const { run: chat } = await createRun(db(), scope, { initiator: 'user' }, now());
      const direct = await host().runCommand(
        {
          id: await host().deriveCommandId(scope.organizationId, 'run', chat.id, 'x'),
          type: 'mail.thread.set_read',
          payload: { threadIds: [other.threadId], read: true },
        },
        runRequestContext(chat, 'embedded'),
        runProvenance(chat, 'tool'),
      );
      expect(direct.response.status).toBe('applied');

      const page = await activity();
      expect(entryOf(page, run.id)).toMatchObject({
        trigger: { kind: 'schedule', ruleName: 'Suggest archive' },
        commands: [
          { id: accepted.response.id, type: 'mail.thread.archive', threadIds: [seeded.threadId] },
        ],
        threads: [{ id: seeded.threadId, subject: 'Proposal thread' }],
      });
      expect(await actorsOf(accepted.response.id)).toEqual([`user:${scope.userId}`]);
      expect(entryOf(page, chat.id)).toMatchObject({
        commands: [
          { id: direct.response.id, type: 'mail.thread.set_read', threadIds: [other.threadId] },
        ],
        threads: [{ id: other.threadId, subject: 'Direct thread' }],
      });
      const perThread = await getJson(h.app, `/v1/ai/threads/${seeded.threadId}/activity`);
      expect(ActivityPageSchema.parse(perThread.body).runs.map((r) => r.id)).toEqual([run.id]);
    });

    it('filters by rule and state and pages with a cursor', async () => {
      const ruleId = await createRule(handle, h.identity, 'Paged', { kind: 'manual' });
      const ids: Id<'run'>[] = [];
      for (let i = 0; i < 5; i += 1) {
        h.clock.now += 1_000;
        const { run } = await createRun(
          db(),
          scope,
          { initiator: i % 2 === 0 ? `automation:${ruleId}` : 'user' },
          now(),
        );
        if (i === 4) await setRunState(db(), scope, run.id, 'failed', now(), { errorCode: 'x' });
        ids.push(run.id);
      }
      const newestFirst = [...ids].reverse();
      const first = await activity('?limit=2');
      expect(first.runs.map((r) => r.id)).toEqual(newestFirst.slice(0, 2));
      const second = await activity(`?limit=2&cursor=${first.next}`);
      expect(second.runs.map((r) => r.id)).toEqual(newestFirst.slice(2, 4));
      const third = await activity(`?limit=2&cursor=${second.next}`);
      expect(third.runs.map((r) => r.id)).toEqual(newestFirst.slice(4));
      expect(third.next).toBeNull();

      const byRule = await activity(`?ruleId=${ruleId}`);
      expect(byRule.runs.map((r) => r.id)).toEqual([ids[4], ids[2], ids[0]]);
      expect(byRule.runs[0]!.trigger).toEqual({ kind: 'automation', ruleName: 'Paged' });
      expect((await activity('?state=failed')).runs.map((r) => r.id)).toEqual([ids[4]]);
      expect((await getJson(h.app, '/v1/ai/activity?cursor=nonsense')).status).toBe(400);
      expect((await getJson(h.app, '/v1/ai/activity?state=paused')).status).toBe(400);
    });

    it('pages runs that started at the same instant, at microsecond precision', async () => {
      const ids: Id<'run'>[] = [];
      for (let i = 0; i < 3; i += 1) {
        const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
        ids.push(run.id);
      }
      // Two more within one millisecond, apart only in microseconds.
      for (const micros of [123, 456]) {
        const { run } = await createRun(db(), scope, { initiator: 'user' }, now());
        const at = new Date(h.clock.now + 5).toISOString();
        await handle.db.execute(
          sql`update ai.ai_runs set started_at = ${at}::timestamptz + make_interval(secs => ${micros / 1_000_000}) where id = ${run.id}`,
        );
        ids.push(run.id);
      }
      const expected = [ids[4], ids[3], ...ids.slice(0, 3).sort().reverse()];
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: ActivityPage = await activity(`?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
        seen.push(...page.runs.map((r) => r.id));
        cursor = page.next;
      } while (cursor);
      expect(seen).toEqual(expected);
    });

    it('lists a thread from label results that carry its id, with no message lookup', async () => {
      const seeded = await mailbox.seed('Labelled only');
      const label = await createAppLabel(handle, h.identity);
      const { run } = await createRun(db(), scope, { initiator: 'labeling' }, now());
      await updateRun(
        db(),
        scope,
        run.id,
        {
          labelResults: [
            {
              messageId: seeded.messageId,
              threadId: seeded.threadId,
              labelId: label,
              p: 0.8,
              threshold: 0.7,
              applied: true,
              status: 'ok',
            },
          ],
        },
        now(),
      );
      const recorded = await handle.db.execute(
        sql`select thread_id from ai.ai_run_threads where run_id = ${run.id}`,
      );
      expect((recorded as { rows: unknown[] }).rows).toEqual([{ thread_id: seeded.threadId }]);
      // The message no longer names its thread: the thread still comes from the run's record.
      await handle.db.execute(
        sql`update mail.messages set thread_id = null where id = ${seeded.messageId}`,
      );
      const page = ActivityPageSchema.parse(
        (await getJson(h.app, `/v1/ai/threads/${seeded.threadId}/activity`)).body,
      );
      expect(page.runs.map((r) => r.id)).toEqual([run.id]);
      expect(page.runs[0]!.threads).toEqual([{ id: seeded.threadId, subject: 'Labelled only' }]);
    });

    it("never shows another user's runs, even in the same organization", async () => {
      const mine = await mailbox.seed('Mine');
      const label = await createAppLabel(handle, h.identity);
      const { run } = await createRun(
        db(),
        scope,
        {
          initiator: 'labeling',
          inputRefs: [
            { messageId: mine.messageId, threadId: mine.threadId, mailboxId: mailbox.id },
          ],
        },
        now(),
      );
      await updateRun(
        db(),
        scope,
        run.id,
        {
          labelResults: [
            {
              messageId: mine.messageId,
              labelId: label,
              p: 0.9,
              threshold: 0.7,
              applied: true,
              status: 'ok',
            },
          ],
        },
        now(),
      );
      await issue(
        run,
        'archive',
        'mail.thread.archive',
        { threadIds: [mine.threadId], archived: true },
        [mine.threadId],
      );

      const otherIdentity = await colleague(handle, h.identity);
      const otherScope = {
        organizationId: otherIdentity.organizationId,
        userId: otherIdentity.userId,
      };
      const theirMailbox = await createTestMailbox(handle, otherIdentity);
      const theirs = await theirMailbox.seed('Theirs');
      const { run: theirRun } = await createRun(
        db(),
        otherScope,
        {
          initiator: 'user',
          // A run that names someone else's thread still never shows its subject.
          inputRefs: [
            { threadId: theirs.threadId, mailboxId: theirMailbox.id },
            { threadId: mine.threadId, mailboxId: mailbox.id },
          ],
        },
        now(),
      );

      const colleagueServer = await serverAs(h, otherIdentity);
      try {
        const page = ActivityPageSchema.parse(
          (await colleagueServer.getJson('/v1/ai/activity')).body,
        );
        expect(page.runs.map((r) => r.id)).toEqual([theirRun.id]);
        expect(page.runs[0]!.threads).toEqual([{ id: theirs.threadId, subject: 'Theirs' }]);
        expect(page.runs[0]!.commands).toEqual([]);
        expect((await colleagueServer.getJson(`/v1/ai/runs/${run.id}`)).status).toBe(404);
        expect(
          (await colleagueServer.getJson(`/v1/ai/threads/${mine.threadId}/activity`)).status,
        ).toBe(404);
        expect(
          (await colleagueServer.getJson(`/v1/ai/activity?threadId=${mine.threadId}`)).status,
        ).toBe(404);
        expect((await colleagueServer.getJson(`/v1/ai/runs/${newId('run')}`)).status).toBe(404);
        expect((await colleagueServer.getJson('/v1/ai/runs/not-an-id')).status).toBe(404);
        expect(
          await teachTarget(db(), otherScope, {
            messageId: mine.messageId,
            labelId: label,
            runId: run.id,
          }),
        ).toBeNull();
      } finally {
        await colleagueServer.close();
      }

      // And the other way round.
      const page = await activity();
      expect(page.runs.map((r) => r.id)).toEqual([run.id]);
      expect((await getJson(h.app, `/v1/ai/runs/${theirRun.id}`)).status).toBe(404);
      expect((await getJson(h.app, `/v1/ai/threads/${theirs.threadId}/activity`)).status).toBe(404);
    });
  });
}
