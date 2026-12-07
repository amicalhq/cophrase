// SPDX-License-Identifier: AGPL-3.0-only

// The labeling pass against the fake provider, on PGlite and Postgres: one classify call for 30
// labels within the request cap (a 31st refused), filters first with no call, failed answers
// never read as "no" (retried once, not applied, not cached), thresholds, a view over an AI label
// listing the thread, the cache serving only backfills and edits, backfill (estimate, confirmed
// count, cap, no domain events), preview, teach (incl. a retry and organization labels refused),
// presets, privacy between users, and deferral while AI is paused.
import {
  AI_LIMITS,
  MAX_AI_LABELS,
  type BackfillLabelResult,
  type LabelDefinition,
  type LabelPreview,
  type LabelPresetList,
  type SnapshotResponse,
  type ThreadDetail,
  type ThreadListResponse,
} from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { labelEntity, resolveView } from '@cophrase/mail';
import { labels, messageLabels } from '@cophrase/mail/schema';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { labelMessages, type LabelMessageOutcome } from '../src/labeling/index.ts';
import { createRun, issueRunCommand, runCommandId } from '../src/runs/index.ts';
import { classifyRequestTokens } from '../src/runtime/index.ts';
import { aiUsage } from '../src/schema.ts';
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
  answerByName,
  colleague,
  contextOf,
  createLabel,
  drainBackfills,
  queuedBackfills,
  seed,
  serverAs,
  type Mailbox,
} from './labeling-helpers.ts';

