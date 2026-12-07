// SPDX-License-Identifier: AGPL-3.0-only

// Crash safety with a real process kill, on Postgres (PGlite in memory cannot be shared between
// processes): a worker process drains a mailbox and is killed with SIGKILL right after the model
// answer was committed (before `set_app_labels`), and a second worker is killed between the
// automation's commands. The drain in this process then resumes from the stored answer: no second
// model call anywhere, every command applied once, and no command rejected (no
// `idempotency_mismatch`).
import { MAIL_COMMANDS } from '@cophrase/contracts';
import type { DatabaseHandle } from '@cophrase/db';
import { testPostgresUrl, type TestPostgres } from '@cophrase/db/testing';
import type { Id } from '@cophrase/ids';
import { createKeyCipher } from '@cophrase/mail';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { aiRuns } from '../src/schema.ts';
import { answerAll } from '../src/testing/index.ts';
import {
  createAiDatabase,
  createHarness,
  DRIVERS,
  fakeAiSettings,
  rows,
  type Harness,
} from './helpers.ts';
import { addMailbox, aiDefinition, createLabel, seed, type Mailbox } from './labeling-helpers.ts';
import { mailWithCommands } from './run-helpers.ts';
import { commandsOf, createAutomation, drain, emit, eventStates } from './pipeline-helpers.ts';

const worker = fileURLToPath(new URL('./fixtures/drain-worker.ts', import.meta.url));
const postgres = DRIVERS.find((driver) => driver.name === 'postgres')!;

const children = new Set<ChildProcess>();
afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  children.clear();
});

interface Stopped {
  stoppedAt: string;
  classifyCalls: number;
}

/** Runs the worker until it stops before a `stopAt` command, then kills it with SIGKILL. */
function drainUntilKilled(
  databaseUrl: string,
  mailboxId: Id<'mbx'>,
  stopAt: string,
  cipherKey: Buffer,
): Promise<Stopped> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [worker, databaseUrl, mailboxId, stopAt, cipherKey.toString('hex')],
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

describe.skipIf(testPostgresUrl() === undefined)(
  'SIGKILL between the answer and its commands (postgres)',
  () => {
    let handle: DatabaseHandle;
    let h: Harness;
    let mailbox: Mailbox;
    const cipherKey = randomBytes(32);

    beforeAll(async () => {
      handle = await createAiDatabase(postgres);
      h = await createHarness(handle, {
        mail: mailWithCommands(),
        module: { cipher: createKeyCipher(cipherKey) },
      });
      h.ai.deps.adapters = h.fake.adapters({ nativeClassify: true });
      const provider = await h.addProvider('openai');
      await h.setAi(fakeAiSettings(provider));
      mailbox = await addMailbox(handle, h.identity);
    });
    afterAll(async () => {
      for (const child of children) child.kill('SIGKILL');
      await h?.close();
      await handle?.close();
    });

    it('resumes from the stored answer with no second call, each command once', async () => {
      const urgent = await createLabel(h.command, 'Urgent', aiDefinition('Is it urgent?'));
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
      const message = await seed(handle, mailbox, Date.now());
      h.clock.now = Date.now();
      await emit(h, mailbox, 'mail.received', message);
      const databaseUrl = (handle as TestPostgres).databaseUrl;

      // Killed after the classify answer was committed, before `set_app_labels`.
      const first = await drainUntilKilled(
        databaseUrl,
        mailbox.id,
        MAIL_COMMANDS.setAppLabels,
        cipherKey,
      );
      expect(first.classifyCalls).toBe(1);
      expect(await eventStates(h, mailbox)).toEqual(['pending']);
      const answered = rows<{ steps: { kind: string }[] }>(
        await handle.db.execute(sql`select steps from ai.ai_runs where initiator = 'labeling'`),
      );
      expect(answered).toHaveLength(1);
      expect(answered[0]!.steps.some((step) => step.kind === 'model')).toBe(true);

      // A second worker resumes from the stored answer (no call) and is killed between the
      // automation's commands: the snooze applied, the star not yet.
      const second = await drainUntilKilled(
        databaseUrl,
        mailbox.id,
        MAIL_COMMANDS.setStarred,
        cipherKey,
      );
      expect(second.classifyCalls).toBe(0);
      expect((await commandsOf(h, `automation:${rule}`)).map((c) => c.type)).toEqual([
        MAIL_COMMANDS.snooze,
      ]);
      expect(await eventStates(h, mailbox)).toEqual(['pending']);

      // This process resumes: still no model call, and each command applied exactly once.
      h.fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
      h.clock.now = Date.now();
      expect(await drain(h, mailbox)).toMatchObject({ done: 1 });
      expect(h.fake.callsOf('classify')).toHaveLength(0);
      const issued = await commandsOf(h, `automation:${rule}`);
      expect(issued.map((c) => [c.type, c.status])).toEqual([
        [MAIL_COMMANDS.snooze, 'applied'],
        [MAIL_COMMANDS.setStarred, 'applied'],
      ]);
      const labelCommands = rows<{ status: string }>(
        await handle.db.execute(
          sql`select status from public.commands where type = ${MAIL_COMMANDS.setAppLabels}`,
        ),
      );
      expect(labelCommands.map((c) => c.status)).toEqual(['applied']);
      const rejected = rows<{ n: number }>(
        await handle.db.execute(
          sql`select count(*)::int as n from public.commands where status = 'rejected'`,
        ),
      );
      expect(rejected[0]!.n).toBe(0);
      const runs = await handle.db.select().from(aiRuns);
      expect(runs.every((run) => run.state === 'succeeded')).toBe(true);
      expect(await eventStates(h, mailbox)).toEqual(['done']);
    }, 120_000);
  },
);
