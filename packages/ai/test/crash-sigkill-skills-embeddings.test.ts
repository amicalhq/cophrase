// SPDX-License-Identifier: AGPL-3.0-only

// Crash safety of custom json skills, `extract_actions` and embedding batches with a real
// process kill, on Postgres (PGlite in memory cannot be shared between processes). A worker
// process (fixtures/ai-worker.ts) is killed with SIGKILL:
//
// - after a custom `json` skill's answer was committed to its run (the run still `running`), and
//   after an `extract_actions` answer likewise: this process resumes the run by its id with no
//   second model call and the same parsed answer;
// - in an embedding job execution after a batch's model call returned but before its vectors
//   were stored: the resumed execution embeds at most that uncommitted batch again and stores one
//   row per chunk;
// - before the second batch's model call, the first batch stored: the resumed execution never
//   asks the provider again for stored vectors.
import type { DatabaseHandle } from '@cophrase/db';
import { testPostgresUrl, type TestPostgres } from '@cophrase/db/testing';
import { newId, type Id } from '@cophrase/ids';
import { createKeyCipher } from '@cophrase/mail';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EMBED_BATCH, runEmbedding } from '../src/embeddings/index.ts';
import { parseActionItems, runSkill } from '../src/skills/index.ts';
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
import { addMailbox, seed, type Mailbox } from './labeling-helpers.ts';
import { mailWithCommands } from './run-helpers.ts';
import { requestContext, seedMailbox } from './skills-helpers.ts';

const worker = fileURLToPath(new URL('./fixtures/ai-worker.ts', import.meta.url));
const postgres = DRIVERS.find((driver) => driver.name === 'postgres')!;
const ACK = { semanticSearch: { acknowledgedAt: '2026-01-01T00:00:00.000Z' } };

const children = new Set<ChildProcess>();
afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  children.clear();
});

interface Stopped {
  stoppedAt: string;
  calls: number;
  embedCalls: number;
}

/** Runs the worker until it reports where it stopped, then kills it with SIGKILL. */
function runUntilKilled(
  databaseUrl: string,
  cipherKey: Buffer,
  scenario: object,
): Promise<Stopped> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [worker, databaseUrl, cipherKey.toString('hex'), JSON.stringify(scenario)],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    children.add(child);
    let stopped: Stopped | null = null;
    let buffered = '';
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        const message = JSON.parse(line) as Partial<Stopped>;
        if (message.stoppedAt) {
          stopped = message as Stopped;
          child.kill('SIGKILL');
        }
      }
    });
    child.on('exit', (code, signal) => {
      children.delete(child);
      if (signal === 'SIGKILL' && stopped) resolve(stopped);
      else reject(new Error(`worker exited with ${code ?? signal} before stopping: ${stderr}`));
    });
  });
}

