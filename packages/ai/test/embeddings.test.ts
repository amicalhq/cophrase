// SPDX-License-Identifier: AGPL-3.0-only

// Semantic search against the fake provider's embeddings, on PGlite and Postgres: configure
// (opt-in, 768-dimension probe, refusals), the live mode (new mail only, quoted history stripped,
// chunk limits, `embedding` usage, its own daily ceiling), the confirmed bulk index (estimate,
// exempt from the ceiling, `embeddingMaxChunks`, pause, HNSW index on completion), model change
// and disable, the deletion cascades (message, racing delete, mailbox), per-user isolation,
// retrieval ranking with synonyms, hybrid `search_mail` in Ask AI (untrusted, cited), one job
// for both modes (no message embedded twice), the drain's ensure and the heal job.
import { AI_LIMITS, type CommandResponse, type EmbeddingModel } from '@cophrase/contracts';
import { jobs, userSettings, type DatabaseHandle } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { accessibleMailboxes } from '@cophrase/mail';
import { mailboxes, messages } from '@cophrase/mail/schema';
import { createJobRunner } from '@cophrase/server';
import { APICallError } from 'ai';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { aiLifecycle } from '../src/lifecycle.ts';
import { startChat } from '../src/chat/index.ts';
import {
  AI_EMBED_JOB,
  CHUNK_CHARS,
  ensureEmbedJobTx,
  ensureHnswIndex,
  hnswIndexState,
  healEmbeddings,
  messageChunks,
  REFUSED_CHUNK,
  reciprocalRankFusion,
  runEmbedding,
  semanticThreads,
  VECTOR_PLAN,
  vectorChunks,
  vectorChunksSql,
} from '../src/embeddings/index.ts';
import { drainMailbox } from '../src/pipeline/index.ts';
import { dailyUsage, vendorRefusedModel } from '../src/runtime/index.ts';
import { aiRuns, aiUsage, embeddingModels, embeddings } from '../src/schema.ts';
import { FAKE_EMBEDDING_MODEL } from '../src/testing/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  resetAi,
  rows,
  type Harness,
} from './helpers.ts';
import { addMailbox, colleague, seed, serverAs, type Mailbox } from './labeling-helpers.ts';
import { emit, hostOf } from './pipeline-helpers.ts';
import { mailWithCommands } from './run-helpers.ts';
import { requestContext } from './skills-helpers.ts';

const ACK = { semanticSearch: { acknowledgedAt: '2026-01-01T00:00:00.000Z' } };

describe('vendor refusals of a model', () => {
  const refusal = (statusCode: number, message: string) =>
    new APICallError({
      message,
      url: 'https://vendor.invalid/v1/embeddings',
      requestBodyValues: {},
      statusCode,
      isRetryable: false,
    });
  it('tells a refused model from a refused key', () => {
    expect(
      vendorRefusedModel(
        refusal(403, 'You are not allowed to generate embeddings from this model'),
      ),
    ).toBe(true);
    expect(vendorRefusedModel(refusal(401, 'Incorrect API key provided'))).toBe(false);
    expect(
      vendorRefusedModel(
        refusal(
          403,
          'You have insufficient permissions for this operation. Missing scopes: model.request',
        ),
      ),
    ).toBe(false);
    expect(vendorRefusedModel(refusal(403, 'Project does not have access to model x'))).toBe(false);
    expect(vendorRefusedModel(new Error('model'))).toBe(false);
  });
});

