// SPDX-License-Identifier: AGPL-3.0-only

// Labeling edge cases on PGlite and Postgres: 30 maximal labels always fit one request (examples
// dropped as the last step, the cache still hit afterwards), a question set too large refused at
// label time, a label deleted between the answer and the command, AI not configured (no run, the
// event left pending), backfill cancel and pause/resume, and labeling that writes no domain
// events while the sink demonstrably works.
import {
  AI_LIMITS,
  MAX_AI_LABELS,
  type CommandResponse,
  type LabelDefinition,
} from '@cophrase/contracts';
import { domainEvents, jobs, type DatabaseHandle, type Job } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { afterMessagesStored } from '@cophrase/mail';
import { messageLabels, messages, sendAsAliases } from '@cophrase/mail/schema';
import type { JobContext } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiDomainEventSink, AI_PIPELINE_JOB } from '../src/index.ts';
import { AI_BACKFILL_JOB, labelMessages } from '../src/labeling/index.ts';
import { classifyRequestTokens } from '../src/runtime/index.ts';
import { runResumeHooks } from '../src/runtime/paused.ts';
import { answerAll } from '../src/testing/index.ts';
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
  addMailbox,
  aiDefinition,
  createLabel,
  drainBackfills,
  queuedBackfills,
  seed,
  type Mailbox,
} from './labeling-helpers.ts';

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`labeling edge cases (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    let mailbox: Mailbox;

    const command = (type: string, payload: object) => h.command(type, payload);
    const label = (name: string, definition: LabelDefinition | null = aiDefinition(`${name}?`)) =>
      createLabel(command, name, definition);
    const classifyCalls = () => h.fake.callsOf('classify');
    const host = () => ({
      runCommand: h.app.cophrase.runCommand,
      deriveCommandId: h.app.cophrase.deriveCommandId,
    });
    const pass = (messageIds: Id<'msg'>[]) =>
      labelMessages(h.ai.deps, {
        organizationId: h.identity.organizationId,
        messageIds,
        host: host(),
      });
    const memberships = (labelId: Id<'lbl'>) =>
      handle.db.select().from(messageLabels).where(eq(messageLabels.labelId, labelId));
    const pause = (reason: string) =>
      handle.db.execute(
        sql`insert into ai.ai_state (organization_id, user_id, paused_reason, paused_since) values (${h.identity.organizationId}, ${h.identity.userId}, ${reason}, now())`,
      );
    /** Runs one backfill job row with a given (possibly stale) payload. */
    const runJob = (job: Job) =>
      h.ai.module.jobs![AI_BACKFILL_JOB]!.handle({
        db: handle.db,
        job,
        signal: new AbortController().signal,
        log: { info: () => {}, warn: () => {}, error: () => {} },
        notifyChanges: () => {},
        modules: [],
        runCommand: h.app.cophrase.runCommand,
        deriveCommandId: h.app.cophrase.deriveCommandId,
        publish: () => {},
        now: Date.now,
      } satisfies JobContext);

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
      await handle.db.execute(sql`delete from ai.classify_cache`);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      await handle.db.execute(sql`delete from public.domain_events`);
      await handle.db.execute(sql`delete from mail.labels where source = 'app'`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      h.fake.reset();
      h.ai.deps.adapters = h.fake.adapters({ nativeClassify: true });
      h.clock.now = Date.now();
      await h.setAi(fakeAiSettings(provider));
      mailbox = await addMailbox(handle, h.identity);
    });

    it('fits 30 maximal labels with long examples in one call, dropping examples last', async () => {
      const examples = Array.from({ length: 10 }, (_, i) => ({
        verdict: i % 2 === 0 ? ('yes' as const) : ('no' as const),
        from: `${'f'.repeat(300)}@example.com`,
        subject: 's'.repeat(300),
        excerpt: 'e'.repeat(200),
        ref: { mailboxId: mailbox.id, providerMessageId: `ex-${i}` },
        addedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      }));
      const ids: Id<'lbl'>[] = [];
      for (let i = 0; i < MAX_AI_LABELS; i += 1) {
        ids.push(
          await label(`Label ${i} ${'n'.repeat(80)}`, aiDefinition('x'.repeat(500), { examples })),
        );
      }
      const to = Array.from({ length: 60 }, (_, i) => ({
        email: `${'r'.repeat(200)}${i}@example.com`,
      }));
      const message = await seed(handle, mailbox, h.clock.now, {
        to,
        cc: to,
        subject: 'S'.repeat(1000),
        body: 'b'.repeat(20_000),
        ageDays: 1,
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const [outcome] = await pass([message.messageId]);
      expect(outcome).toMatchObject({ status: 'labeled' });
      expect(classifyCalls()).toHaveLength(1);
      const sent = classifyCalls()[0]!.request!;
      expect(sent.questions).toHaveLength(30);
      expect(classifyRequestTokens(sent)).toBeLessThanOrEqual(AI_LIMITS.classifyRequestTokens);
      expect(sent.questions.every((q) => q.examples.length === 0)).toBe(true);
      expect(sent.email.to.length).toBeLessThanOrEqual(20);
      expect(sent.email.cc.length).toBeLessThanOrEqual(20);

      // The answers were cached under the fitted request: a backfill asks nothing.
      await command('ai.label.backfill', { labelId: ids[0]!, confirmedMessages: 1 });
      await drainBackfills(h);
      expect(classifyCalls()).toHaveLength(1);
    });

    it('refuses an AI label whose question set could not fit one request', async () => {
      // Quotes double in JSON: each of these questions takes about 270 tokens.
      let refused: CommandResponse | undefined;
      for (let i = 0; i < MAX_AI_LABELS && !refused; i += 1) {
        const response = await command('mail.label.create', {
          id: newId('lbl'),
          name: `Quoted ${i}`,
          definition: aiDefinition('"'.repeat(500)),
        });
        if (response.status === 'rejected') refused = response;
      }
      expect(refused).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'classify_request_too_large' } },
      });
    });

    it('skips a label deleted between the answer and the command, applying the rest', async () => {
      const keep = await label('Keep');
      const gone = await label('Gone');
      const message = await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const crashing = {
        runCommand: () => Promise.reject(new Error('crash')),
        deriveCommandId: h.app.cophrase.deriveCommandId,
      };
      await expect(
        labelMessages(h.ai.deps, {
          organizationId: h.identity.organizationId,
          messageIds: [message.messageId],
          host: crashing,
        }),
      ).rejects.toThrow('crash');
      expect(await command('mail.label.delete', { id: gone })).toMatchObject({ status: 'applied' });
      const [outcome] = await pass([message.messageId]);
      expect(outcome).toMatchObject({ status: 'labeled', applied: [keep] });
      expect(classifyCalls()).toHaveLength(1);
      expect(await memberships(keep)).toHaveLength(1);
    });

    it('treats mail from a send-as alias as sent in the pass and in backfills', async () => {
      const sentLabel = await label(
        'Sent AI',
        aiDefinition('Expects reply?', { appliesTo: 'sent' }),
      );
      await handle.db.insert(sendAsAliases).values({
        organizationId: mailbox.organizationId,
        mailboxId: mailbox.id,
        address: 'Alias@Example.org',
      });
      const fromAlias = await seed(handle, mailbox, h.clock.now, {
        from: { email: 'alias@example.org' },
        ageDays: 1,
      });
      await seed(handle, mailbox, h.clock.now, { ageDays: 1 }); // received
      const estimate = await command('ai.label.backfill', {
        labelId: sentLabel,
        estimateOnly: true,
      });
      expect(estimate).toMatchObject({ result: { estimate: { messages: 1 } } });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const [outcome] = await pass([fromAlias.messageId]);
      expect(outcome).toMatchObject({ status: 'labeled', applied: [sentLabel] });
    });

    it('records the run on its thread and skips a message whose run the user cancelled', async () => {
      await label('Threaded');
      const message = await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const [outcome] = await pass([message.messageId]);
      expect(outcome).toMatchObject({ status: 'labeled' });
      const linked = rows<{ thread_id: string }>(
        await handle.db.execute(sql`select thread_id from ai.ai_run_threads`),
      );
      expect(linked.map((row) => row.thread_id)).toEqual([message.threadId]);
      const [run] = rows<{ label_results: { threadId?: string }[]; idempotency_key: string }>(
        await handle.db.execute(sql`select label_results, idempotency_key from ai.ai_runs`),
      );
      expect(run!.idempotency_key).toBe(`labeling:live:${message.messageId}`);
      expect(run!.label_results[0]!.threadId).toBe(message.threadId);

      // A cancelled run is never resumed by a retried event.
      const other = await seed(handle, mailbox, h.clock.now);
      await handle.db.execute(
        sql`insert into ai.ai_runs (id, organization_id, user_id, initiator, state, idempotency_key)
            values (${newId('run')}, ${h.identity.organizationId}, ${h.identity.userId}, 'labeling', 'cancelled', ${`labeling:live:${other.messageId}`})`,
      );
      const [skipped] = await pass([other.messageId]);
      expect(skipped).toMatchObject({ status: 'skipped', reason: 'cancelled' });
      expect(classifyCalls()).toHaveLength(1);
    });

    it('applies filter labels only and skips the AI labels when AI is not configured', async () => {
      const ai = await label('Unconfigured');
      await h.setAi(fakeAiSettings(provider, { overrides: { dataSharingAcknowledgedAt: null } }));
      // No filter matches: nothing to do, no run.
      const plain = await seed(handle, mailbox, h.clock.now);
      expect((await pass([plain.messageId]))[0]).toMatchObject({
        status: 'skipped',
        reason: 'not_configured',
      });
      expect(rows(await handle.db.execute(sql`select id from ai.ai_runs`))).toEqual([]);
      // A matching filter still applies; the AI label is skipped, not failed.
      const filter = await label('Filter', {
        kind: 'filter',
        match: [{ kind: 'subjectContains', value: 'invoice', negated: false }],
      });
      const message = await seed(handle, mailbox, h.clock.now, { subject: 'Your invoice' });
      const [outcome] = await pass([message.messageId]);
      expect(outcome).toMatchObject({
        status: 'labeled',
        aiSkipped: 'not_configured',
        applied: [filter],
        results: [],
      });
      expect(outcome).not.toHaveProperty('errorCode');
      expect(classifyCalls()).toHaveLength(0);
      expect(await memberships(ai)).toEqual([]);
      expect(await memberships(filter)).toHaveLength(1);
      const preview = await h.app.inject({ method: 'GET', url: `/v1/ai/labels/${ai}/preview` });
      expect(preview.json()).toMatchObject({ code: 'capability_unavailable' });
    });

    it('cancels a backfill: the queued batch goes and a running one queues nothing', async () => {
      const target = await label('Target');
      for (let i = 0; i < 25; i += 1) await seed(handle, mailbox, h.clock.now, { ageDays: 1 });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      await command('ai.label.backfill', { labelId: target, confirmedMessages: 25 });
      expect(await queuedBackfills(h)).toHaveLength(1);
      expect(await command('ai.label.backfill_cancel', { labelId: target })).toMatchObject({
        status: 'applied',
        result: { cancelled: 1 },
      });
      expect(await queuedBackfills(h)).toHaveLength(0);

      // A running batch (its claim read the payload before the cancel) finishes and stops.
      await command('ai.label.backfill', { labelId: target, confirmedMessages: 25 });
      const [queued] = await queuedBackfills(h);
      await handle.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, queued!.id));
      await command('ai.label.backfill_cancel', { labelId: target });
      await runJob(queued!);
      expect(await memberships(target)).toHaveLength(20);
      const after = await queuedBackfills(h);
      expect(after.filter((job) => job.status === 'queued')).toEqual([]);
    });

    it('pauses a backfill while AI is paused and resumes it after', async () => {
      const target = await label('Target');
      for (let i = 0; i < 3; i += 1) await seed(handle, mailbox, h.clock.now, { ageDays: 1 });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      await pause('provider_auth');
      await command('ai.label.backfill', { labelId: target, confirmedMessages: 3 });
      await drainBackfills(h);
      expect(classifyCalls()).toHaveLength(0);
      const [paused] = (await queuedBackfills(h)).filter((job) => job.status === 'queued');
      expect(paused!.payload).toMatchObject({ paused: true, processed: 0 });
      expect(paused!.runAt.getTime()).toBeGreaterThan(Date.now() + 86_400_000);

      await handle.db.execute(sql`delete from ai.ai_state`);
      await handle.db.transaction((tx) => runResumeHooks(h.ai.deps, tx, h.ctx));
      const [resumed] = (await queuedBackfills(h)).filter((job) => job.status === 'queued');
      expect(resumed!.payload).not.toHaveProperty('paused');
      await drainBackfills(h);
      expect(await memberships(target)).toHaveLength(3);
    });

    it('writes no domain events from the live pass or a backfill, while the sink works', async () => {
      let writes = 0;
      const write = aiDomainEventSink.write.bind(aiDomainEventSink);
      aiDomainEventSink.write = async (tx, box, events) => {
        writes += events.length;
        await write(tx, box, events);
      };
      try {
        // Control: new incremental mail through the ingest hooks raises an event.
        const incoming = await seed(handle, mailbox, h.clock.now, { ageDays: 1 });
        const [row] = await handle.db
          .select()
          .from(messages)
          .where(eq(messages.id, incoming.messageId));
        await handle.db.transaction((tx) =>
          afterMessagesStored(tx, mailbox, {
            messages: [
              {
                providerMessageId: row!.providerMessageId,
                from: { email: 'alice@example.com' },
                to: [{ email: mailbox.address }],
                cc: [],
                draft: false,
                placements: [{ folderProviderId: 'INBOX' }],
              } as never,
            ],
            messageIds: new Map([[row!.providerMessageId, incoming.messageId]]),
            insertedIds: new Set([incoming.messageId]),
            incremental: true,
            domainEvents: aiDomainEventSink,
          }),
        );
        expect(writes).toBe(1);
        const eventsBefore = await handle.db.select().from(domainEvents);
        const drainsBefore = await handle.db
          .select()
          .from(jobs)
          .where(eq(jobs.kind, AI_PIPELINE_JOB));

        const target = await label('Target');
        for (let i = 0; i < 3; i += 1) await seed(handle, mailbox, h.clock.now, { ageDays: 1 });
        h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
        await pass([incoming.messageId]);
        await command('ai.label.backfill', { labelId: target, confirmedMessages: 4 });
        await drainBackfills(h);
        expect(await memberships(target)).toHaveLength(4);

        expect(writes).toBe(1);
        expect(await handle.db.select().from(domainEvents)).toEqual(eventsBefore);
        expect(await handle.db.select().from(jobs).where(eq(jobs.kind, AI_PIPELINE_JOB))).toEqual(
          drainsBefore,
        );
      } finally {
        aiDomainEventSink.write = write;
      }
    });
  });
}
