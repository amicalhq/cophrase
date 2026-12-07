// SPDX-License-Identifier: AGPL-3.0-only

// Conditions that read the message body, through the real pipeline drain: a missing body is never
// a conclusive "does not contain". The body is read from the provider when a decision needs it,
// decisions that need it wait when it cannot be read, nothing runs twice, and a body that never
// comes ends in a visible outcome. Decisions that do not need it never wait.
import type { LabelDefinition } from '@cophrase/contracts';
import { MAIL_COMMANDS } from '@cophrase/contracts';
import { domainEvents, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { ProviderBody } from '@cophrase/mail-providers';
import { messageBodies, messageLabels, messages } from '@cophrase/mail/schema';
import { createJobRunner } from '@cophrase/server';
import { and, eq, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AI_PIPELINE_JOB } from '../src/ids.ts';
import { BODY_RETRY_DELAYS_MS, heal } from '../src/pipeline/index.ts';
import { aiRuns } from '../src/schema.ts';
import { answerAll } from '../src/testing/index.ts';
import { createAiDatabase, DRIVERS, type Harness } from './helpers.ts';
import { addMailbox, aiDefinition, createLabel, seed, type Mailbox } from './labeling-helpers.ts';
import {
  commandsOf,
  createAutomation,
  drain,
  emit,
  eventStates,
  hostOf,
  pipelineHarness,
  pipelineJobs,
  resetPipeline,
  runsOf,
} from './pipeline-helpers.ts';

const PHRASE = 'invoice overdue';
const LONG_BODY = `Hello there. Your ${PHRASE} notice is attached.`;
const SHORT_BODY = 'Hello there. Nothing else to report.';

const contains = (value: string, negated = false) => ({
  kind: 'bodyContains' as const,
  value,
  negated,
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`body conditions in the pipeline (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: Mailbox;
    /** Provider stand-in: what `fetchBody` does now, and how often it was called. */
    let provider: () => Promise<ProviderBody | null>;
    let fetches: Id<'msg'>[];

    const connectProvider = () => {
      h.ai.deps.options.fetchBody = async (request) => {
        fetches.push(request.messageId);
        return provider();
      };
    };
    const body = (text: string) => () => Promise.resolve({ html: null, text } as ProviderBody);
    const down = () => Promise.reject(new Error('provider down'));

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      ({ h } = await pipelineHarness(handle));
    });
    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetPipeline(handle);
      await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      h.fake.reset();
      h.clock.now = Date.now();
      mailbox = await addMailbox(handle, h.identity);
      fetches = [];
      provider = down;
      connectProvider();
    });

    const automation = (name: string, conditions: object[], step: object) =>
      createAutomation(h, {
        name,
        trigger: { kind: 'mail.received' },
        conditions,
        steps: [step],
        mode: 'auto',
      });
    const rulePair = async () => ({
      positive: await automation('Star overdue', [contains(PHRASE)], {
        kind: 'star',
        starred: true,
      }),
      negative: await automation('Archive the rest', [contains(PHRASE, true)], {
        kind: 'archive',
      }),
    });
    const newMail = async (snippet = 'Hello there') => {
      const message = await seed(handle, mailbox, h.clock.now, { snippet });
      await emit(h, mailbox, 'mail.received', message);
      return message;
    };
    const commandTypes = async (rule: Id<'rul'>) =>
      (await commandsOf(h, `automation:${rule}`)).map((command) => command.type);
    const nextRetry = (attempt: number) => {
      h.clock.now += BODY_RETRY_DELAYS_MS[attempt]! + 1;
    };
    const labelsOn = async (messageId: Id<'msg'>) =>
      handle.db
        .select({ labelId: messageLabels.labelId, assignedBy: messageLabels.assignedBy })
        .from(messageLabels)
        .where(
          and(eq(messageLabels.messageId, messageId), ne(messageLabels.assignedBy, 'provider')),
        );
    const storeBody = (messageId: Id<'msg'>, text: string) =>
      handle.db.insert(messageBodies).values({
        messageId,
        organizationId: mailbox.organizationId,
        mailboxId: mailbox.id,
        text,
        html: null,
        contentHash: newId('msg'),
      });
    const liveRun = (message: { messageId: Id<'msg'> }) =>
      eq(aiRuns.idempotencyKey, `labeling:live:${message.messageId}`);
    const labelingRun = async (message: { messageId: Id<'msg'> }) => {
      const [run] = await handle.db.select().from(aiRuns).where(liveRun(message));
      return run!.id;
    };
    const filterLabel = (name: string, match: object[]) =>
      createLabel(h.command, name, { kind: 'filter', match } as LabelDefinition);
    const runner = () =>
      createJobRunner({
        db: handle.db,
        jobs: { [AI_PIPELINE_JOB]: h.ai.module.jobs![AI_PIPELINE_JOB]! },
        runCommand: h.app.cophrase.runCommand,
        deriveCommandId: h.app.cophrase.deriveCommandId,
      });

    it('reads a missing body first: a match beyond the snippet runs, its negation does not', async () => {
      const { positive, negative } = await rulePair();
      provider = body(LONG_BODY);
      const message = await newMail();

      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 0, more: false });
      expect(await commandTypes(positive)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await commandTypes(negative)).toEqual([]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      // Read once however many conditions need it, and stored as opening the message would.
      expect(fetches).toEqual([message.messageId]);
      const stored = await handle.db
        .select({ text: messageBodies.text })
        .from(messageBodies)
        .where(eq(messageBodies.messageId, message.messageId));
      expect(stored).toEqual([{ text: LONG_BODY }]);
    });

    it('a phrase absent from the read body is a real "no": the negation runs', async () => {
      const { positive, negative } = await rulePair();
      provider = body(SHORT_BODY);
      await newMail();

      await drain(h, mailbox);
      expect(await commandTypes(positive)).toEqual([]);
      expect(await commandTypes(negative)).toEqual([MAIL_COMMANDS.archive]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
    });

    it('a failed read decides nothing: the event waits and the right rule runs once when the body comes', async () => {
      const { positive, negative } = await rulePair();
      await newMail();

      expect(await drain(h, mailbox)).toMatchObject({ done: 0, waiting: 1, more: false });
      expect(await commandTypes(positive)).toEqual([]);
      expect(await commandTypes(negative)).toEqual([]);
      expect(await eventStates(h, mailbox)).toEqual(['pending']);
      // One read per attempt, not one per condition.
      expect(fetches).toHaveLength(1);

      // Not due yet: nothing is read again.
      expect(await drain(h, mailbox)).toMatchObject({ waiting: 0, more: false });
      expect(fetches).toHaveLength(1);

      nextRetry(0);
      provider = body(LONG_BODY);
      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 0 });
      expect(await commandTypes(positive)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await commandTypes(negative)).toEqual([]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);

      // A repeated event finds the finished runs: nothing runs twice.
      await handle.db.update(domainEvents).set({ state: 'pending' });
      nextRetry(1);
      await drain(h, mailbox);
      expect(await commandTypes(positive)).toEqual([MAIL_COMMANDS.setStarred]);
    });

    it('survives a restart while waiting, and runs exactly once afterwards', async () => {
      const metadata = await automation(
        'Mark mail from Alice',
        [{ kind: 'from', match: { addresses: ['alice@example.com'], domains: [] } }],
        { kind: 'markRead' },
      );
      const { positive, negative } = await rulePair();
      await newMail();

      expect(await runner().drain()).toBe(1);
      expect(await commandTypes(metadata)).toEqual([MAIL_COMMANDS.setRead]);
      expect(await eventStates(h, mailbox)).toEqual(['pending']);
      // The drain left its successor at the retry time, not immediately.
      const queued = (await pipelineJobs(h)).filter((job) => job.status === 'queued');
      expect(queued).toHaveLength(1);
      expect(queued[0]!.runAt.getTime()).toBeGreaterThan(h.clock.now);

      // The server goes away; the event and the job remain in the database.
      await h.close();
      const clock = h.clock.now;
      ({ h } = await pipelineHarness(handle));
      h.clock.now = clock;
      provider = body(LONG_BODY);
      connectProvider();

      nextRetry(0);
      await handle.db.execute(sql`update public.jobs set run_at = now() where status = 'queued'`);
      expect(await runner().drain()).toBe(1);
      expect(await commandTypes(positive)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await commandTypes(negative)).toEqual([]);
      expect(await commandTypes(metadata)).toEqual([MAIL_COMMANDS.setRead]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      expect((await runsOf(h, positive)).map((run) => run.state)).toEqual(['succeeded']);
    });

    it('gives up after its bounded tries: nothing acts, Activity says why, the event settles', async () => {
      const { positive, negative } = await rulePair();
      const held = await filterLabel('Overdue', [contains(PHRASE)]);
      const message = await newMail();

      for (let attempt = 0; attempt < BODY_RETRY_DELAYS_MS.length; attempt += 1) {
        expect(await drain(h, mailbox)).toMatchObject({ waiting: 1 });
        expect(await eventStates(h, mailbox)).toEqual(['pending']);
        nextRetry(attempt);
      }
      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 0, more: false });
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      expect(fetches).toHaveLength(BODY_RETRY_DELAYS_MS.length + 1);

      expect(await commandTypes(positive)).toEqual([]);
      expect(await commandTypes(negative)).toEqual([]);
      for (const rule of [positive, negative]) {
        expect(await runsOf(h, rule)).toMatchObject([
          { state: 'failed', errorCode: 'body_unavailable' },
        ]);
      }
      const labelingRuns = await handle.db
        .select()
        .from(aiRuns)
        .where(eq(aiRuns.idempotencyKey, `labeling:live:${message.messageId}`));
      expect(labelingRuns).toMatchObject([{ state: 'failed', errorCode: 'body_unavailable' }]);
      expect((await labelsOn(message.messageId)).map((row) => row.labelId)).not.toContain(held);
    });

    it('does not read bodies or wait for mail metadata can decide', async () => {
      const metadata = await automation('Star invites', [{ kind: 'toMe', negated: false }], {
        kind: 'star',
        starred: true,
      });
      // Not from this sender, so the body cannot change the answer.
      const ruledOut = await automation(
        'Boss and overdue',
        [
          contains(PHRASE),
          { kind: 'from', match: { addresses: ['boss@example.com'], domains: [] } },
        ],
        { kind: 'archive' },
      );
      await newMail();

      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 0 });
      expect(fetches).toEqual([]);
      expect(await commandTypes(metadata)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await commandTypes(ruledOut)).toEqual([]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
    });

    it('takes a phrase found in the snippet as a match without reading the body', async () => {
      const { positive, negative } = await rulePair();
      await newMail(`Your ${PHRASE} notice`);

      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 0 });
      expect(fetches).toEqual([]);
      expect(await commandTypes(positive)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await commandTypes(negative)).toEqual([]);
    });

    it('lets metadata rules on the same message and later mail go ahead while one decision waits', async () => {
      const metadata = await automation(
        'Mark mail from Alice',
        [{ kind: 'from', match: { addresses: ['alice@example.com'], domains: [] } }],
        { kind: 'markRead' },
      );
      await rulePair();
      const first = await newMail();
      provider = () => (fetches.at(-1) === first.messageId ? down() : body(LONG_BODY)());
      const second = await newMail();

      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 1 });
      expect(await eventStates(h, mailbox)).toEqual(['pending', 'done']);
      expect(fetches).toEqual([first.messageId, second.messageId]);
      expect(await commandTypes(metadata)).toHaveLength(2);
    });

    it('holds filter labels and what reads them; applies them once when the body comes', async () => {
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const asked = await createLabel(h.command, 'Asked', aiDefinition('Is it asked?'));
      const overdue = await filterLabel('Overdue', [contains(PHRASE)]);
      const quiet = await filterLabel('Not overdue', [contains(PHRASE, true)]);
      const onLabel = await automation(
        'Star overdue',
        [{ kind: 'label', labelId: overdue, negated: false }],
        { kind: 'star', starred: true },
      );
      const offLabel = await automation(
        'Archive others',
        [{ kind: 'label', labelId: overdue, negated: true }],
        { kind: 'archive' },
      );
      const message = await newMail();

      expect(await drain(h, mailbox)).toMatchObject({ waiting: 1 });
      // The AI label takes the snippet and goes ahead; the filter labels are neither on nor off.
      expect(await labelsOn(message.messageId)).toEqual([
        expect.objectContaining({ labelId: asked, assignedBy: 'ai' }),
      ]);
      expect(await commandTypes(onLabel)).toEqual([]);
      expect(await commandTypes(offLabel)).toEqual([]);
      const calls = h.fake.callsOf('classify').length;
      expect(calls).toBe(1);

      nextRetry(0);
      provider = body(LONG_BODY);
      await drain(h, mailbox);
      const labelled = await labelsOn(message.messageId);
      expect(labelled).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ labelId: asked, assignedBy: 'ai' }),
          expect.objectContaining({ labelId: overdue, assignedBy: 'rule' }),
        ]),
      );
      expect(labelled.map((row) => row.labelId)).not.toContain(quiet);
      expect(await commandTypes(onLabel)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await commandTypes(offLabel)).toEqual([]);
      expect(h.fake.callsOf('classify')).toHaveLength(calls);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      const [run] = await handle.db
        .select()
        .from(aiRuns)
        .where(eq(aiRuns.idempotencyKey, `labeling:live:${message.messageId}`));
      expect(run).toMatchObject({ state: 'succeeded', errorCode: null });
    });

    it('runs a rule on a label an earlier waiting automation sets once the body comes', async () => {
      const urgent = await createLabel(h.command, 'Urgent', null);
      const setter = await automation('Tag overdue', [contains(PHRASE)], {
        kind: 'label',
        labelId: urgent,
      });
      const reader = await automation(
        'Star what is urgent',
        [{ kind: 'label', labelId: urgent, negated: false }],
        { kind: 'star', starred: true },
      );
      await newMail();

      await drain(h, mailbox);
      expect(await commandTypes(reader)).toEqual([]);
      expect((await runsOf(h, reader)).map((run) => run.state)).toEqual(['running']);

      nextRetry(0);
      provider = body(LONG_BODY);
      await drain(h, mailbox);
      expect(await commandTypes(setter)).toEqual([MAIL_COMMANDS.setLabels]);
      expect(await commandTypes(reader)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
    });

    it('applies a body filter label created while the message waits', async () => {
      await filterLabel('Overdue', [contains(PHRASE)]);
      // Something to apply at once, so the first attempt leaves a run open.
      await filterLabel('From Alice', [
        { kind: 'from', match: { addresses: ['alice@example.com'], domains: [] } },
      ]);
      const message = await newMail();
      await drain(h, mailbox);

      const created = await filterLabel('Notice', [contains('notice')]);
      nextRetry(0);
      provider = body(LONG_BODY);
      await drain(h, mailbox);

      expect((await labelsOn(message.messageId)).map((row) => row.labelId)).toContain(created);
      expect(await handle.db.select().from(aiRuns).where(liveRun(message))).toMatchObject([
        { state: 'succeeded', errorCode: null },
      ]);
    });

    it('applies labels decided on different attempts, each once', async () => {
      const overdue = await filterLabel('Overdue', [contains(PHRASE)]);
      const message = await newMail();
      await drain(h, mailbox);

      // A filter metadata decides while the body is still missing: applied on the second attempt.
      const fromAlice = await filterLabel('From Alice', [
        { kind: 'from', match: { addresses: ['alice@example.com'], domains: [] } },
      ]);
      nextRetry(0);
      expect(await drain(h, mailbox)).toMatchObject({ waiting: 1 });
      expect((await labelsOn(message.messageId)).map((row) => row.labelId)).toEqual([fromAlice]);

      // The rest on the third, under a command of their own.
      const notice = await filterLabel('Notice', [contains('notice')]);
      nextRetry(1);
      provider = body(LONG_BODY);
      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 0 });
      expect((await labelsOn(message.messageId)).map((row) => row.labelId).sort()).toEqual(
        [fromAlice, overdue, notice].sort(),
      );
      const statuses = (await commandsOf(h, `run:${await labelingRun(message)}`)).map(
        (command) => command.status,
      );
      expect(statuses).toEqual(['applied', 'applied']);
      expect(await handle.db.select().from(aiRuns).where(liveRun(message))).toMatchObject([
        { state: 'succeeded', errorCode: null },
      ]);
    });

    it('keeps a later label condition waiting behind an automation that may yet set the label', async () => {
      const urgent = await createLabel(h.command, 'Urgent', null);
      const setter = await automation('Tag overdue', [contains(PHRASE)], {
        kind: 'label',
        labelId: urgent,
      });
      const reader = await automation(
        'Archive what is not urgent',
        [{ kind: 'label', labelId: urgent, negated: true }],
        { kind: 'archive' },
      );
      await newMail();

      await drain(h, mailbox);
      expect(await commandTypes(reader)).toEqual([]);

      nextRetry(0);
      provider = body(LONG_BODY);
      await drain(h, mailbox);
      expect(await commandTypes(setter)).toEqual([MAIL_COMMANDS.setLabels]);
      expect(await commandTypes(reader)).toEqual([]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
    });

    it('a crash after a held label was applied replays it under the same command', async () => {
      const overdue = await filterLabel('Overdue', [contains(PHRASE)]);
      const decided = await filterLabel('From Alice', [
        { kind: 'from', match: { addresses: ['alice@example.com'], domains: [] } },
      ]);
      const rule = await automation(
        'Star overdue',
        [{ kind: 'label', labelId: overdue, negated: false }],
        { kind: 'star', starred: true },
      );
      const message = await newMail();
      await drain(h, mailbox);

      nextRetry(0);
      provider = body(LONG_BODY);
      const crash = new Error('crash after the label command');
      const host = hostOf(h, async (request, ctx, internal) => {
        const outcome = await h.app.cophrase.runCommand(request, ctx, internal);
        if (request.type === MAIL_COMMANDS.setAppLabels) throw crash;
        return outcome;
      });
      await expect(drain(h, mailbox, { host })).rejects.toBe(crash);
      expect(await eventStates(h, mailbox)).toEqual(['pending']);

      nextRetry(1);
      expect(await drain(h, mailbox)).toMatchObject({ done: 1, waiting: 0 });
      const labelCommands = (await commandsOf(h, `run:${await labelingRun(message)}`)).filter(
        (command) => command.type === MAIL_COMMANDS.setAppLabels,
      );
      expect(labelCommands.map((command) => command.status)).toEqual(['applied', 'applied']);
      expect((await labelsOn(message.messageId)).map((row) => row.labelId).sort()).toEqual(
        [decided, overdue].sort(),
      );
      expect(await commandTypes(rule)).toEqual([MAIL_COMMANDS.setStarred]);
    });

    it('ends the open runs of a message that went away while waiting', async () => {
      const { positive } = await rulePair();
      await filterLabel('Overdue', [contains(PHRASE)]);
      await createLabel(h.command, 'Asked', aiDefinition('Is it asked?'));
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      const message = await newMail();
      await drain(h, mailbox);
      await handle.db
        .update(messages)
        .set({ deletedAt: new Date(h.clock.now) })
        .where(eq(messages.id, message.messageId));

      nextRetry(0);
      expect(await drain(h, mailbox)).toMatchObject({ skipped: 1, waiting: 0 });
      expect(await eventStates(h, mailbox)).toEqual(['skipped']);
      expect((await runsOf(h, positive)).map((run) => run.state)).toEqual(['succeeded']);
      const [run] = await handle.db
        .select()
        .from(aiRuns)
        .where(eq(aiRuns.idempotencyKey, `labeling:live:${message.messageId}`));
      expect(run).toMatchObject({ state: 'succeeded' });
      expect(await commandTypes(positive)).toEqual([]);
    });

    it('wakes a waiting event when the body is stored by other means', async () => {
      const { positive } = await rulePair();
      const message = await newMail();
      expect(await runner().drain()).toBe(1);

      // Prefetch, or the user opening the message; the retry time is still far away.
      await storeBody(message.messageId, LONG_BODY);
      await heal(handle.db, new Date(h.clock.now));
      const queued = (await pipelineJobs(h)).filter((job) => job.status === 'queued');
      expect(queued).toHaveLength(1);
      expect(queued[0]!.runAt.getTime()).toBeLessThanOrEqual(Date.now());

      await drain(h, mailbox);
      expect(await commandTypes(positive)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      expect(fetches).toHaveLength(1);
    });

    it('new mail brings a drain queued for a retry forward', async () => {
      await rulePair();
      await newMail();
      expect(await runner().drain()).toBe(1);
      provider = body(SHORT_BODY);
      await newMail();
      const queued = (await pipelineJobs(h)).filter((job) => job.status === 'queued');
      expect(queued).toHaveLength(1);
      expect(queued[0]!.runAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it('without a way to read bodies, decisions wait for one to be stored', async () => {
      delete h.ai.deps.options.fetchBody;
      const { positive, negative } = await rulePair();
      const message = await newMail();

      expect(await drain(h, mailbox)).toMatchObject({ waiting: 1 });
      expect(await commandTypes(negative)).toEqual([]);

      await storeBody(message.messageId, LONG_BODY);
      nextRetry(0);
      await drain(h, mailbox);
      expect(await commandTypes(positive)).toEqual([MAIL_COMMANDS.setStarred]);
      expect(await commandTypes(negative)).toEqual([]);
    });
  });
}