type Labeled = Extract<LabelMessageOutcome, { status: 'labeled' }>;

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`labeling (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    let mailbox: Mailbox;

    const command = (type: string, payload: object) => h.command(type, payload);
    const label = (
      name: string,
      definition: LabelDefinition | null = aiDefinition(`Is it ${name}?`),
    ) => createLabel(command, name, definition);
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
    const membership = async (messageId: Id<'msg'>, labelId: Id<'lbl'>) =>
      (
        await handle.db
          .select()
          .from(messageLabels)
          .where(and(eq(messageLabels.messageId, messageId), eq(messageLabels.labelId, labelId)))
      )[0];
    const cacheRows = async () =>
      rows<{ label_id: string }>(
        await handle.db.execute(sql`select label_id from ai.classify_cache`),
      );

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
      await handle.db.execute(sql`delete from mail.labels where source = 'app'`);
      h.fake.reset();
      h.ai.deps.adapters = h.fake.adapters({ nativeClassify: true });
      h.clock.now = Date.now();
      await h.setAi(fakeAiSettings(provider));
      await handle.db.execute(sql`delete from mail.mailboxes`);
      mailbox = await addMailbox(handle, h.identity);
    });

    it('asks 30 AI labels in one classify call within the cap, and refuses a 31st', async () => {
      const ids: Id<'lbl'>[] = [];
      const examples = Array.from({ length: 10 }, (_, i) => ({
        verdict: i % 2 === 0 ? ('yes' as const) : ('no' as const),
        from: `ex${i}@example.com`,
        subject: `Example ${i}`,
        excerpt: 'e'.repeat(200),
        ref: { mailboxId: mailbox.id, providerMessageId: `ex-${i}` },
        addedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      }));
      for (let i = 0; i < MAX_AI_LABELS; i += 1) {
        ids.push(await label(`L${i}`, aiDefinition('x'.repeat(480), { examples })));
      }
      const refused = await command('mail.label.create', {
        id: newId('lbl'),
        name: 'One too many',
        definition: aiDefinition('No room'),
      });
      expect(refused).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
      // A plain or filter label is not counted.
      await label('Plain', null);

      const message = await seed(handle, mailbox, h.clock.now, { body: 'b'.repeat(20_000) });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const [outcome] = (await pass([message.messageId])) as Labeled[];
      expect(classifyCalls()).toHaveLength(1);
      const request = classifyCalls()[0]!.request!;
      expect(request.questions).toHaveLength(30);
      expect(classifyRequestTokens(request)).toBeLessThanOrEqual(AI_LIMITS.classifyRequestTokens);
      for (const question of request.questions) {
        expect(question.examples.length).toBeLessThanOrEqual(3);
        for (const example of question.examples)
          expect(example.excerpt.length).toBeLessThanOrEqual(200);
      }
      expect(outcome!.status).toBe('labeled');
      expect(outcome!.applied.sort()).toEqual([...ids].sort());
      expect(await membership(message.messageId, ids[0]!)).toMatchObject({
        assignedBy: 'ai',
        runId: outcome!.runId,
      });
    });

    it('sends three examples, the newest of each verdict first, and provider labels as hints', async () => {
      const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
      const example = (verdict: 'yes' | 'no', day: number) => ({
        verdict,
        from: 'x@example.com',
        subject: `${verdict}-${day}`,
        excerpt: 'short',
        ref: { mailboxId: mailbox.id, providerMessageId: `r-${day}` },
        addedAt: at(day),
      });
      await label(
        'Receipts',
        aiDefinition('Receipts?', {
          examples: [example('yes', 1), example('yes', 5), example('yes', 4), example('no', 2)],
        }),
      );
      const message = await seed(handle, mailbox, h.clock.now, {
        folders: ['INBOX', 'CATEGORY_PROMOTIONS'],
      });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      await pass([message.messageId]);
      const request = classifyCalls()[0]!.request!;
      expect(request.questions[0]!.examples.map((e) => e.subject)).toEqual([
        'yes-5',
        'no-2',
        'yes-4',
      ]);
      expect(request.email.providerLabels).toEqual(
        expect.arrayContaining(['inbox', 'category_promotions']),
      );
    });

    it('applies filter labels first with no model call, and makes no call without AI labels', async () => {
      const filter = await label('Lists', {
        kind: 'filter',
        match: [{ kind: 'listMail', negated: false }],
      });
      const message = await seed(handle, mailbox, h.clock.now, {
        listId: 'news.example.com',
      });
      const other = await seed(handle, mailbox, h.clock.now);
      const outcomes = await pass([message.messageId, other.messageId]);
      expect(classifyCalls()).toHaveLength(0);
      expect(outcomes[0]).toMatchObject({ status: 'labeled', applied: [filter] });
      expect(outcomes[1]).toMatchObject({ status: 'skipped', reason: 'no_labels' });
      expect(await membership(message.messageId, filter)).toMatchObject({
        assignedBy: 'rule',
        runId: null,
      });
    });

    it('never reads a failed answer as no: retried once, not applied, not cached', async () => {
      const good = await label('Good');
      const flaky = await label('Flaky');
      const message = await seed(handle, mailbox, h.clock.now);
      // First call answers only Good; the retry (Flaky alone) is malformed again.
      h.fake
        .on({ kind: 'classify' })
        .replies({ classify: answerByName({ Good: 0.95 }) }, { classify: [{ id: 'q1', p: 7 }] });
      const [outcome] = (await pass([message.messageId])) as Labeled[];
      expect(classifyCalls()).toHaveLength(2);
      expect(classifyCalls()[1]!.request!.questions.map((q) => q.name)).toEqual(['Flaky']);
      expect(outcome!.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ labelId: good, status: 'ok', applied: true }),
          expect.objectContaining({ labelId: flaky, status: 'failed', p: null, applied: false }),
        ]),
      );
      expect(await membership(message.messageId, flaky)).toBeUndefined();
      expect((await cacheRows()).map((r) => r.label_id)).toEqual([good]);
    });

    it('records below-threshold answers without applying them', async () => {
      const strict = await label('Strict', aiDefinition('Strict?', { threshold: 0.9 }));
      const message = await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.85) });
      const [outcome] = (await pass([message.messageId])) as Labeled[];
      expect(outcome!.results).toEqual([
        expect.objectContaining({
          labelId: strict,
          status: 'below',
          applied: false,
          threshold: 0.9,
        }),
      ]);
      expect(await membership(message.messageId, strict)).toBeUndefined();
      const [run] = rows<{ label_results: unknown[]; state: string }>(
        await handle.db.execute(sql`select label_results, state from ai.ai_runs`),
      );
      expect(run).toMatchObject({ state: 'succeeded' });
      expect(run!.label_results).toHaveLength(1);
    });

    it('lists the thread in label and saved views over an AI label after the pass', async () => {
      const ai = await label('Important to me');
      const message = await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.8) });
      await pass([message.messageId]);
      const byLabel = await h.app.inject({
        method: 'GET',
        url: `/v1/mail/threads?view=label:${ai}`,
      });
      expect(byLabel.json<ThreadListResponse>().threads.map((t) => t.id)).toEqual([
        message.threadId,
      ]);
      const viewId = newId('vw');
      const created = await command('mail.view.create', {
        id: viewId,
        name: 'AI view',
        query: { raw: 'ai', clauses: [{ kind: 'label_id', value: ai, negated: false }] },
      });
      expect(created.status).toBe('applied');
      const saved = await h.app.inject({
        method: 'GET',
        url: `/v1/mail/threads?view=view:${viewId}`,
      });
      expect(saved.json<ThreadListResponse>().threads.map((t) => t.id)).toEqual([message.threadId]);
    });

    it('never reads the cache for new mail, and backfills ask only uncached labels', async () => {
      const a = await label('Alpha');
      const b = await label('Beta');
      // Two messages with exactly the same content: the second is still asked (new mail).
      const same = {
        subject: 'Same',
        snippet: 'Same content',
        internalDate: new Date(h.clock.now - 86_400_000),
      };
      const message = await seed(handle, mailbox, h.clock.now, same);
      const twin = await seed(handle, mailbox, h.clock.now, same);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.2) });
      await pass([message.messageId]);
      await pass([twin.messageId]);
      expect(classifyCalls()).toHaveLength(2);
      // A retried event for a labeled message: the stored outcome, no second call.
      const [again] = await pass([message.messageId]);
      expect(again).toMatchObject({ status: 'labeled', applied: [] });
      expect((again as Labeled).results).toHaveLength(2);
      expect(classifyCalls()).toHaveLength(2);

      // Backfill: both labels cached for both messages → no call.
      const estimate = await command('ai.label.backfill', { labelId: a, estimateOnly: true });
      const messages = (estimate as { result: BackfillLabelResult }).result;
      expect(messages).toMatchObject({
        status: 'estimate',
        estimate: { messages: 2, labelsAsked: 2 },
      });
      await command('ai.label.backfill', { labelId: a, confirmedMessages: 2 });
      await drainBackfills(h);
      expect(classifyCalls()).toHaveLength(2);

      // Edit Beta's instruction: the next backfill re-asks only Beta (once: the twin's content
      // is the same, so its answer is then cached too).
      await command('mail.label.update', { id: b, definition: aiDefinition('Changed?') });
      await command('ai.label.backfill', { labelId: a, confirmedMessages: 2 });
      await drainBackfills(h);
      expect(classifyCalls()).toHaveLength(3);
      expect(classifyCalls()[2]!.request!.questions.map((q) => q.name)).toEqual(['Beta']);
      // Cached under the model that answered, keyed by the question as sent.
      const models = rows<{ model: string }>(
        await handle.db.execute(sql`select distinct model from ai.classify_cache`),
      );
      expect(models.map((m) => m.model)).toEqual([`${provider}/fake-classify`]);
    });

    it('backfills after confirmation, bounded by the confirmed count, without domain events', async () => {
      const target = await label('Target');
      const seeded = [];
      for (let i = 0; i < 25; i += 1)
        seeded.push(await seed(handle, mailbox, h.clock.now, { ageDays: 2 }));
      await seed(handle, mailbox, h.clock.now, { ageDays: 40 }); // outside 14 days
      await seed(handle, mailbox, h.clock.now, { folders: ['SPAM'] });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });

      const unconfirmed = await command('ai.label.backfill', { labelId: target });
      expect(unconfirmed).toMatchObject({ code: 'bad_request' });
      const estimate = await command('ai.label.backfill', { labelId: target, estimateOnly: true });
      expect(estimate).toMatchObject({
        status: 'applied',
        result: { status: 'estimate', estimate: { messages: 25 } },
      });
      expect(await queuedBackfills(h)).toHaveLength(0);

      const started = await command('ai.label.backfill', {
        labelId: target,
        confirmedMessages: 22,
      });
      expect(started).toMatchObject({
        status: 'applied',
        result: { status: 'started', messages: 22 },
      });
      await drainBackfills(h);
      expect(classifyCalls()).toHaveLength(22);
      const applied = await handle.db
        .select()
        .from(messageLabels)
        .where(eq(messageLabels.labelId, target));
      expect(applied).toHaveLength(22);
      expect(applied.every((row) => row.assignedBy === 'ai' && row.runId !== null)).toBe(true);
      const usage = rows<{ kind: string }>(
        await handle.db.execute(sql`select kind from ai.ai_usage`),
      );
      expect(new Set(usage.map((u) => u.kind))).toEqual(new Set(['backfill']));
      expect(AI_LIMITS.backfillMaxMessages).toBe(10_000);
      const over = await command('ai.label.backfill', {
        labelId: target,
        confirmedMessages: AI_LIMITS.backfillMaxMessages + 1,
      });
      expect(over).toMatchObject({ code: 'bad_request' });
    });

    it('previews recent mail for one label, cache first, counted as preview', async () => {
      const target = await label('Preview me');
      const first = await seed(handle, mailbox, h.clock.now);
      await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.6) });
      await pass([first.messageId]);
      h.fake.reset();
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.4) });
      const response = await h.app.inject({
        method: 'GET',
        url: `/v1/ai/labels/${target}/preview?limit=5`,
      });
      expect(response.statusCode).toBe(200);
      const preview = response.json<LabelPreview>();
      expect(preview.items).toHaveLength(2);
      expect(preview.items.find((i) => i.messageId === first.messageId)).toMatchObject({
        status: 'cached',
        p: 0.6,
      });
      expect(classifyCalls()).toHaveLength(1);
      const usage = rows<{ kind: string }>(
        await handle.db.execute(sql`select kind from ai.ai_usage`),
      );
      expect(usage.map((u) => u.kind)).toContain('preview');

      // Paused: the preview is refused with the reason.
      await handle.db.execute(
        sql`insert into ai.ai_state (organization_id, user_id, paused_reason, paused_since) values (${h.identity.organizationId}, ${h.identity.userId}, 'provider_auth', now())`,
      );
      await handle.db.execute(sql`delete from ai.classify_cache`);
      const paused = await h.app.inject({ method: 'GET', url: `/v1/ai/labels/${target}/preview` });
      expect(paused.statusCode).toBe(409);
    });

    it('defers a message while AI is paused, applying nothing', async () => {
      const ai = await label('Paused');
      const filter = await label('Lists', {
        kind: 'filter',
        match: [{ kind: 'toMe', negated: false }],
      });
      const message = await seed(handle, mailbox, h.clock.now);
      await handle.db.execute(
        sql`insert into ai.ai_state (organization_id, user_id, paused_reason, paused_since) values (${h.identity.organizationId}, ${h.identity.userId}, 'provider_auth', now())`,
      );
      const [outcome] = await pass([message.messageId]);
      expect(outcome).toMatchObject({ status: 'deferred', errorCode: 'paused' });
      expect(await membership(message.messageId, ai)).toBeUndefined();
      expect(await membership(message.messageId, filter)).toBeUndefined();
    });

    it('resumes a crashed pass from the stored answer without a second call', async () => {
      const ai = await label('Resume');
      const message = await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      // A pass whose command never ran: the run holds the answer and is still running.
      const failing = {
        runCommand: () => Promise.reject(new Error('crash')),
        deriveCommandId: h.app.cophrase.deriveCommandId,
      };
      await expect(
        labelMessages(h.ai.deps, {
          organizationId: h.identity.organizationId,
          messageIds: [message.messageId],
          host: failing,
        }),
      ).rejects.toThrow('crash');
      const [outcome] = (await pass([message.messageId])) as Labeled[];
      expect(classifyCalls()).toHaveLength(1);
      expect(outcome!.applied).toEqual([ai]);
    });

    it('teaches with an inner command from prepare, retries replay, and the next request carries the example', async () => {
      const ai = await label('Teach me');
      const message = await seed(handle, mailbox, h.clock.now, { body: 'Your order has shipped' });
      const id = newId('cmd');
      const payload = { labelId: ai, messageId: message.messageId, verdict: 'yes', apply: true };
      const post = () =>
        h.app.inject({
          method: 'POST',
          url: '/v1/commands',
          payload: { id, type: 'ai.label.teach', payload },
        });
      const first = (await post()).json<{ status: string; result: { commandId: string } }>();
      expect(first.status).toBe('applied');
      expect(await membership(message.messageId, ai)).toMatchObject({ assignedBy: 'user' });
      const again = (await post()).json<{ status: string; result: { commandId: string } }>();
      expect(again).toEqual(first);
      const [row] = await handle.db.select().from(labels).where(eq(labels.id, ai));
      const definition = row!.definition as { examples: { verdict: string; excerpt: string }[] };
      expect(definition.examples).toEqual([
        expect.objectContaining({ verdict: 'yes', excerpt: 'Your order has shipped' }),
      ]);
      // An outer command that crashed after its inner one applied (its run and inner command
      // exist, the outer was never stored): the retry replays the inner command and applies.
      const retryId = newId('cmd');
      const other = await seed(handle, mailbox, h.clock.now);
      await handle.db.insert(messageLabels).values({
        messageId: other.messageId,
        labelId: ai,
        mailboxId: mailbox.id,
        providerState: 'synced',
        assignedBy: 'user',
      });
      const { run } = await createRun(
        handle.db,
        h.ctx,
        { initiator: 'user', idempotencyKey: `teach:${retryId}` },
        new Date(h.clock.now),
      );
      const host = {
        runCommand: h.app.cophrase.runCommand,
        deriveCommandId: h.app.cophrase.deriveCommandId,
      };
      const innerId = await runCommandId(host, run, 'teach:0');
      const inner = await issueRunCommand(
        host,
        handle.db,
        run,
        {
          step: 'teach:0',
          type: 'mail.message.set_app_labels',
          payload: { messages: [{ messageId: other.messageId, add: [], remove: [ai] }] },
          mode: 'user',
          deployment: 'embedded',
        },
        () => new Date(h.clock.now),
      );
      expect(inner.response.status).toBe('applied');
      expect(await membership(other.messageId, ai)).toBeUndefined();
      const retryPayload = { labelId: ai, messageId: other.messageId, verdict: 'no', apply: true };
      const r1 = await h.app.inject({
        method: 'POST',
        url: '/v1/commands',
        payload: { id: retryId, type: 'ai.label.teach', payload: retryPayload },
      });
      expect(r1.json()).toMatchObject({ status: 'applied', result: { commandId: innerId } });

      const next = await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      await pass([next.messageId]);
      const examples = classifyCalls()[0]!.request!.questions[0]!.examples;
      expect(examples.map((e) => e.verdict).sort()).toEqual(['no', 'yes']);
    });

    it('refuses teaching an organization label and leaves its definition unchanged', async () => {
      const orgLabel = newId('lbl');
      const definition = aiDefinition('Shared?');
      await handle.db.insert(labels).values({
        id: orgLabel,
        organizationId: h.identity.organizationId,
        ownerType: 'organization',
        ownerId: h.identity.organizationId,
        source: 'app',
        type: 'user',
        name: 'Org label',
        definition,
      });
      const bob = await colleague(handle, h.identity.organizationId);
      const bobMailbox = await addMailbox(handle, bob);
      const bobMessage = await seed(handle, bobMailbox, h.clock.now, { body: 'private' });
      const asBob = await serverAs(h, bob);
      try {
        const response = await asBob.command('ai.label.teach', {
          labelId: orgLabel,
          messageId: bobMessage.messageId,
          verdict: 'yes',
          apply: true,
        });
        expect(response).toMatchObject({
          status: 'rejected',
          error: { code: 'forbidden', details: { code: 'organization_label' } },
        });
        const [row] = await handle.db.select().from(labels).where(eq(labels.id, orgLabel));
        expect(row!.definition).toEqual(definition);
        expect(await membership(bobMessage.messageId, orgLabel)).toBeUndefined();

        // A's backfill of the organization label survives B starting (and replacing) theirs.
        await seed(handle, mailbox, h.clock.now, { ageDays: 1 });
        await command('ai.label.backfill', { labelId: orgLabel, confirmedMessages: 1 });
        await asBob.command('ai.label.backfill', { labelId: orgLabel, confirmedMessages: 1 });
        const queued = await queuedBackfills(h);
        expect(queued.map((job) => (job.payload as { userId: string }).userId).sort()).toEqual(
          [h.identity.userId, bob.userId].sort(),
        );
      } finally {
        await asBob.app.close();
      }
    });

    it('keeps a private label of user A invisible to user B', async () => {
      const secret = await label('Secret');
      const bob = await colleague(handle, h.identity.organizationId);
      const bobMailbox = await addMailbox(handle, bob);
      const bobMessage = await seed(handle, bobMailbox, h.clock.now);
      const own = await labelEntity.read(
        contextOf(h.identity),
        { type: 'user', id: h.identity.userId },
        undefined,
        100,
        handle.db as never,
      );
      expect(own.rows.map((r) => r.entityId)).toEqual([secret]);
      const bobs = await labelEntity.read(
        contextOf(bob),
        { type: 'user', id: bob.userId },
        undefined,
        100,
        handle.db as never,
      );
      expect(bobs.rows).toEqual([]);
      const org = await labelEntity.read(
        contextOf(bob),
        { type: 'organization', id: bob.organizationId },
        undefined,
        100,
        handle.db as never,
      );
      expect(org.rows).toEqual([]);
      await expect(
        resolveView(contextOf(bob), handle.db, `label:${secret}`, undefined),
      ).rejects.toMatchObject({
        code: 'not_found',
      });
      // Bob's mail is never asked about Alice's labels.
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const [outcome] = await pass([bobMessage.messageId]);
      expect(outcome).toMatchObject({ status: 'skipped', reason: 'no_labels' });
      expect(classifyCalls()).toHaveLength(0);
      const asBob = await serverAs(h, bob);
      try {
        for (const [scopeType, scopeId] of [
          ['user', bob.userId],
          ['organization', bob.organizationId],
        ]) {
          const snapshot = await asBob.app.inject({
            method: 'GET',
            url: `/v1/snapshot?entity=label&scopeType=${scopeType}&scopeId=${scopeId}`,
          });
          expect(snapshot.statusCode).toBe(200);
          expect(snapshot.json<SnapshotResponse>().rows).toEqual([]);
        }
        const alices = await asBob.app.inject({
          method: 'GET',
          url: `/v1/snapshot?entity=label&scopeType=user&scopeId=${h.identity.userId}`,
        });
        expect(alices.statusCode).toBeGreaterThanOrEqual(400);
        expect(alices.body).not.toContain(secret);
      } finally {
        await asBob.app.close();
      }
    });

    it('matches first-time senders against the owner’s earlier mail', async () => {
      const first = await label('First time', {
        kind: 'filter',
        match: [{ kind: 'firstTimeSender', negated: false }],
      });
      const from = { name: 'New', email: `new-${newId('usr').slice(-6)}@example.org` };
      const earlier = await seed(handle, mailbox, h.clock.now, { from, ageDays: 3 });
      const later = await seed(handle, mailbox, h.clock.now, { from });
      const [a, b] = await pass([earlier.messageId, later.messageId]);
      expect(a).toMatchObject({ status: 'labeled', applied: [first] });
      expect(b).toMatchObject({ status: 'skipped', reason: 'no_labels' });
    });

    it('negates first-time senders: only a sender seen before matches', async () => {
      const known = await label('Known sender', {
        kind: 'filter',
        match: [{ kind: 'firstTimeSender', negated: true }],
      });
      const from = { name: 'New', email: `known-${newId('usr').slice(-6)}@example.org` };
      const earlier = await seed(handle, mailbox, h.clock.now, { from, ageDays: 3 });
      const later = await seed(handle, mailbox, h.clock.now, { from });
      const [a, b] = await pass([earlier.messageId, later.messageId]);
      expect(a).toMatchObject({ status: 'skipped', reason: 'no_labels' });
      expect(b).toMatchObject({ status: 'labeled', applied: [known] });
      expect(await membership(later.messageId, known)).toMatchObject({ assignedBy: 'rule' });
      expect(await membership(earlier.messageId, known)).toBeUndefined();
      expect(classifyCalls()).toHaveLength(0);
    });

    it('stores the probability of an applied AI label on the membership and in thread detail', async () => {
      const receipts = await label('Receipts');
      const message = await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerByName({ Receipts: 0.86 }) });
      const [outcome] = (await pass([message.messageId])) as Labeled[];
      expect(outcome).toMatchObject({ status: 'labeled', applied: [receipts] });
      const row = await membership(message.messageId, receipts);
      expect(row).toMatchObject({ assignedBy: 'ai', runId: outcome!.runId });
      expect(row!.confidence).toBeCloseTo(0.86, 5);
      const [assignment] = rows<{ confidence: number; assigned_by: string; run_id: string }>(
        await handle.db.execute(
          sql`select confidence, assigned_by, run_id from mail.app_label_assignments
               where label_id = ${receipts}`,
        ),
      );
      expect(assignment).toMatchObject({ assigned_by: 'ai', run_id: outcome!.runId });
      expect(Number(assignment!.confidence)).toBeCloseTo(0.86, 5);
      const detail = await h.app.inject({
        method: 'GET',
        url: `/v1/mail/threads/${message.threadId}`,
      });
      expect(detail.statusCode).toBe(200);
      const provenance = detail.json<ThreadDetail>().messages[0]!.labelProvenance!;
      const entry = provenance.find((p) => p.labelId === receipts);
      expect(entry).toMatchObject({ assignedBy: 'ai', runId: outcome!.runId });
      expect(entry!.confidence).toBeCloseTo(0.86, 5);
    });

    it('refuses a preview at the daily token and labeling-call ceilings, before any call', async () => {
      const target = await label('Ceiling preview');
      await seed(handle, mailbox, h.clock.now);
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.5) });
      const usage = async (
        count: number,
        fields: { tier: 'fast' | 'classify'; tokens: number },
      ) => {
        const values = Array.from({ length: count }, () => ({
          id: newId('aiu'),
          organizationId: h.identity.organizationId,
          userId: h.identity.userId,
          tier: fields.tier,
          kind: 'live' as const,
          providerId: provider,
          model: 'fake-fast',
          inputTokens: fields.tokens,
          outputTokens: 0,
          outcome: 'ok' as const,
          createdAt: new Date(h.clock.now),
        }));
        for (let i = 0; i < values.length; i += 500) {
          await handle.db.insert(aiUsage).values(values.slice(i, i + 500));
        }
      };
      const preview = () => h.app.inject({ method: 'GET', url: `/v1/ai/labels/${target}/preview` });

      // Not paused yet: the ceiling itself refuses the call.
      await usage(1, { tier: 'fast', tokens: AI_LIMITS.dailyTokens });
      expect(rows(await handle.db.execute(sql`select * from ai.ai_state`))).toHaveLength(0);
      const tokens = await preview();
      expect(tokens.statusCode).toBe(409);
      expect(tokens.json()).toMatchObject({ details: { code: 'daily_ceiling' } });
      expect(classifyCalls()).toHaveLength(0);

      await resetAi(handle);
      await h.setAi(fakeAiSettings(provider));
      await usage(AI_LIMITS.dailyLabelingCalls, { tier: 'classify', tokens: 1 });
      const calls = await preview();
      expect(calls.statusCode).toBe(409);
      expect(calls.json()).toMatchObject({ details: { code: 'daily_ceiling' } });
      expect(classifyCalls()).toHaveLength(0);
      // Neither refusal recorded a usage row of its own.
      const previews = rows<{ n: number }>(
        await handle.db.execute(
          sql`select count(*)::int as n from ai.ai_usage where kind = 'preview'`,
        ),
      );
      expect(previews[0]!.n).toBe(0);
    });

    it('lists the label presets and refuses provider labels for definitions', async () => {
      const response = await h.app.inject({ method: 'GET', url: '/v1/ai/labels/presets' });
      const { presets } = response.json<LabelPresetList>();
      expect(presets.map((p) => p.key)).toEqual([
        'newsletters',
        'newsletters_filter',
        'receipts',
        'priority',
        'needs_reply',
        'suspicious',
        'expects_reply',
      ]);
      expect(presets.find((p) => p.key === 'expects_reply')).toMatchObject({
        hidden: true,
        definition: { kind: 'ai', appliesTo: 'sent' },
      });
      const [inbox] = await handle.db
        .select({ id: labels.id })
        .from(labels)
        .where(and(eq(labels.mailboxId, mailbox.id), eq(labels.systemId, 'inbox')));
      const refused = await command('mail.label.update', {
        id: inbox!.id,
        definition: aiDefinition('Never'),
      });
      expect(refused).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
      const backfill = await command('ai.label.backfill', {
        labelId: inbox!.id,
        estimateOnly: true,
      });
      expect(backfill).toMatchObject({ status: 'rejected', error: { code: 'forbidden' } });
    });
  });
}
