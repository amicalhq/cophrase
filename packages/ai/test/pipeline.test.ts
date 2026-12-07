// SPDX-License-Identifier: AGPL-3.0-only

// The pipeline drain and automations against the fake provider, on PGlite and Postgres: order per
// email (filter labels, one classify call, automations in creation order, labels visible to later
// automations), actions raising no events, auto vs suggest, crash safety (a crash after the
// committed answer and between commands resumes with no second model call and no
// idempotency_mismatch), two drains racing, backlog skipped, deferral while paused and the 3-day
// skip on resume, the hourly cap, and the follow-up nudge (incl. mail sent from the app).
import { MAIL_COMMANDS, type CommandResponse } from '@cophrase/contracts';
import { domainEvents, jobs, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { afterMessagesStored, upsertMessages } from '@cophrase/mail';
import { threadStates } from '@cophrase/mail/schema';
import type { CommandRunner } from '@cophrase/server';
import { createJobRunner } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiDomainEventSink } from '../src/domain-events.ts';
import { AI_PIPELINE_JOB } from '../src/ids.ts';
import { claimEvents, BACKLOG_MAX_PENDING } from '../src/pipeline/index.ts';
import { presetPayload } from '../src/automations/index.ts';
import { aiRuns, aiState } from '../src/schema.ts';
import { answerAll } from '../src/testing/index.ts';
import { createAiDatabase, DRIVERS, rows, type Harness } from './helpers.ts';
import {
  addMailbox,
  aiDefinition,
  answerByName,
  createLabel,
  seed,
  type Mailbox,
} from './labeling-helpers.ts';
import {
  changeActors,
  commandsOf,
  createAutomation,
  drain,
  emit,
  eventStates,
  hostOf,
  pipelineHarness,
  pipelineJobs,
  proposalsOf,
  resetPipeline,
  ruleRow,
  runsOf,
} from './pipeline-helpers.ts';