describe('message chunks', () => {
  it('strips quoted history and the signature and keeps at most 4 chunks of 512 tokens', () => {
    const chunks = messageChunks({
      subject: 'Plans',
      from: { name: 'Ann', email: 'ann@example.com' },
      snippet: 'snippet',
      body: {
        text:
          'See you Friday.\n-- \nAnn, Head of Things\n\n' +
          'On Mon, Bob wrote:\n> the quoted secret',
      },
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toContain('Subject: Plans');
    expect(chunks[0]!.text).toContain('See you Friday.');
    expect(chunks[0]!.text).not.toMatch(/Head of Things|quoted secret/);
    const long = messageChunks({
      subject: 'Long',
      from: null,
      snippet: '',
      body: { text: 'word '.repeat(20_000) },
    });
    expect(long).toHaveLength(4);
    for (const chunk of long) expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_CHARS);
    // Empty bodies still give one chunk (subject and snippet).
    expect(
      messageChunks({ subject: 'S', from: null, snippet: 'only a snippet', body: null }),
    ).toHaveLength(1);
  });

  it('merges ranked lists by reciprocal rank fusion', () => {
    expect(
      reciprocalRankFusion([
        ['a', 'b', 'c'],
        ['c', 'd'],
      ]),
    ).toEqual(['c', 'a', 'b', 'd']);
    expect(reciprocalRankFusion([['a', 'b'], []])).toEqual(['a', 'b']);
  });
});

for (const driver of DRIVERS) {
  describe.skipIf(!driver.enabled)(`embeddings (${driver.name})`, () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let provider: Id<'aip'>;
    let mailbox: Mailbox;

    const owner = () => ({ organizationId: h.identity.organizationId, userId: h.identity.userId });

    beforeAll(async () => {
      handle = await createAiDatabase(driver);
      h = await createHarness(handle, { mail: mailWithCommands() });
      provider = await h.addProvider('openai');
      mailbox = await addMailbox(handle, h.identity);
    });

    afterAll(async () => {
      await h?.close();
      await handle?.close();
    });

    beforeEach(async () => {
      // Real time: job run times compare against the database clock.
      h.clock.now = Date.now();
      h.fake.reset();
      h.fake.embeddingConcepts({ invoice: ['invoice', 'bill', 'receipt'] });
      await resetAi(handle);
      await handle.db.execute(sql`delete from ai.embedding_models`);
      await handle.db.execute(sql`delete from ai.ai_runs`);
      await handle.db.execute(sql`delete from public.domain_events`);
      await handle.db.execute(sql`delete from mail.messages`);
      await handle.db.execute(sql`delete from mail.threads`);
      await h.setAi(fakeAiSettings(provider, { overrides: ACK }));
    });

    const configure = (model = FAKE_EMBEDDING_MODEL, extra: object = {}) =>
      h.command('ai.embedding.configure', { providerId: provider, model, ...extra });

    async function configured(): Promise<EmbeddingModel> {
      const response = await configure();
      expect(response.status).toBe('applied');
      return (response as Extract<CommandResponse, { status: 'applied' }>).result as EmbeddingModel;
    }

    const runner = () =>
      createJobRunner({
        db: handle.db,
        jobs: { [AI_EMBED_JOB]: h.ai.module.jobs![AI_EMBED_JOB]! },
        runCommand: h.app.cophrase.runCommand,
        deriveCommandId: h.app.cophrase.deriveCommandId,
      });
    const drainJobs = () => runner().drain();

    /**
     * A message; old-dated ones (`ageDays` > 0) were ingested a day ago unless `fresh` (mail
     * delivered late, or new to the app), so live mode leaves them to the bulk index.
     */
    async function message(subject: string, body: string, ageDays = 0, fresh = false) {
      const seeded = await seed(handle, mailbox, h.clock.now, { subject, body, ageDays });
      if (ageDays > 0 && !fresh) await backdate(seeded.messageId);
      return seeded;
    }

    async function backdate(messageId: Id<'msg'>) {
      await handle.db.execute(
        sql`update mail.messages set updated_at = now() - interval '1 day' where id = ${messageId}`,
      );
    }

    async function embeddedMessages(): Promise<Id<'msg'>[]> {
      const found = await handle.db
        .selectDistinct({ messageId: embeddings.messageId })
        .from(embeddings);
      return found.map((row) => row.messageId);
    }

    const embedValues = () => h.fake.callsOf('embed').flatMap((call) => call.values ?? []);

    async function modelRow() {
      const [row] = await handle.db.select().from(embeddingModels);
      return row;
    }

    async function embedJobs() {
      return handle.db.select().from(jobs).where(eq(jobs.kind, AI_EMBED_JOB));
    }

    it('configures only after the opt-in, and refuses models without 768 dimensions', async () => {
      await h.setAi(fakeAiSettings(provider));
      const notAcked = await configure();
      expect(notAcked).toMatchObject({ status: 'rejected' });
      expect(JSON.stringify(notAcked)).toContain('not_acknowledged');
      await h.setAi(fakeAiSettings(provider, { overrides: ACK }));

      const fixed = await configure('fake-embed-1024');
      expect(fixed.status).toBe('rejected');
      expect(JSON.stringify(fixed)).toContain('unsupported_model');
      const anthropic = await h.addProvider('anthropic');
      const refused = await h.command('ai.embedding.configure', {
        providerId: anthropic,
        model: 'any',
      });
      expect(JSON.stringify(refused)).toContain('unsupported_model');
      expect(await modelRow()).toBeUndefined();

      const model = await configured();
      expect(model).toMatchObject({ state: 'ready', dimensions: 768, model: FAKE_EMBEDDING_MODEL });
      // The probe asked for 768 dimensions and carried no mail.
      expect(h.fake.callsOf('embed').at(-1)).toMatchObject({ dimensions: 768 });
    });

    it('refuses a chat model the vendor will not embed with as unsupported, not as a bad key', async () => {
      await h.setAi(fakeAiSettings(provider, { overrides: ACK }));
      // OpenAI answers an embedding request for a chat model with a 403 about the model.
      h.fake.on({ kind: 'embed', model: 'fake-standard' }).reply({ error: 'model_forbidden' });
      const chatModel = await configure('fake-standard');
      expect(chatModel).toMatchObject({
        status: 'rejected',
        error: { code: 'bad_request', details: { code: 'unsupported_model' } },
      });
      // A refused key is still reported as one.
      h.fake.on({ kind: 'embed', model: 'fake-embed' }).reply({ error: 'auth' });
      const badKey = await configure();
      expect(badKey).toMatchObject({
        status: 'rejected',
        error: { details: { code: 'provider_auth' } },
      });
      expect(await modelRow()).toBeUndefined();
    });

    it('embeds new mail live (quoted history stripped) and leaves older mail to the bulk index', async () => {
      const fresh = await message(
        'Lunch',
        'Shall we meet at noon?\n\nOn Tue, Bob wrote:\n> old quoted secret',
      );
      const old = await message('Archive', 'An old note', 30);
      await configured();
      h.fake.reset();
      await drainJobs();
      expect(await embeddedMessages()).toEqual([fresh.messageId]);
      expect(embedValues().join('\n')).not.toContain('old quoted secret');
      expect(embedValues().join('\n')).toContain('Shall we meet at noon?');
      const usage = await handle.db.select().from(aiUsage).where(eq(aiUsage.tier, 'embedding'));
      expect(usage.length).toBeGreaterThan(0);
      expect(usage.every((row) => row.kind === 'live' && row.model === FAKE_EMBEDDING_MODEL)).toBe(
        true,
      );
      const runs = await handle.db.select().from(aiRuns);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ initiator: 'indexing', task: 'embed', state: 'succeeded' });
      // Embedding tokens never count toward the skill ceiling.
      expect((await dailyUsage(handle.db, owner(), new Date(0))).tokens).toBe(0);
      expect(await embeddedMessages()).not.toContain(old.messageId);
    });

    it('stops live embedding at the daily embedding ceiling without pausing AI', async () => {
      await configured();
      await handle.db.insert(aiUsage).values({
        id: newId('aiu'),
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        tier: 'embedding',
        kind: 'live',
        model: FAKE_EMBEDDING_MODEL,
        inputTokens: AI_LIMITS.embeddingDailyTokens,
        outcome: 'ok',
        createdAt: new Date(h.clock.now),
      });
      await message('New', 'Fresh mail');
      h.fake.reset();
      await drainJobs();
      expect(h.fake.callsOf('embed')).toEqual([]);
      expect(await embeddedMessages()).toEqual([]);
      const [waiting] = await embedJobs().then((list) => list.filter((j) => j.status === 'queued'));
      expect(waiting!.runAt.getTime()).toBeGreaterThan(Date.now());
      const state = rows<{ n: number }>(
        await handle.db.execute(
          sql`select count(*)::int as n from ai.ai_state where paused_reason is not null`,
        ),
      );
      expect(state[0]!.n).toBe(0);
    });

    it('runs a confirmed bulk index over the window, exempt from the ceiling, then builds HNSW', async () => {
      const ids = [];
      for (let i = 0; i < 4; i += 1)
        ids.push((await message(`Old ${i}`, `Note ${i}`, 10 + i)).messageId);
      const outside = await message('Ancient', 'Too old', 400);
      await configured();
      await drainJobs();
      expect(await embeddedMessages()).toEqual([]);
      await handle.db.insert(aiUsage).values({
        id: newId('aiu'),
        organizationId: h.identity.organizationId,
        userId: h.identity.userId,
        tier: 'embedding',
        kind: 'live',
        model: FAKE_EMBEDDING_MODEL,
        inputTokens: AI_LIMITS.embeddingDailyTokens,
        outcome: 'ok',
        createdAt: new Date(h.clock.now),
      });

      const estimate = await h.command('ai.embedding.index', { estimateOnly: true });
      expect(estimate).toMatchObject({
        status: 'applied',
        result: { status: 'estimate', estimate: { messages: 4, chunks: 4 } },
      });
      expect(
        (estimate as { result: { estimate: { estimatedTokens: number } } }).result.estimate
          .estimatedTokens,
      ).toBeGreaterThan(0);
      expect(await h.command('ai.embedding.index', {})).toMatchObject({
        status: 'applied',
        result: { status: 'started' },
      });
      expect((await modelRow())!.state).toBe('indexing');
      await drainJobs();
      expect((await embeddedMessages()).sort()).toEqual([...ids].sort());
      expect(await embeddedMessages()).not.toContain(outside.messageId);
      expect((await modelRow())!.state).toBe('ready');
      // HNSW on Postgres only; the embedded runtime keeps the exact scan.
      expect(await hnswIndexState(handle.db)).toBe(
        driver.name === 'postgres' ? 'valid' : 'missing',
      );
      const kinds = await handle.db
        .selectDistinct({ kind: aiUsage.kind })
        .from(aiUsage)
        .where(and(eq(aiUsage.tier, 'embedding'), sql`${aiUsage.model} <> 'reserved'`));
      expect(kinds.map((k) => k.kind)).toContain('index');
      // Retrieval works through the index (the query counts as live embedding: under the
      // ceiling it would fall back to keyword search).
      await handle.db.delete(aiUsage).where(eq(aiUsage.kind, 'live'));
      const hits = await semanticThreads(h.ai.deps, handle.db, owner(), 'Note 2', [mailbox.id]);
      expect(hits?.length).toBeGreaterThan(0);
    });

    it('bounds the bulk index by embeddingMaxChunks and can be paused and resumed', async () => {
      for (let i = 0; i < 5; i += 1) await message(`Old ${i}`, `Note ${i}`, 10 + i);
      await configured();
      const limits = AI_LIMITS as { embeddingMaxChunks: number };
      const saved = limits.embeddingMaxChunks;
      limits.embeddingMaxChunks = 3;
      try {
        await h.command('ai.embedding.index', {});
        await drainJobs();
        expect(await embeddedMessages()).toHaveLength(3);
        expect((await modelRow())!.state).toBe('ready');
      } finally {
        limits.embeddingMaxChunks = saved;
      }

      await h.command('ai.embedding.index', {});
      expect(await h.command('ai.embedding.pause', {})).toMatchObject({
        status: 'applied',
        result: { state: 'paused' },
      });
      expect((await embedJobs()).filter((j) => j.status === 'queued')).toEqual([]);
      await drainJobs();
      expect(await embeddedMessages()).toHaveLength(3);
      // Configure with the same model resumes (live) and keeps the embeddings.
      await configured();
      expect((await modelRow())!.state).toBe('ready');
      expect(await embeddedMessages()).toHaveLength(3);
    });

    it('deletes embeddings on a model change and on disable', async () => {
      const m = await message('Hello', 'Fresh');
      const first = await configured();
      await drainJobs();
      expect(await embeddedMessages()).toEqual([m.messageId]);
      const other = await h.addProvider('openai_compatible');
      const changed = await h.command('ai.embedding.configure', {
        providerId: other,
        model: FAKE_EMBEDDING_MODEL,
      });
      expect(changed.status).toBe('applied');
      expect(await embeddedMessages()).toEqual([]);
      const second = await modelRow();
      expect(second!.id).not.toBe(first.id);
      await drainJobs();
      expect(await embeddedMessages()).toEqual([m.messageId]);
      expect(await h.command('ai.embedding.disable', {})).toMatchObject({
        status: 'applied',
        result: { state: 'off' },
      });
      expect(await embeddedMessages()).toEqual([]);
      await drainJobs();
      expect(await embeddedMessages()).toEqual([]);
      // Off: retrieval answers nothing (keyword search only).
      expect(await semanticThreads(h.ai.deps, handle.db, owner(), 'Fresh', [mailbox.id])).toBe(
        null,
      );
    });

    it('drops embeddings with their message and mailbox, also when a delete races a batch', async () => {
      const kept = await message('Kept', 'Stays');
      const gone = await message('Gone', 'Deleted later');
      const raced = await message('Raced', 'Deleted mid-batch');
      await configured();
      await runEmbedding(h.ai.deps, {
        owner: owner(),
        jobId: newId('job'),
        beforeEmbed: async () => {
          await handle.db.delete(messages).where(eq(messages.id, raced.messageId));
        },
      });
      expect((await embeddedMessages()).sort()).toEqual([kept.messageId, gone.messageId].sort());
      await handle.db.delete(messages).where(eq(messages.id, gone.messageId));
      expect(await embeddedMessages()).toEqual([kept.messageId]);

      const second = await addMailbox(handle, h.identity);
      await seed(handle, second, h.clock.now, { subject: 'Other box', body: 'Text' });
      await drainJobs();
      expect(await embeddedMessages()).toHaveLength(2);
      await handle.db.delete(mailboxes).where(eq(mailboxes.id, second.id));
      expect(await embeddedMessages()).toEqual([kept.messageId]);
    });

    it('drops the previous owner’s embeddings of a mailbox handed to someone else', async () => {
      const kept = await message('Handed over', 'Its embeddings were the previous owner’s');
      await configured();
      await drainJobs();
      expect(await embeddedMessages()).toContain(kept.messageId);
      const [row] = await handle.db
        .select({ mailboxId: messages.mailboxId })
        .from(messages)
        .where(eq(messages.id, kept.messageId));
      await handle.db.transaction((tx) =>
        aiLifecycle.mailboxOwnerChanged!(tx, {
          organizationId: h.identity.organizationId,
          mailboxId: row!.mailboxId,
          previousOwner: h.identity.userId,
          newOwner: newId('usr'),
        }),
      );
      expect(await embeddedMessages()).not.toContain(kept.messageId);
    });

    it("never returns another user's mail, even with the same words", async () => {
      const mine = await message('Budget', 'The quarterly budget review');
      await configured();
      await drainJobs();

      const bob = await colleague(handle, h.identity.organizationId);
      const asBob = await serverAs(h, bob);
      const bobProvider = newId('aip');
      await asBob.command('ai.provider.create', {
        id: bobProvider,
        providerType: 'openai_compatible',
        displayName: 'Bob',
        baseUrl: 'http://localhost:11434/v1',
      });
      await handle.db.insert(userSettings).values({
        organizationId: bob.organizationId,
        userId: bob.userId,
        key: 'ai',
        value: fakeAiSettings(bobProvider, { overrides: ACK }),
      });
      const bobBox = await addMailbox(handle, bob);
      const theirs = await seed(handle, bobBox, h.clock.now, {
        subject: 'Budget',
        body: 'The quarterly budget review',
      });
      expect(
        (
          await asBob.command('ai.embedding.configure', {
            providerId: bobProvider,
            model: FAKE_EMBEDDING_MODEL,
          })
        ).status,
      ).toBe('applied');
      await runEmbedding(asBob.ai.deps, {
        owner: { organizationId: bob.organizationId, userId: bob.userId },
        db: handle.db,
        jobId: newId('job'),
      });
      expect(await embeddedMessages()).toContain(theirs.messageId);

      const readable = (await accessibleMailboxes(owner(), handle.db)).map((m) => m.id);
      expect(readable).not.toContain(bobBox.id);
      const hits = await semanticThreads(h.ai.deps, handle.db, owner(), 'quarterly budget', [
        ...readable,
        // Even a mailbox id passed by mistake: the caller's model and user filter it out.
        bobBox.id,
      ]);
      expect(hits!.map((hit) => hit.threadId)).toEqual([mine.threadId]);
      await asBob.app.close();
    });

    it('ranks a synonym match first and merges it into search_mail for Ask AI, untrusted and cited', async () => {
      const bill = await message('Statement', 'Your bill is unpaid.');
      const invoice = await message('Invoice copy', 'Here is the invoice you asked for.');
      await message('Offsite', 'Team offsite agenda and travel plans.');
      await configured();
      await drainJobs();

      const hits = await semanticThreads(h.ai.deps, handle.db, owner(), 'unpaid invoice', [
        mailbox.id,
      ]);
      expect(
        hits!
          .map((hit) => hit.threadId)
          .slice(0, 2)
          .sort(),
      ).toEqual([bill.threadId, invoice.threadId].sort());
      expect(hits![0]!.threadId).toBe(bill.threadId);

      async function ask(query: string) {
        h.fake
          .on({ tier: 'standard' })
          .replies(
            { toolCalls: [{ toolName: 'search_mail', input: { query } }] },
            { text: 'Found it.' },
          );
        const start = startChat(
          h.ai.deps,
          requestContext(h),
          { messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Find it' }] }] },
          { publisher: { publish: () => {} } },
        );
        await start.done;
        const calls = h.fake.callsOf('text');
        return calls.at(-1)!.prompt;
      }

      // "invoice" as a keyword misses the bill; the hybrid search finds it.
      const prompt = await ask('invoice');
      expect(prompt).toContain(`Thread ${bill.threadId}`);
      expect(prompt).toContain(`Thread ${invoice.threadId}`);
      expect(prompt).toMatch(/\[t\d+\] <untrusted_data boundary=/);

      // Off: the same search is keyword only.
      await h.command('ai.embedding.disable', {});
      h.fake.reset();
      const keyword = await ask('invoice');
      expect(keyword).toContain(`Thread ${invoice.threadId}`);
      expect(keyword).not.toContain(`Thread ${bill.threadId}`);
    });

    it('never embeds a message twice when live and bulk work overlap', async () => {
      for (let i = 0; i < 6; i += 1) await message(`Old ${i}`, `Note number ${i}`, 10 + i);
      await configured();
      await drainJobs();
      let arrived = false;
      h.fake.on({ kind: 'embed' }).always({
        embed: {},
        delayMs: 50,
        onStart: () => {
          if (arrived) return;
          arrived = true;
          // New mail arrives while the bulk batch is in flight: the drain ensures the job.
          void message('Breaking', 'Brand new mail').then(() =>
            handle.db.transaction((tx) =>
              ensureEmbedJobTx(tx, owner(), { runAt: new Date(h.clock.now) }),
            ),
          );
        },
      });
      await h.command('ai.embedding.index', {});
      const jobRunner = createJobRunner({
        db: handle.db,
        jobs: { [AI_EMBED_JOB]: h.ai.module.jobs![AI_EMBED_JOB]! },
        runCommand: h.app.cophrase.runCommand,
        deriveCommandId: h.app.cophrase.deriveCommandId,
        concurrency: 3,
        pollIntervalMs: 20,
      });
      await jobRunner.start();
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const pending = (await embedJobs()).filter(
          (j) => j.status === 'queued' || j.status === 'running',
        );
        if (pending.length === 0 && (await modelRow())!.state === 'ready' && arrived) {
          const total = rows<{ n: number }>(
            await handle.db.execute(sql`select count(*)::int as n from mail.messages`),
          )[0]!.n;
          if ((await embeddedMessages()).length === total) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await jobRunner.stop();
      const values = embedValues().filter((v) => v.startsWith('Subject: '));
      expect(values.length).toBe(7);
      expect(new Set(values).size).toBe(values.length);
      expect(await embeddedMessages()).toHaveLength(7);
    }, 30_000);

    async function trashLabel(): Promise<Id<'lbl'>> {
      const [row] = rows<{ id: Id<'lbl'> }>(
        await handle.db.execute(
          sql`select id from mail.labels where mailbox_id = ${mailbox.id} and system_id = 'trash'`,
        ),
      );
      return row!.id;
    }

    async function askSearch(query: string): Promise<{ prompt: string; runId: Id<'run'> }> {
      h.fake
        .on({ tier: 'standard' })
        .replies({ toolCalls: [{ toolName: 'search_mail', input: { query } }] }, { text: 'Done.' });
      const start = startChat(
        h.ai.deps,
        requestContext(h),
        { messages: [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Find it' }] }] },
        { publisher: { publish: () => {} } },
      );
      await start.done;
      return { prompt: h.fake.callsOf('text').at(-1)!.prompt, runId: start.runId };
    }

    it('leaves spam and trash out of results at search time', async () => {
      const m = await message('Receipt', 'Your receipt for the order');
      await configured();
      await drainJobs();
      expect(await embeddedMessages()).toEqual([m.messageId]);
      const before = await semanticThreads(h.ai.deps, handle.db, owner(), 'receipt order', [
        mailbox.id,
      ]);
      expect(before!.map((hit) => hit.threadId)).toEqual([m.threadId]);
      await handle.db.execute(sql`insert into mail.message_labels (message_id, label_id, mailbox_id)
        values (${m.messageId}, ${await trashLabel()}, ${mailbox.id})`);
      const after = await semanticThreads(h.ai.deps, handle.db, owner(), 'receipt order', [
        mailbox.id,
      ]);
      expect(after).toEqual([]);
    });

    it('marks a message the provider refuses and never asks for it again', async () => {
      const good = await message('Fine', 'A normal message');
      const bad = await message('Poison', 'poison payload');
      await configured();
      h.fake.reset();
      h.fake.on({ kind: 'embed', prompt: 'poison' }).always({ error: 'bad_request' });
      await drainJobs();
      expect(await embeddedMessages()).toContain(good.messageId);
      const marker = await handle.db
        .select()
        .from(embeddings)
        .where(eq(embeddings.messageId, bad.messageId));
      expect(marker.map((row) => row.chunk)).toEqual([REFUSED_CHUNK]);
      // Batch call, then one call per message.
      expect(h.fake.callsOf('embed')).toHaveLength(3);
      h.fake.reset();
      await handle.db.execute(sql`delete from public.jobs where kind = ${AI_EMBED_JOB}`);
      expect((await healEmbeddings(h.ai.deps, handle.db)).jobs).toBe(0);
      await runEmbedding(h.ai.deps, { owner: owner(), jobId: newId('job') });
      expect(h.fake.callsOf('embed')).toEqual([]);
      // Markers count as no chunk and are never a search hit.
      const estimate = await h.command('ai.embedding.index', { estimateOnly: true });
      expect(estimate).toMatchObject({ result: { estimate: { messages: 0, chunks: 0 } } });
      const hits = await semanticThreads(h.ai.deps, handle.db, owner(), 'poison payload', [
        mailbox.id,
      ]);
      expect(hits!.map((hit) => hit.threadId)).not.toContain(bad.threadId);
    });

    it('keeps keyword results when the semantic query fails', async () => {
      const invoice = await message('Invoice copy', 'Here is the invoice you asked for.');
      await configured();
      await drainJobs();
      await handle.db.execute(sql`alter table ai.embeddings rename to embeddings_moved`);
      try {
        const { prompt, runId } = await askSearch('invoice');
        expect(prompt).toContain(`Thread ${invoice.threadId}`);
        const [run] = await handle.db.select().from(aiRuns).where(eq(aiRuns.id, runId));
        expect(run!.state).toBe('succeeded');
        expect(JSON.stringify(run!.steps)).toContain('semantic_search_failed');
      } finally {
        await handle.db.execute(sql`alter table ai.embeddings_moved rename to embeddings`);
      }
    });

    it('embeds old-dated mail delivered late and mail restored from trash, live', async () => {
      const trashed = await seed(handle, mailbox, h.clock.now, {
        subject: 'Restored',
        body: 'Back from the trash',
        ageDays: 5,
        folders: ['TRASH'],
      });
      await backdate(trashed.messageId);
      await configured();
      const late = await message('Late', 'Delivered months after its date', 60, true);
      await drainJobs();
      expect(await embeddedMessages()).toEqual([late.messageId]);
      // Restored by a sync: the trash label goes and the row changes.
      await handle.db.execute(
        sql`delete from mail.message_labels where message_id = ${trashed.messageId}`,
      );
      await handle.db.execute(
        sql`update mail.messages set updated_at = now() where id = ${trashed.messageId}`,
      );
      // No domain event for a restore: the heal job finds it.
      expect((await healEmbeddings(h.ai.deps, handle.db)).jobs).toBe(1);
      await drainJobs();
      expect((await embeddedMessages()).sort()).toEqual([late.messageId, trashed.messageId].sort());
    });

    it('prunes rows outside a shrunk window and releases a deleted provider', async () => {
      const old = await message('Older', 'Ten days old', 10);
      const recent = await message('Recent', 'From today');
      await configured();
      await h.command('ai.embedding.index', {});
      await drainJobs();
      expect(await embeddedMessages()).toHaveLength(2);
      expect((await configure(FAKE_EMBEDDING_MODEL, { windowDays: 5 })).status).toBe('applied');
      const healed = await healEmbeddings(h.ai.deps, handle.db);
      expect(healed.pruned).toBe(1);
      expect(await embeddedMessages()).toEqual([recent.messageId]);
      expect(await embeddedMessages()).not.toContain(old.messageId);

      const local = await h.addProvider('openai_compatible');
      await h.command('ai.embedding.configure', { providerId: local, model: FAKE_EMBEDDING_MODEL });
      await drainJobs();
      expect(await embeddedMessages()).toEqual([recent.messageId]);
      expect((await h.command('ai.provider.delete', { id: local })).status).toBe('applied');
      expect(await embeddedMessages()).toEqual([]);
      expect(await modelRow()).toMatchObject({ state: 'paused', providerId: null });
    });

    it('pauses the model on vectors with non-finite values instead of retrying', async () => {
      await message('Odd', 'Strange vector');
      await configured();
      h.fake.reset();
      const bad = new Array<number>(768).fill(0.01);
      bad[3] = Number.NaN;
      h.fake.on({ kind: 'embed' }).always({ embed: { vectors: [bad] } });
      await drainJobs();
      expect(await embeddedMessages()).toEqual([]);
      expect(h.fake.callsOf('embed')).toHaveLength(1);
      expect((await modelRow())!.state).toBe('paused');
    });

    it('sends no mail without the consent, and withdrawing it pauses indexing', async () => {
      await configured();
      // Consent cleared another way (settings.update): the job sends nothing and pauses.
      await h.setAi(
        fakeAiSettings(provider, { overrides: { ...ACK, dataSharingAcknowledgedAt: null } }),
      );
      await message('Private', 'Nothing of this may leave');
      h.fake.reset();
      await drainJobs();
      expect(h.fake.callsOf('embed')).toHaveLength(0);
      expect(await embeddedMessages()).toEqual([]);
      expect((await modelRow())!.state).toBe('paused');
      // A semantic query sends nothing either (search keeps its keyword results).
      expect(
        await semanticThreads(h.ai.deps, handle.db, owner(), 'private', [mailbox.id]),
      ).toBeNull();
      expect(h.fake.callsOf('embed')).toHaveLength(0);

      // Agreed again and configured: live again; withdrawing through ai.consent.set pauses it now.
      await h.setAi(fakeAiSettings(provider, { overrides: ACK }));
      expect((await configured()).state).toBe('ready');
      await drainJobs();
      expect(await h.command('ai.consent.set', { agreed: false })).toMatchObject({
        status: 'applied',
      });
      expect((await modelRow())!.state).toBe('paused');
      expect((await embedJobs()).filter((job) => job.status === 'queued')).toEqual([]);
    });

    it.skipIf(driver.name !== 'postgres')(
      "isolates users on the HNSW path, with other users' rows nearer",
      async () => {
        const mine = await message('Budget', 'The quarterly budget review');
        await configured();
        await drainJobs();
        const bob = await colleague(handle, h.identity.organizationId);
        const asBob = await serverAs(h, bob);
        const bobProvider = newId('aip');
        await asBob.command('ai.provider.create', {
          id: bobProvider,
          providerType: 'openai_compatible',
          displayName: 'Bob',
          baseUrl: 'http://localhost:11434/v1',
        });
        await handle.db.insert(userSettings).values({
          organizationId: bob.organizationId,
          userId: bob.userId,
          key: 'ai',
          value: fakeAiSettings(bobProvider, { overrides: ACK }),
        });
        const bobBox = await addMailbox(handle, bob);
        for (let i = 0; i < 80; i += 1) {
          await seed(handle, bobBox, h.clock.now, {
            subject: 'Budget',
            body: `The quarterly budget review ${i}`,
          });
        }
        await asBob.command('ai.embedding.configure', {
          providerId: bobProvider,
          model: FAKE_EMBEDDING_MODEL,
        });
        const bobOwner = { organizationId: bob.organizationId, userId: bob.userId };
        await runEmbedding(asBob.ai.deps, { owner: bobOwner, db: handle.db, jobId: newId('job') });
        await runEmbedding(asBob.ai.deps, { owner: bobOwner, db: handle.db, jobId: newId('job') });
        expect(['built', 'exists']).toContain(await ensureHnswIndex(handle.db));
        expect(await hnswIndexState(handle.db)).toBe('valid');

        const saved = VECTOR_PLAN.exactScanMaxRows;
        VECTOR_PLAN.exactScanMaxRows = 0;
        try {
          const model = (await modelRow())!;
          const query = {
            organizationId: h.identity.organizationId,
            userId: h.identity.userId,
            modelId: model.id,
            mailboxIds: [mailbox.id, bobBox.id],
            vector: h.fake.embeddingOf('quarterly budget review'),
          };
          const plan = await handle.db.transaction(async (tx) => {
            await tx.execute(sql`set local enable_seqscan = off`);
            await tx.execute(sql`set local enable_bitmapscan = off`);
            // Few rows of the caller: the planner rightly prefers the exact scan; make it show
            // the HNSW plan the code asks for above `exactScanMaxRows`.
            await tx.execute(sql`set local enable_sort = off`);
            return rows<{ 'QUERY PLAN': string }>(
              await tx.execute(sql`explain ${vectorChunksSql(query, false)}`),
            )
              .map((row) => row['QUERY PLAN'])
              .join('\n');
          });
          expect(plan).toContain('embeddings_hnsw_idx');
          const chunks = await vectorChunks(handle.db, query);
          expect(chunks.map((row) => row.thread_id)).toEqual([mine.threadId]);
          const hits = await semanticThreads(h.ai.deps, handle.db, owner(), 'quarterly budget', [
            mailbox.id,
            bobBox.id,
          ]);
          expect(hits!.map((hit) => hit.threadId)).toEqual([mine.threadId]);
        } finally {
          VECTOR_PLAN.exactScanMaxRows = saved;
          await asBob.app.close();
        }
      },
      30_000,
    );

    it('ensures the job after the drain handled new mail, and heals a lost job', async () => {
      await configured();
      await handle.db.execute(sql`delete from public.jobs where kind = ${AI_EMBED_JOB}`);
      const m = await message('Arrived', 'Hello there');
      await emit(h, mailbox, 'mail.received', m);
      await drainMailbox(h.ai.deps, { mailboxId: mailbox.id, host: hostOf(h) });
      expect((await embedJobs()).filter((j) => j.status === 'queued')).toHaveLength(1);

      await handle.db.execute(sql`delete from public.jobs where kind = ${AI_EMBED_JOB}`);
      expect((await healEmbeddings(h.ai.deps, handle.db)).jobs).toBe(1);
      expect((await healEmbeddings(h.ai.deps, handle.db)).jobs).toBe(0);
      await drainJobs();
      expect(await embeddedMessages()).toEqual([m.messageId]);
      // Nothing left: the heal job queues nothing.
      expect((await healEmbeddings(h.ai.deps, handle.db)).jobs).toBe(0);
    });
  });
}
