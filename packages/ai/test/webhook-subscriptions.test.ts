// SPDX-License-Identifier: AGPL-3.0-only

// Webhook subscriptions to pipeline events against the local `FakeWebhookReceiver`, on PGlite and
// Postgres: subscription commands and limits, one signed delivery per event type after the
// pipeline's own processing, the content opt-in, nothing for first sync, backfill, skipped or
// duplicate events, retries and the endpoint's failing and disabled states (the webhook step's
// delivery job, reused), and per-user isolation.
import {
  WebhookEventPayload,
  type WebhookEventRun,
  type WebhookEventType,
  type WebhookSubscription,
} from '@cophrase/contracts';
import { domainEvents, jobs, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  afterMessagesStored,
  createKeyCipher,
  insertSecret,
  newSecretRef,
  seal,
  upsertMessages,
} from '@cophrase/mail';
import { createJobRunner } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiDomainEventSink } from '../src/domain-events.ts';
import { executeAutomation } from '../src/automations/index.ts';
import { webhookEndpoints, webhookSubscriptions } from '../src/schema.ts';
import { FakeWebhookReceiver, answerAll, verifyWebhookSignature } from '../src/testing/index.ts';
import {
  AI_WEBHOOK_JOB,
  WEBHOOK_BACKOFF_MS,
  queueEventDeliveriesTx,
  resetWebhookLimits,
  setWebhookTransport,
} from '../src/webhooks/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  rows,
  type Harness,
} from './helpers.ts';
import {
  addMailbox,
  aiDefinition,
  colleague,
  createLabel,
  drainBackfills,
  seed,
  type Mailbox,
} from './labeling-helpers.ts';
import {
  createAutomation,
  drain,
  emit,
  hostOf,
  resetPipeline,
  ruleRow,
} from './pipeline-helpers.ts';
import { mailWithCommands } from './run-helpers.ts';