const DAY = 86_400_000;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`pipeline and automations (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: Mailbox;
    const label = (name: string, definition = aiDefinition(`Is it ${name}?`)) =>
      createLabel(h.command, name, definition);
    const plain = (name: string) => createLabel(h.command, name, null);
    const classifyCalls = () => h.fake.callsOf('classify').length;
    const user = () => `user:${h.identity.userId}`;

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
      await handle.db.execute(sql`delete from ai.ai_state`);
      await handle.db.execute(sql`delete from public.notifications`);
      await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      h.fake.reset();
      h.clock.now = Date.now();
      mailbox = await addMailbox(handle, h.identity);
    });

    it('labels first, then runs automations in creation order with earlier labels visible, raising no events', async () => {
      const newsletters = await label('Newsletters');
      const reviewed = await plain('Reviewed');
      const first = await createAutomation(h, {
        name: 'Tag newsletters',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'label', labelId: newsletters, negated: false }],
        steps: [{ kind: 'label', labelId: reviewed }],
        mode: 'auto',
      });
      const second = await createAutomation(h, {
        name: 'Archive reviewed',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'label', labelId: reviewed, negated: false }],
        steps: [{ kind: 'archive' }, { kind: 'markRead' }],
        mode: 'auto',
      });
      // A sent-mail automation does not run on received mail.
      const sentOnly = await createAutomation(h, {
        name: 'Sent',
        trigger: { kind: 'mail.sent' },
        steps: [{ kind: 'star', starred: true }],
        mode: 'auto',
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ Newsletters: 0.95 }) });
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);

      const result = await drain(h, mailbox);
      expect(result).toMatchObject({ done: 1, deferred: false, more: false });
      expect(classifyCalls()).toBe(1);
      const firstCommands = await commandsOf(h, `automation:${first}`);
      expect(firstCommands.map((c) => [c.type, c.status])).toEqual([
        [MAIL_COMMANDS.setLabels, 'applied'],
      ]);
      const secondCommands = await commandsOf(h, `automation:${second}`);
      expect(secondCommands.map((c) => [c.type, c.status])).toEqual([
        [MAIL_COMMANDS.archive, 'applied'],
        [MAIL_COMMANDS.setRead, 'applied'],
      ]);
      expect(firstCommands[0]!.createdAt.getTime()).toBeLessThanOrEqual(
        secondCommands[0]!.createdAt.getTime(),
      );
      expect((secondCommands[0]!.result as { result: { affected: number } }).result.affected).toBe(
        1,
      );
      // Auto actions: origin and change actor are the automation; the command is the user's.
      expect(secondCommands[0]!.actor).toBe(user());
      expect(await changeActors(h, secondCommands[0]!.id)).toEqual([`automation:${second}`]);
      expect(await commandsOf(h, `automation:${sentOnly}`)).toHaveLength(0);
      // Actions raised no new events: only the one written by ingest, now done.
      expect(await eventStates(h, mailbox)).toEqual(['done']);
      // Activity: the run lists its commands and thread.
      const [run] = await runsOf(h, second);
      expect(run).toMatchObject({ state: 'succeeded', initiator: `automation:${second}` });
      expect(run!.commandIds).toHaveLength(2);
    });

    it('suggest mode proposes every action once per thread and changes nothing until accepted', async () => {
      const receipts = await label('Receipts');
      const rule = await createAutomation(h, {
        name: 'Suggest archive',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'label', labelId: receipts, negated: false }],
        steps: [{ kind: 'archive' }, { kind: 'star', starred: true }],
      });
      expect((await ruleRow(h, rule)).mode).toBe('suggest');
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const a = await seed(handle, mailbox, h.clock.now, { providerThreadId: 'shared-thread' });
      const b = await seed(handle, mailbox, h.clock.now, { providerThreadId: 'shared-thread' });
      expect(a.threadId).toBe(b.threadId);
      await emit(h, mailbox, 'mail.received', a, b);
      await drain(h, mailbox);

      const proposals = await proposalsOf(h, rule);
      expect(
        proposals.map((p) => [p.state, (p.action as { commandType: string }).commandType]),
      ).toEqual(
        expect.arrayContaining([
          ['pending', MAIL_COMMANDS.archive],
          ['pending', MAIL_COMMANDS.setStarred],
        ]),
      );
      expect(proposals).toHaveLength(2);
      expect(proposals.every((p) => p.targetThreadId === a.threadId)).toBe(true);
      expect(proposals[0]!.expiresAt.getTime() - proposals[0]!.createdAt.getTime()).toBe(7 * DAY);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(0);
      const notices = rows<{ data: { kind: string; count: number } }>(
        await handle.db.execute(sql`select data from public.notifications`),
      );
      expect(notices.map((n) => n.data)).toEqual([{ kind: 'ai_proposals', count: 2 }]);

      // Accept the archive (and retry the same command): the user's change, automation origin.
      const archive = proposals.find(
        (p) => (p.action as { commandType: string }).commandType === MAIL_COMMANDS.archive,
      )!;
      const acceptId = newId('cmd');
      const send = () =>
        h.app
          .inject({
            method: 'POST',
            url: '/v1/commands',
            payload: { id: acceptId, type: 'ai.proposal.accept', payload: { id: archive.id } },
          })
          .then((r) => r.json<CommandResponse>());
      const accepted = await send();
      expect(accepted).toMatchObject({ status: 'applied', result: { state: 'accepted' } });
      const again = await send();
      expect(again).toMatchObject({
        status: 'applied',
        result: accepted.status === 'applied' ? (accepted.result as object) : {},
      });
      const inner = await commandsOf(h, `automation:${rule}`);
      expect(inner.map((c) => [c.type, c.status])).toEqual([[MAIL_COMMANDS.archive, 'applied']]);
      expect(await changeActors(h, inner[0]!.id)).toEqual([user()]);
      // Reject the star; nothing else runs.
      const star = proposals.find((p) => p.id !== archive.id)!;
      expect(await h.command('ai.proposal.reject', { id: star.id })).toMatchObject({
        status: 'applied',
        result: { state: 'rejected' },
      });
      expect((await proposalsOf(h, rule)).map((p) => p.state).sort()).toEqual([
        'accepted',
        'rejected',
      ]);
    });

    it('resumes after a crash between the committed answer and its commands, with no second model call', async () => {
      const urgent = await label('Urgent');
      const rule = await createAutomation(h, {
        name: 'Handle urgent',
        trigger: { kind: 'mail.received' },
        conditions: [{ kind: 'label', labelId: urgent, negated: false }],
        steps: [
          { kind: 'snooze', forMinutes: 60 },
          { kind: 'star', starred: true },
        ],
        mode: 'auto',
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);

      // Crash 1: right after the classify answer was committed, before set_app_labels.
      const crashOn =
        (type: string): CommandRunner =>
        async (request, ctx, internal) => {
          if (request.type === type) throw new Error('SIGKILL');
          return h.app.cophrase.runCommand(request, ctx, internal);
        };
      await expect(
        drain(h, mailbox, { host: hostOf(h, crashOn(MAIL_COMMANDS.setAppLabels)) }),
      ).rejects.toThrow('SIGKILL');
      expect(classifyCalls()).toBe(1);
      expect(await eventStates(h, mailbox)).toEqual(['pending']);

      // Crash 2: between the automation's commands (snooze applied, star not yet).
      h.clock.now += 5 * 60_000;
      await expect(
        drain(h, mailbox, { host: hostOf(h, crashOn(MAIL_COMMANDS.setStarred)) }),
      ).rejects.toThrow('SIGKILL');
      expect(classifyCalls()).toBe(1);
      expect((await commandsOf(h, `automation:${rule}`)).map((c) => c.type)).toEqual([
        MAIL_COMMANDS.snooze,
      ]);

      // Resumed (later still: the stored plan keeps the snooze time, so the replay matches).
      h.clock.now += 5 * 60_000;
      expect(await drain(h, mailbox)).toMatchObject({ done: 1 });
      expect(classifyCalls()).toBe(1);
      const issued = await commandsOf(h, `automation:${rule}`);
      expect(issued.map((c) => [c.type, c.status])).toEqual([
        [MAIL_COMMANDS.snooze, 'applied'],
        [MAIL_COMMANDS.setStarred, 'applied'],
      ]);
      const allRuns = await handle.db.select().from(aiRuns);
      const results = allRuns.flatMap((run) =>
        (run.steps as { kind: string; status?: string; errorCode?: string | null }[]).filter(
          (step) => step.kind === 'command_result',
        ),
      );
      expect(results.length).toBeGreaterThanOrEqual(3);
      expect(results.every((step) => step.status === 'applied')).toBe(true);
      expect(allRuns.every((run) => run.state === 'succeeded')).toBe(true);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
    });

    it('keeps one result when two drains race on one mailbox', async () => {
      await label('Team');
      const rule = await createAutomation(h, {
        name: 'Star all',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'star', starred: true }],
        mode: 'auto',
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.2), delayMs: 5 });
      const messages = [];
      for (let i = 0; i < 6; i += 1) messages.push(await seed(handle, mailbox, h.clock.now));
      await emit(h, mailbox, 'mail.received', ...messages);
      const [a, b] = await Promise.all([drain(h, mailbox), drain(h, mailbox)]);
      // Each event is settled (and counted) by one drain.
      expect(a.done + b.done).toBe(6);
      // Overlapping drains may both ask about a message before either committed an answer
      // (the first committed answer wins); never more than twice.
      expect(classifyCalls()).toBeGreaterThanOrEqual(6);
      expect(classifyCalls()).toBeLessThanOrEqual(12);
      // Every effect applied once: one labeling run and one automation run per message, one
      // star command each, none rejected.
      const stars = await commandsOf(h, `automation:${rule}`);
      expect(stars).toHaveLength(6);
      expect(stars.every((c) => c.status === 'applied')).toBe(true);
      expect(await runsOf(h, rule)).toHaveLength(6);
      const rejected = rows<{ n: number }>(
        await handle.db.execute(
          sql`select count(*)::int as n from public.commands where status = 'rejected'`,
        ),
      );
      expect(rejected[0]!.n).toBe(0);
      expect(await eventStates(h, mailbox)).toEqual(Array(6).fill('done'));
    });

    it('lets one drain job run per mailbox and queues a successor', async () => {
      const message = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', message);
      // Another worker holds a live claim of this mailbox's drain.
      await handle.db.insert(jobs).values({
        kind: AI_PIPELINE_JOB,
        organizationId: mailbox.organizationId,
        payload: { mailboxId: mailbox.id },
        status: 'running',
        leaseOwner: 'other',
        leaseToken: 'other-token',
        leaseExpiresAt: new Date(Date.now() + 60_000),
      });
      const runner = createJobRunner({
        db: handle.db,
        jobs: { [AI_PIPELINE_JOB]: h.ai.module.jobs![AI_PIPELINE_JOB]! },
        runCommand: h.app.cophrase.runCommand,
        deriveCommandId: h.app.cophrase.deriveCommandId,
      });
      expect(await runner.drain()).toBe(1);
      expect(await eventStates(h, mailbox)).toEqual(['pending']);
      const states = (await pipelineJobs(h)).map((job) => job.status).sort();
      expect(states).toEqual(['queued', 'running', 'succeeded']);
    });

    it('skips backlog: events written more than 3 days ago and beyond the pending cap', async () => {
      await label('Any');
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const old = await seed(handle, mailbox, h.clock.now);
      const fresh = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', old, fresh);
      const [first] = await handle.db
        .select({ id: domainEvents.id })
        .from(domainEvents)
        .where(eq(domainEvents.key, `mailbox:${mailbox.id}`))
        .orderBy(domainEvents.id)
        .limit(1);
      await handle.db
        .update(domainEvents)
        .set({ createdAt: new Date(h.clock.now - 10 * DAY) })
        .where(eq(domainEvents.id, first!.id));
      const result = await drain(h, mailbox);
      expect(result).toMatchObject({ done: 1, skipped: 1 });
      expect(classifyCalls()).toBe(1);
      expect(await eventStates(h, mailbox)).toEqual(['skipped', 'done']);

      // More pending events than the cap: the oldest beyond it are skipped by the claim.
      const key = `mailbox:${mailbox.id}`;
      await handle.db.insert(domainEvents).values(
        Array.from({ length: BACKLOG_MAX_PENDING + 3 }, () => ({
          organizationId: mailbox.organizationId,
          type: 'mail.received',
          key,
          subject: { messageId: newId('msg'), threadId: newId('thr') },
        })),
      );
      const claim = await claimEvents(handle.db, key, 25, new Date(h.clock.now));
      expect(claim.skipped).toBe(3);
      expect(claim.events).toHaveLength(25);
    });

    it('leaves events pending while AI is paused, then skips the old ones and drains the rest on resume', async () => {
      await label('Any');
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const until = new Date(h.clock.now + 3_600_000);
      await handle.db.insert(aiState).values({
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        pausedReason: 'daily_ceiling',
        pausedUntil: until,
        pausedSince: new Date(h.clock.now),
      });
      const old = await seed(handle, mailbox, h.clock.now);
      const fresh = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', old, fresh);
      expect(await drain(h, mailbox)).toMatchObject({ deferred: true, done: 0 });
      expect(classifyCalls()).toBe(0);
      expect(await eventStates(h, mailbox)).toEqual(['pending', 'pending']);

      // One event waited more than 3 days by the time AI resumes.
      const [first] = await handle.db
        .select({ id: domainEvents.id })
        .from(domainEvents)
        .where(eq(domainEvents.key, `mailbox:${mailbox.id}`))
        .orderBy(domainEvents.id)
        .limit(1);
      await handle.db
        .update(domainEvents)
        .set({ createdAt: new Date(h.clock.now - 4 * DAY) })
        .where(eq(domainEvents.id, first!.id));
      await handle.db.delete(jobs).where(eq(jobs.kind, AI_PIPELINE_JOB));
      h.clock.now = until.getTime() + 1000;
      const resumed = await h.command('ai.state.resume', {});
      expect(resumed).toMatchObject({ status: 'applied', result: { resumed: true, skipped: 1 } });
      expect(await pipelineJobs(h)).toHaveLength(1);
      expect(await drain(h, mailbox)).toMatchObject({ done: 1 });
      expect(classifyCalls()).toBe(1);
      expect(await eventStates(h, mailbox)).toEqual(['skipped', 'done']);
    });

    it('pauses an automation past 100 actions in a rolling hour until resumed', async () => {
      const rule = await createAutomation(h, {
        name: 'Mark read',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'markRead' }],
        mode: 'auto',
      });
      // 100 actions already reserved in the last hour.
      await handle.db.insert(aiRuns).values({
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        initiator: `automation:${rule}`,
        ruleId: rule,
        state: 'succeeded',
        startedAt: new Date(h.clock.now - 10 * 60_000),
        steps: [
          {
            kind: 'automation_cap',
            key: 'cap',
            count: 100,
            at: new Date(h.clock.now - 10 * 60_000).toISOString(),
          },
        ],
      });
      const a = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', a);
      await drain(h, mailbox);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(0);
      expect(await ruleRow(h, rule)).toMatchObject({ pausedReason: 'hourly_cap' });
      const notices = rows<{ data: { kind: string } }>(
        await handle.db.execute(sql`select data from public.notifications`),
      );
      expect(notices.map((n) => n.data)).toEqual([
        { kind: 'automation_paused', ruleId: rule, reason: 'hourly_cap' },
      ]);
      // Paused: the next email runs nothing.
      const b = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', b);
      await drain(h, mailbox);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(0);
      // Resumed an hour later: it runs again.
      h.clock.now += 3_600_000;
      expect(await h.command('ai.automation.update', { id: rule, enabled: true })).toMatchObject({
        status: 'applied',
        result: { pausedReason: null },
      });
      const c = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', c);
      await drain(h, mailbox);
      expect(await commandsOf(h, `automation:${rule}`)).toHaveLength(1);
    });

    it('sets a follow-up reminder on sent mail labelled Expects reply, also for mail sent from the app', async () => {
      const expects = await label(
        'Expects reply',
        aiDefinition('Expects a reply?', { appliesTo: 'sent' }),
      );
      const rule = await createAutomation(h, presetPayload('follow_up', expects));
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const sent = await seed(handle, mailbox, h.clock.now, {
        folders: ['SENT'],
        from: { email: mailbox.address },
        to: [{ email: 'bob@example.com' }],
      });
      await emit(h, mailbox, 'mail.sent', sent);
      await drain(h, mailbox);
      const reminder = async (threadId: Id<'thr'>) =>
        (
          await handle.db
            .select()
            .from(threadStates)
            .where(and(eq(threadStates.threadId, threadId)))
        )[0];
      expect(await reminder(sent.threadId)).toMatchObject({
        remindSetBy: 'ai',
        remindIfNoReply: true,
        remindAt: new Date(h.clock.now + 3 * DAY),
      });

      // Mail sent from the app: the send path stores its copy (not incremental) with `fromSend`.
      const providerMessageId = `sent-${newId('msg').slice(-8)}`;
      const copy = {
        providerMessageId,
        providerThreadId: `t-${providerMessageId}`,
        rfcMessageId: `<${providerMessageId}@example.com>`,
        inReplyTo: null,
        references: [],
        from: { email: mailbox.address },
        to: [{ email: 'carol@example.com' }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: 'Proposal',
        snippet: 'Could you review?',
        internalDate: new Date(h.clock.now),
        unread: false,
        starred: false,
        draft: false,
        attachments: [],
        sizeEstimate: 100,
        providerVersion: null,
        placements: [{ folderProviderId: 'SENT' }],
      };
      await handle.db.transaction(async (tx) => {
        const stored = await upsertMessages(tx, mailbox, [copy] as never);
        await afterMessagesStored(tx, mailbox, {
          messages: [copy] as never,
          messageIds: stored.messageIds,
          insertedIds: stored.insertedIds,
          incremental: false,
          fromSend: true,
          domainEvents: aiDomainEventSink,
        });
      });
      expect(await eventStates(h, mailbox)).toEqual(['done', 'pending']);
      await drain(h, mailbox);
      const issued = await commandsOf(h, `automation:${rule}`);
      expect(issued.map((c) => [c.type, c.status])).toEqual([
        [MAIL_COMMANDS.setReminder, 'applied'],
        [MAIL_COMMANDS.setReminder, 'applied'],
      ]);
    });
  });
}