describe.skipIf(testPostgresUrl() === undefined)('SIGKILL in skills and embeds (postgres)', () => {
  let handle: DatabaseHandle;
  let h: Harness;
  let provider: Id<'aip'>;
  let databaseUrl: string;
  const cipherKey = randomBytes(32);

  beforeAll(async () => {
    handle = await createAiDatabase(postgres);
    h = await createHarness(handle, {
      mail: mailWithCommands(),
      module: { cipher: createKeyCipher(cipherKey) },
    });
    provider = await h.addProvider('openai');
    databaseUrl = (handle as TestPostgres).databaseUrl;
  });
  afterAll(async () => {
    for (const child of children) child.kill('SIGKILL');
    await h?.close();
    await handle?.close();
  });
  beforeEach(async () => {
    h.clock.now = Date.now();
    h.fake.reset();
    await resetAi(handle);
    await handle.db.execute(sql`delete from ai.ai_runs`);
    await h.setAi(fakeAiSettings(provider, { overrides: ACK }));
  });

  const runRow = async (runId: string) =>
    rows<{ state: string; steps: { kind: string; text?: string }[] }>(
      await handle.db.execute(sql`select state, steps from ai.ai_runs where id = ${runId}`),
    )[0]!;

  describe('json skills', () => {
    let threadId: Id<'thr'>;
    const items = {
      items: [{ text: 'Send the Q3 numbers', due: '2026-11-20', owner: 'me', sourceRef: 'm1' }],
    };

    beforeAll(async () => {
      const mail = await seedMailbox(h);
      const ids = await mail.store({
        providerMessageId: 'crash-q1',
        providerThreadId: 'crash-thread',
        subject: 'Quarterly numbers',
        text: 'Can you send the Q3 numbers by the 20th?',
        internalDate: new Date(Date.now() - 3_600_000),
      });
      threadId = await mail.threadOf(ids.get('crash-q1')!);
    });

    /** Kills the worker after `skillKey`'s answer was committed, then resumes it here. */
    async function killAndResume(skillKey: string) {
      const runId = newId('run');
      const stopped = await runUntilKilled(databaseUrl, cipherKey, {
        kind: 'skill',
        skillKey,
        threadId,
        runId,
        reply: JSON.stringify(items),
      });
      expect(stopped).toMatchObject({ stoppedAt: 'answer_committed', calls: 1 });
      // The answer survived the kill; the run never completed.
      const killed = await runRow(runId);
      expect(killed.state).toBe('running');
      expect(killed.steps.filter((step) => step.kind === 'output')).toHaveLength(1);

      // Nothing is scripted here: a second model call would fail the run.
      const resumed = await runSkill(h.ai.deps, requestContext(h), {
        skillKey,
        surface: 'thread',
        invocation: { threadId },
        runId,
      });
      expect(h.fake.calls).toHaveLength(0);
      expect(resumed).toMatchObject({ runId, output: 'json', resumed: true });
      expect(parseActionItems(resumed.json)).toEqual(items);
      const done = await runRow(runId);
      expect(done.state).toBe('succeeded');
      expect(done.steps.filter((step) => step.kind === 'output')).toHaveLength(1);
    }

    it('a custom json skill resumes from its committed answer with no second call', async () => {
      const response = await h.command('ai.skill.duplicate', {
        builtInKey: 'extract_actions',
        id: newId('skl'),
        slug: 'my_items',
      });
      expect(response.status).toBe('applied');
      await killAndResume('my_items');
    }, 120_000);

    it('an extract_actions answer resumes with no second call', async () => {
      await killAndResume('extract_actions');
    }, 120_000);
  });

  describe('embed batches', () => {
    let mailbox: Mailbox;
    const total = EMBED_BATCH + 10;
    const owner = () => ({ organizationId: h.identity.organizationId, userId: h.identity.userId });

    beforeAll(async () => {
      mailbox = await addMailbox(handle, h.identity);
    });
    beforeEach(async () => {
      await handle.db.execute(sql`delete from ai.embedding_models`);
      await handle.db.execute(sql`delete from public.domain_events`);
      await handle.db.execute(sql`delete from mail.messages`);
      await handle.db.execute(sql`delete from mail.threads`);
      const configured = await h.command('ai.embedding.configure', {
        providerId: provider,
        model: FAKE_EMBEDDING_MODEL,
      });
      expect(configured.status).toBe('applied');
      // New mail after the model was set up: live mode embeds it, in two batches.
      for (let i = 0; i < total; i += 1) {
        await seed(handle, mailbox, Date.now(), { subject: `Note ${i}`, body: `Short note ${i}.` });
      }
      h.fake.reset();
    });

    const chunkRows = async () =>
      rows<{ n: number; messages: number; distinct_chunks: number }>(
        await handle.db.execute(sql`select count(*)::int as n,
          count(distinct message_id)::int as messages,
          count(distinct (message_id, chunk))::int as distinct_chunks
          from ai.embeddings`),
      )[0]!;
    const embeddedTexts = () => h.fake.callsOf('embed').flatMap((call) => call.values ?? []);

    it('a kill after a batch’s model call embeds at most that batch again, one row per chunk', async () => {
      const jobId = newId('job');
      const stopped = await runUntilKilled(databaseUrl, cipherKey, {
        kind: 'embed',
        jobId,
        stop: { afterCall: 1 },
      });
      expect(stopped).toMatchObject({ stoppedAt: 'after_embed_call_1', embedCalls: 1 });
      // The vectors were never stored.
      expect(await chunkRows()).toMatchObject({ n: 0 });

      // The job's next attempt (same job id, so the same run).
      h.clock.now = Date.now();
      const result = await runEmbedding(h.ai.deps, { owner: owner(), jobId });
      expect(result).toMatchObject({ messages: total, errorCode: null });
      // The uncommitted batch again plus the rest: one text per message, nothing twice.
      expect(embeddedTexts()).toHaveLength(total);
      expect(await chunkRows()).toEqual({ n: total, messages: total, distinct_chunks: total });
      const runs = rows<{ state: string }>(
        await handle.db.execute(sql`select state from ai.ai_runs where task = 'embed'`),
      );
      expect(runs.map((run) => run.state)).toEqual(['succeeded']);
    }, 120_000);

    it('a kill after a stored batch never asks the provider again for its vectors', async () => {
      const jobId = newId('job');
      const stopped = await runUntilKilled(databaseUrl, cipherKey, {
        kind: 'embed',
        jobId,
        stop: { beforeBatch: 2 },
      });
      expect(stopped).toMatchObject({ stoppedAt: 'before_batch_2', embedCalls: 1 });
      expect(await chunkRows()).toEqual({
        n: EMBED_BATCH,
        messages: EMBED_BATCH,
        distinct_chunks: EMBED_BATCH,
      });

      h.clock.now = Date.now();
      const result = await runEmbedding(h.ai.deps, { owner: owner(), jobId });
      expect(result).toMatchObject({ messages: total - EMBED_BATCH, errorCode: null });
      // Only the messages not yet stored reach the provider.
      expect(embeddedTexts()).toHaveLength(total - EMBED_BATCH);
      expect(await chunkRows()).toEqual({ n: total, messages: total, distinct_chunks: total });
    }, 120_000);
  });
});