const ALL: WebhookEventType[] = [
  'mail.received',
  'mail.sent',
  'automation.run.succeeded',
  'automation.run.failed',
  'ai.proposal.created',
];

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`webhook subscriptions (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let receiver: FakeWebhookReceiver;
    let mailbox: Mailbox;
    const cipher = createKeyCipher(randomBytes(32));

    const createEndpoint = async (path = '/hook') => {
      const id = newId('awh');
      const response = await h.command('ai.webhook.create', {
        id,
        name: `Receiver ${path}`,
        url: receiver.url(path),
      });
      expect(response).toMatchObject({ status: 'applied' });
      return {
        id,
        secret: (response as { result: { signingSecret: string } }).result.signingSecret,
      };
    };
    const subscribe = async (
      endpointId: Id<'awh'>,
      eventTypes: WebhookEventType[] = ALL,
      includeContent = false,
    ) => {
      const id = newId('aws');
      expect(
        await h.command('ai.webhook_subscription.create', {
          id,
          endpointId,
          eventTypes,
          includeContent,
        }),
      ).toMatchObject({ status: 'applied', result: { id, revision: 1 } });
      return id;
    };
    const subscriptionRow = async (id: Id<'aws'>) =>
      (
        await handle.db.select().from(webhookSubscriptions).where(eq(webhookSubscriptions.id, id))
      )[0];
    const endpointRow = async (id: Id<'awh'>) =>
      (await handle.db.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, id)))[0]!;
    const webhookJobs = () =>
      handle.db.select().from(jobs).where(eq(jobs.kind, AI_WEBHOOK_JOB)).orderBy(jobs.createdAt);
    const runJobs = () =>
      createJobRunner({
        db: handle.db,
        jobs: { [AI_WEBHOOK_JOB]: h.ai.module.jobs![AI_WEBHOOK_JOB]! },
      }).drain();
    const dueNow = () =>
      handle.db.execute(
        sql`update public.jobs set run_at = now() - interval '1 second'
             where kind = ${AI_WEBHOOK_JOB} and status = 'queued'`,
      );
    const bodies = () =>
      receiver.requests.map((request) => WebhookEventPayload.parse(JSON.parse(request.body)));
    const snapshot = async (on: { app: Harness['app'] } = h, userId = h.identity.userId) =>
      (
        await on.app.inject({
          method: 'GET',
          url: `/v1/snapshot?entity=webhook_subscription&scopeType=user&scopeId=${userId}`,
        })
      )
        .json<{ rows: { data: WebhookSubscription }[] }>()
        .rows.map((row) => row.data);
    const label = (name: string) =>
      createLabel(
        (type, payload) => h.command(type, payload),
        name,
        aiDefinition(`Is it ${name}?`),
      );
    /** New mail through the pipeline: the event, the drain (labeling and automations). */
    const arrive = async (
      type: 'mail.received' | 'mail.sent' = 'mail.received',
      input: Parameters<typeof seed>[3] = {},
      box: Mailbox = mailbox,
    ) => {
      const message = await seed(handle, box, h.clock.now, input);
      await emit(h, box, type, message);
      await drain(h, box);
      return message;
    };

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      receiver = await FakeWebhookReceiver.start();
      h = await createHarness(handle, { mail: mailWithCommands(), module: { cipher } });
      h.ai.deps.adapters = h.fake.adapters({ nativeClassify: true });
      setWebhookTransport(h.ai.deps, { timeoutMs: 500 });
      const provider = await h.addProvider('openai');
      await h.setAi(fakeAiSettings(provider));
    });
    afterAll(async () => {
      await h?.close();
      await receiver?.close();
      await handle?.close();
    });
    beforeEach(async () => {
      await resetPipeline(handle);
      await handle.db.execute(sql`delete from public.notifications`);
      await handle.db.execute(sql`delete from public.jobs where kind like 'ai.%'`);
      await handle.db.execute(sql`delete from ai.webhook_endpoints`);
      await handle.db.execute(sql`delete from mail.mailboxes`);
      receiver.reset();
      h.fake.reset();
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.1) });
      h.clock.now = Date.now();
      resetWebhookLimits(h.ai.deps);
      mailbox = await addMailbox(handle, h.identity);
    });

    it('creates, updates and deletes subscriptions in the feed, one per endpoint, at most 10', async () => {
      const { id: endpointId } = await createEndpoint();
      const id = await subscribe(endpointId, ['mail.received']);
      expect(await snapshot()).toEqual([
        {
          id,
          endpointId,
          eventTypes: ['mail.received'],
          includeContent: false,
          lastDelivery: null,
          createdAt: expect.any(String) as string,
          revision: 1,
          settingsRevision: 1,
        },
      ]);
      // One per endpoint; an unknown endpoint; bad event type lists.
      expect(
        await h.command('ai.webhook_subscription.create', {
          id: newId('aws'),
          endpointId,
          eventTypes: ['mail.sent'],
        }),
      ).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'subscription_exists', id } },
      });
      expect(
        await h.command('ai.webhook_subscription.create', {
          id: newId('aws'),
          endpointId: newId('awh'),
          eventTypes: ['mail.sent'],
        }),
      ).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      for (const eventTypes of [[], ['mail.received', 'mail.received'], ['calendar.changed']]) {
        expect(
          await h.command('ai.webhook_subscription.create', {
            id: newId('aws'),
            endpointId: (await createEndpoint()).id,
            eventTypes,
          }),
          JSON.stringify(eventTypes),
        ).toMatchObject({ code: 'bad_request' });
      }

      // Update with a revision check.
      expect(
        await h.command('ai.webhook_subscription.update', {
          id,
          expectedRevision: 1,
          eventTypes: ['mail.received', 'mail.sent'],
          includeContent: true,
        }),
      ).toMatchObject({ status: 'applied', result: { revision: 2 } });
      expect(
        await h.command('ai.webhook_subscription.update', {
          id,
          expectedRevision: 1,
          includeContent: false,
        }),
      ).toMatchObject({ status: 'rejected', error: { code: 'conflict' } });
      expect((await snapshot())[0]).toMatchObject({
        eventTypes: ['mail.received', 'mail.sent'],
        includeContent: true,
        revision: 2,
        settingsRevision: 2,
      });

      // At most 10 per user.
      await handle.db.execute(sql`delete from ai.webhook_endpoints`);
      for (let i = 0; i < 10; i += 1) await subscribe((await createEndpoint()).id);
      expect(
        await h.command('ai.webhook_subscription.create', {
          id: newId('aws'),
          endpointId: (await createEndpoint()).id,
          eventTypes: ['mail.received'],
        }),
      ).toMatchObject({
        status: 'rejected',
        error: { code: 'conflict', details: { code: 'subscription_limit' } },
      });

      // Deleting a subscription, and an endpoint with its subscription, both reach the feed.
      const [first, second] = await snapshot();
      expect(await h.command('ai.webhook_subscription.delete', { id: first!.id })).toMatchObject({
        status: 'applied',
      });
      expect(await h.command('ai.webhook.delete', { id: second!.endpointId })).toMatchObject({
        status: 'applied',
      });
      expect(await subscriptionRow(second!.id)).toBeUndefined();
      const deletes = rows<{ entity_id: string }>(
        await handle.db.execute(
          sql`select entity_id from public.changes
               where entity = 'webhook_subscription' and op = 'delete'`,
        ),
      ).map((row) => row.entity_id);
      expect(deletes).toEqual(expect.arrayContaining([first!.id, second!.id]));
      expect(await snapshot()).toHaveLength(8);
      expect(await h.command('ai.webhook_subscription.delete', { id: first!.id })).toMatchObject({
        status: 'rejected',
        error: { code: 'not_found' },
      });
    });

    it('delivers mail.received and mail.sent after labeling, signed, metadata only, never blocking the drain', async () => {
      const { id: endpointId, secret } = await createEndpoint();
      const subscriptionId = await subscribe(endpointId, ['mail.received', 'mail.sent']);
      const urgent = await label('Urgent');
      h.fake.reset();
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      const received = await arrive('mail.received', { body: 'Hello there' });
      // Queued with the event's settle; the drain itself sent nothing.
      expect(receiver.requests).toHaveLength(0);
      expect(await webhookJobs()).toHaveLength(1);
      const sent = await arrive('mail.sent');
      expect(await runJobs()).toBe(2);
      expect(receiver.requests).toHaveLength(2);
      for (const request of receiver.requests) {
        expect(verifyWebhookSignature(request, secret)).toBe(true);
      }
      const [first, second] = bodies();
      expect(first).toMatchObject({
        version: 1,
        type: 'mail.received',
        id: receiver.requests[0]!.headers['webhook-id'],
        subscriptionId,
        message: {
          id: received.messageId,
          threadId: received.threadId,
          mailboxId: mailbox.id,
          // After the labeling pass: the AI label is on the message.
          labelIds: expect.arrayContaining([urgent]) as string[],
        },
        run: null,
        proposal: null,
      });
      for (const field of ['from', 'to', 'cc', 'subject', 'date', 'text']) {
        expect(first!.message).not.toHaveProperty(field);
      }
      expect(receiver.requests[0]!.body).not.toContain('Hello there');
      expect(second).toMatchObject({ type: 'mail.sent', message: { id: sent.messageId } });
      expect((await snapshot())[0]!.lastDelivery).toMatchObject({
        eventType: 'mail.sent',
        outcome: 'delivered',
        statusCode: 200,
        errorCode: null,
      });
      // No finished attempt keeps the body.
      expect((await webhookJobs()).every((job) => !('body' in (job.payload as object)))).toBe(true);

      // A subscription to mail.sent only gets nothing for received mail.
      await h.command('ai.webhook_subscription.update', {
        id: subscriptionId,
        eventTypes: ['mail.sent'],
      });
      receiver.reset();
      await arrive('mail.received');
      expect(await webhookJobs()).toHaveLength(2);
    });

    it('sends headers and text only with includeContent, per subscription', async () => {
      const plain = await createEndpoint('/plain');
      const full = await createEndpoint('/full');
      await subscribe(plain.id, ['mail.received'], false);
      await subscribe(full.id, ['mail.received'], true);
      await arrive('mail.received', {
        subject: 'Quarterly numbers',
        body: 'Line one.\n\nOn Mon, Bob wrote:\n> quoted secret',
      });
      await runJobs();
      const [withContent] = receiver.received('/full');
      const [without] = receiver.received('/plain');
      const content = WebhookEventPayload.parse(JSON.parse(withContent!.body));
      expect(content.message).toMatchObject({
        from: 'Alice Example <alice@example.com>',
        to: [mailbox.address],
        subject: 'Quarterly numbers',
      });
      expect(content.message!.text!.startsWith('Line one.')).toBe(true);
      expect(content.message!.text).not.toContain('quoted secret');
      expect(without!.body).not.toContain('Quarterly numbers');
      expect(verifyWebhookSignature(withContent!, full.secret)).toBe(true);
      expect(verifyWebhookSignature(without!, plain.secret)).toBe(true);
      expect(withContent!.headers['webhook-id']).not.toBe(without!.headers['webhook-id']);
      // Delivered: the opted-in content is not kept in any job row.
      expect(JSON.stringify((await webhookJobs()).map((job) => job.payload))).not.toContain(
        'Quarterly numbers',
      );
    });

    it('delivers automation run and proposal events', async () => {
      const { id: endpointId, secret } = await createEndpoint();
      await subscribe(endpointId, [
        'automation.run.succeeded',
        'automation.run.failed',
        'ai.proposal.created',
      ]);
      const starred = await createAutomation(h, {
        name: 'Star all',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'star', starred: true }],
        mode: 'auto',
      });
      const suggested = await createAutomation(h, {
        name: 'Suggest archive',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'archive' }],
      });
      // A step to a turned-off endpoint fails the run.
      const off = await createEndpoint('/off');
      const failing = await createAutomation(h, {
        name: 'Notify a turned-off hook',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'webhook', endpointId: off.id, includeContent: false }],
        mode: 'auto',
      });
      await h.command('ai.webhook.update', { id: off.id, status: 'disabled' });
      const message = await arrive();
      await runJobs();
      const received = receiver.received('/hook');
      for (const request of received) expect(verifyWebhookSignature(request, secret)).toBe(true);
      const events = received.map((request) => WebhookEventPayload.parse(JSON.parse(request.body)));
      expect(events.map((event) => event.type).sort()).toEqual([
        'ai.proposal.created',
        'automation.run.failed',
        'automation.run.succeeded',
        'automation.run.succeeded',
      ]);
      const succeeded = events.filter((event) => event.type === 'automation.run.succeeded');
      expect(succeeded.map((event) => event.run!.automationId).sort()).toEqual(
        [starred, suggested].sort(),
      );
      expect(succeeded[0]!.run).toMatchObject({
        state: 'succeeded',
        trigger: 'mail.received',
        errorCode: null,
      });
      const failed = events.find((event) => event.type === 'automation.run.failed')!;
      expect(failed.run).toMatchObject({ automationId: failing, state: 'failed' });
      expect(failed.run!.errorCode).toEqual(expect.any(String));
      const proposal = events.find((event) => event.type === 'ai.proposal.created')!;
      expect(proposal.proposal).toMatchObject({
        automationId: suggested,
        kind: 'command',
        threadId: message.threadId,
      });
      expect(proposal.message).toBeNull();
      expect(receiver.received('/off')).toHaveLength(0);

      // A manual run (run now) is an automation run too; running it again adds nothing.
      receiver.reset();
      const commandId = newId('cmd');
      const runNow = async () =>
        executeAutomation(
          h.ai.deps,
          await ruleRow(h, starred),
          { kind: 'manual', commandId, threadId: message.threadId },
          { host: hostOf(h) },
        );
      await runNow();
      await runNow();
      await runJobs();
      expect(bodies().map((body) => [body.type, body.run!.trigger])).toEqual([
        ['automation.run.succeeded', 'manual'],
      ]);
    });

    it('delivers nothing for first sync, backfill, skipped or repeated events', async () => {
      const { id: endpointId } = await createEndpoint();
      await subscribe(endpointId);
      await createAutomation(h, {
        name: 'Star all',
        trigger: { kind: 'mail.received' },
        steps: [{ kind: 'star', starred: true }],
        mode: 'auto',
      });

      // First sync: stored by the ingest hooks with `incremental: false` writes no event.
      const providerMessageId = `first-${newId('msg').slice(-8)}`;
      const message = {
        providerMessageId,
        providerThreadId: `t-${providerMessageId}`,
        rfcMessageId: `<${providerMessageId}@example.com>`,
        inReplyTo: null,
        references: [],
        from: { name: 'Alice Example', email: 'alice@example.com' },
        to: [{ email: mailbox.address }],
        cc: [],
        bcc: [],
        replyTo: [],
        subject: 'From the first sync',
        snippet: 'Old mail',
        internalDate: new Date(h.clock.now - 86_400_000),
        unread: true,
        starred: false,
        draft: false,
        attachments: [],
        sizeEstimate: 1000,
        providerVersion: null,
        placements: [{ folderProviderId: 'INBOX' }],
      } as Parameters<typeof upsertMessages>[2][number];
      await handle.db.transaction(async (tx) => {
        const result = await upsertMessages(tx, mailbox, [message]);
        await afterMessagesStored(tx, mailbox, {
          messages: [message],
          messageIds: result.messageIds,
          insertedIds: result.insertedIds,
          incremental: false,
          domainEvents: aiDomainEventSink,
        });
      });
      expect(await handle.db.select().from(domainEvents)).toHaveLength(0);
      await drain(h, mailbox);

      // Backfill: a confirmed reprocessing of old mail labels it and raises nothing.
      const target = await label('Target');
      await seed(handle, mailbox, h.clock.now, { ageDays: 2 });
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      expect(
        await h.command('ai.label.backfill', { labelId: target, confirmedMessages: 2 }),
      ).toMatchObject({ status: 'applied', result: { status: 'started' } });
      await drainBackfills(h);

      // Backlog (written more than 3 days ago) is skipped, not delivered.
      const old = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', old);
      await handle.db
        .update(domainEvents)
        .set({ createdAt: new Date(Date.now() - 4 * 86_400_000) })
        .where(eq(domainEvents.state, 'pending'));
      await drain(h, mailbox);
      expect(await webhookJobs()).toHaveLength(0);

      // The same message twice in one batch: one delivery of each kind.
      const twice = await seed(handle, mailbox, h.clock.now);
      await emit(h, mailbox, 'mail.received', twice, twice);
      await drain(h, mailbox);
      const types = (await webhookJobs()).map(
        (job) => (job.payload as { eventType: string }).eventType,
      );
      expect(types.sort()).toEqual(['automation.run.succeeded', 'mail.received']);
    });

    it('reuses the delivery job: retries with the same id and bytes, 410 disables, three failures mark failing', async () => {
      const { id: endpointId } = await createEndpoint();
      const subscriptionId = await subscribe(endpointId, ['mail.received']);
      receiver.replies({ status: 500 }, { status: 200 });
      await arrive();
      await runJobs();
      expect((await subscriptionRow(subscriptionId))!.lastDelivery).toMatchObject({
        outcome: 'retrying',
        statusCode: 500,
        errorCode: 'http_500',
      });
      const queued = (await webhookJobs()).filter((job) => job.status === 'queued');
      expect(queued).toHaveLength(1);
      expect(queued[0]!.runAt.getTime()).toBe(h.clock.now + WEBHOOK_BACKOFF_MS[0]!);
      await dueNow();
      h.clock.now += 60_000;
      await runJobs();
      expect(receiver.requests).toHaveLength(2);
      expect(new Set(receiver.requests.map((r) => r.headers['webhook-id'])).size).toBe(1);
      expect(new Set(receiver.requests.map((r) => r.body)).size).toBe(1);
      expect((await subscriptionRow(subscriptionId))!.lastDelivery).toMatchObject({
        outcome: 'delivered',
        statusCode: 200,
      });

      // Three failed deliveries in a row: failing, with one notice.
      receiver.reset();
      receiver.always({ status: 400 });
      h.clock.now = Date.now();
      for (let i = 0; i < 3; i += 1) await arrive();
      await runJobs();
      expect(await endpointRow(endpointId)).toMatchObject({
        status: 'failing',
        consecutiveFailures: 3,
        lastErrorCode: 'http_400',
      });
      const notices = rows<{ data: { kind: string } }>(
        await handle.db.execute(sql`select data from public.notifications`),
      ).filter((row) => row.data.kind === 'webhook_failing');
      expect(notices).toHaveLength(1);

      // 410 disables the endpoint; later events queue nothing for it.
      receiver.reset();
      receiver.reply({ status: 410 });
      await arrive();
      await runJobs();
      expect((await endpointRow(endpointId)).status).toBe('disabled');
      expect((await subscriptionRow(subscriptionId))!.lastDelivery).toMatchObject({
        outcome: 'failed',
        statusCode: 410,
        errorCode: 'gone',
      });
      const before = (await webhookJobs()).length;
      await arrive();
      expect(await webhookJobs()).toHaveLength(before);
    });

    it("never delivers another user's events", async () => {
      const mine = await createEndpoint();
      const mySubscription = await subscribe(mine.id);
      // A colleague in the same organization, with their own endpoint and subscription.
      const bob = await colleague(handle, h.identity.organizationId);
      const bobEndpoint = newId('awh');
      const bobSubscription = newId('aws');
      const sealed = await seal(
        cipher,
        newSecretRef({
          organizationId: bob.organizationId,
          owner: bob.userId,
          kind: 'ai.webhook_signing',
        }),
        { v: 1, secret: `whsec_${randomBytes(32).toString('base64')}` },
      );
      await handle.db.transaction(async (tx) => {
        const signingSecretId = await insertSecret(tx, sealed);
        await tx.insert(webhookEndpoints).values({
          id: bobEndpoint,
          organizationId: bob.organizationId,
          userId: bob.userId,
          name: 'Bob',
          url: receiver.url('/bob'),
          signingSecretId,
          revision: 1,
        });
        await tx.insert(webhookSubscriptions).values({
          id: bobSubscription,
          organizationId: bob.organizationId,
          userId: bob.userId,
          endpointId: bobEndpoint,
          eventTypes: ALL,
          revision: 1,
        });
      });
      const bobBox = await addMailbox(handle, bob);
      await arrive('mail.received', {}, bobBox);
      await arrive('mail.received');
      const queuedFor = (await webhookJobs()).map(
        (job) => (job.payload as { subscriptionId: string }).subscriptionId,
      );
      expect(queuedFor.sort()).toEqual([bobSubscription, mySubscription].sort());
      await runJobs();
      expect(receiver.received('/hook')).toHaveLength(1);
      expect(receiver.received('/bob')).toHaveLength(1);
      const mineBody = WebhookEventPayload.parse(JSON.parse(receiver.received('/hook')[0]!.body));
      expect(mineBody.message!.mailboxId).toBe(mailbox.id);

      // Queuing reads subscriptions by organization and user.
      await handle.db.transaction(async (tx) => {
        expect(
          await queueEventDeliveriesTx(tx, {
            organizationId: h.identity.organizationId,
            userId: newId('usr'),
            type: 'mail.received',
            key: 'nobody',
            occurredAt: new Date(),
            now: h.clock.now,
            parts: () => Promise.resolve({}),
          }),
        ).toBe(0);
      });
      // Neither sees nor changes the other's subscriptions.
      expect((await snapshot()).map((s) => s.id)).toEqual([mySubscription]);
      expect(
        await h.command('ai.webhook_subscription.update', {
          id: bobSubscription,
          eventTypes: ['mail.sent'],
        }),
      ).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      expect(
        await h.command('ai.webhook_subscription.create', {
          id: newId('aws'),
          endpointId: bobEndpoint,
          eventTypes: ['mail.sent'],
        }),
      ).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      expect(
        await h.command('ai.webhook_subscription.delete', { id: bobSubscription }),
      ).toMatchObject({ status: 'rejected', error: { code: 'not_found' } });
      expect(
        (
          await handle.db
            .select()
            .from(webhookSubscriptions)
            .where(
              and(
                eq(webhookSubscriptions.id, bobSubscription),
                eq(webhookSubscriptions.userId, bob.userId),
              ),
            )
        )[0]?.eventTypes,
      ).toEqual(ALL);
    });

    it('saves with the settings revision while deliveries record, never a conflict', async () => {
      const { id: endpointId } = await createEndpoint();
      const id = await subscribe(endpointId, ['mail.received']);
      const before = (await snapshot())[0]!;
      await arrive();
      await arrive();
      await runJobs();
      const after = (await snapshot())[0]!;
      // Delivery records move the feed revision only.
      expect(after.revision).toBeGreaterThan(before.revision);
      expect(after.settingsRevision).toBe(before.settingsRevision);
      expect(
        await h.command('ai.webhook_subscription.update', {
          id,
          expectedRevision: before.settingsRevision,
          eventTypes: ['mail.received', 'mail.sent'],
        }),
      ).toMatchObject({ status: 'applied', result: { revision: before.settingsRevision + 1 } });
    });

    it('cancels queued deliveries when content is turned off or the subscription is deleted', async () => {
      const { id: endpointId } = await createEndpoint();
      const id = await subscribe(endpointId, ['mail.received'], true);
      await arrive('mail.received', { subject: 'Content to withdraw' });
      expect(
        await h.command('ai.webhook_subscription.update', { id, includeContent: false }),
      ).toMatchObject({ status: 'applied' });
      const cancelled = await webhookJobs();
      expect(cancelled.map((job) => [job.status, job.lastError])).toEqual([
        ['failed', 'subscription_changed'],
      ]);
      expect(JSON.stringify(cancelled.map((job) => job.payload))).not.toContain(
        'Content to withdraw',
      );
      expect(await runJobs()).toBe(0);
      expect(receiver.requests).toHaveLength(0);

      // Without content, deliveries queue again; deleting the subscription cancels them too.
      await arrive();
      expect(await h.command('ai.webhook_subscription.delete', { id })).toMatchObject({
        status: 'applied',
      });
      expect((await webhookJobs()).every((job) => job.status === 'failed')).toBe(true);
      await runJobs();
      expect(receiver.requests).toHaveLength(0);

      // A retry queued before content was turned off is not sent with it.
      const second = await subscribe(endpointId, ['mail.received'], true);
      receiver.reply({ status: 503 });
      await arrive();
      await runJobs();
      expect(receiver.requests).toHaveLength(1);
      // The retry is queued; turning content off cancels it before it is due.
      expect(
        await h.command('ai.webhook_subscription.update', { id: second, includeContent: false }),
      ).toMatchObject({ status: 'applied' });
      await dueNow();
      await runJobs();
      expect(receiver.requests).toHaveLength(1);
    });

    it('never fails the event when a payload cannot be built', async () => {
      const { id: endpointId } = await createEndpoint();
      await subscribe(endpointId);
      const event = {
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        occurredAt: new Date(),
        now: h.clock.now,
      };
      const queued = await handle.db.transaction(async (tx) => [
        // A message part that throws: sent with `message: null`.
        await queueEventDeliveriesTx(tx, {
          ...event,
          type: 'mail.received',
          key: 'throws',
          parts: () => Promise.reject(new Error('no thread')),
        }),
        // A run part that does not match the contract: sent without it.
        await queueEventDeliveriesTx(tx, {
          ...event,
          type: 'automation.run.failed',
          key: 'invalid',
          parts: () => Promise.resolve({ run: { id: 'not-a-run' } as unknown as WebhookEventRun }),
        }),
      ]);
      expect(queued).toEqual([1, 1]);
      await runJobs();
      expect(bodies().map((body) => [body.type, body.message, body.run])).toEqual([
        ['mail.received', null, null],
        ['automation.run.failed', null, null],
      ]);
    });

    it.runIf(driver.name === 'postgres')(
      'records deliveries while the user edits the subscription, without deadlocks',
      async () => {
        const { id: endpointId } = await createEndpoint();
        const id = await subscribe(endpointId, ['mail.received']);
        await handle.db.transaction(async (tx) => {
          for (let i = 0; i < 12; i += 1) {
            await queueEventDeliveriesTx(tx, {
              organizationId: h.identity.organizationId,
              userId: h.identity.userId,
              type: 'mail.received',
              key: `stress-${i}`,
              occurredAt: new Date(),
              now: h.clock.now,
              parts: () => Promise.resolve({ message: null }),
            });
          }
        });
        receiver.always({ status: 500 });
        const runner = () =>
          createJobRunner({
            db: handle.db,
            jobs: { [AI_WEBHOOK_JOB]: h.ai.module.jobs![AI_WEBHOOK_JOB]! },
          }).drain();
        const edits = Array.from({ length: 12 }, (_, i) =>
          h.command('ai.webhook_subscription.update', {
            id,
            eventTypes: i % 2 === 0 ? ['mail.received', 'mail.sent'] : ['mail.received'],
          }),
        );
        const [ran, again, ...answers] = await Promise.all([runner(), runner(), ...edits]);
        expect(ran + again).toBe(12);
        for (const answer of answers) expect(answer).toMatchObject({ status: 'applied' });
        const attempts = (await webhookJobs()).filter((job) => job.status !== 'queued');
        expect(attempts.every((job) => job.status === 'succeeded')).toBe(true);
        expect((await subscriptionRow(id))!.settingsRevision).toBe(13);
      },
    );

    it('reports the capability', async () => {
      const capabilities = (await h.app.inject({ method: 'GET', url: '/v1/capabilities' })).json<{
        capabilities: { ai: { webhookSubscriptions: boolean } };
      }>();
      expect(capabilities.capabilities.ai.webhookSubscriptions).toBe(true);
    });
  });
}
