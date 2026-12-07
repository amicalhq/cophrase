// SPDX-License-Identifier: AGPL-3.0-only

// Child process for the SIGKILL crash tests: runs one AI task against a Postgres database
// with the scripted fake provider and stops dead (prints a line and waits forever) at a chosen
// point, so the parent can kill it with SIGKILL there. It exits on its own when its parent goes
// away (stdin closes), so a failed test never leaves it running.
//
//   node ai-worker.ts <databaseUrl> <cipherKeyHex> <scenario JSON>
//
// Scenarios:
// - `{ kind: 'skill', skillKey, threadId, runId, reply }`: runs the skill on the thread under the
//   given run id with the fake answering `reply`, keeping the run open, and stops once `runSkill`
//   returned: the answer is committed to the run, the run is still `running` (not `succeeded`).
// - `{ kind: 'embed', jobId, stop: { afterCall: n } | { beforeBatch: n } }`: runs one embedding
//   job execution for the local user and stops right after the n-th embedding call returned its
//   vectors (before they are stored), or right before the n-th batch's model call (the batches
//   before it are stored).
import { loadServerConfig } from '@cophrase/config';
import { createDatabase, ensureLocalIdentity } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createKeyCipher } from '@cophrase/mail';
import { createServer, type RequestContext, localServerIdentity } from '@cophrase/server';
import type { EmbeddingModel } from 'ai';
import type { EmbeddingModelOptions, ResolvedProvider } from '../../src/adapters.ts';
import { runEmbedding } from '../../src/embeddings/index.ts';
import { createAiModule } from '../../src/index.ts';
import { runSkill } from '../../src/skills/index.ts';
import { FakeAiProvider } from '../../src/testing/index.ts';
import { mailWithCommands } from '../run-helpers.ts';

type Scenario =
  | { kind: 'skill'; skillKey: string; threadId: Id<'thr'>; runId: Id<'run'>; reply: string }
  | { kind: 'embed'; jobId: string; stop: { afterCall: number } | { beforeBatch: number } };

const [databaseUrl, cipherKey, scenarioJson] = process.argv.slice(2);
if (!databaseUrl || !cipherKey || !scenarioJson) {
  throw new Error('usage: ai-worker.ts <databaseUrl> <cipherKeyHex> <scenario JSON>');
}
const scenario = JSON.parse(scenarioJson) as Scenario;
process.stdin.resume();
process.stdin.on('close', () => process.exit(2));

/** Prints where the worker stopped and waits to be killed: nothing after this point runs. */
async function stop(stoppedAt: string): Promise<never> {
  process.stdout.write(
    `${JSON.stringify({ stoppedAt, calls: fake.calls.length, embedCalls: fake.callsOf('embed').length })}\n`,
  );
  return new Promise<never>(() => {});
}

/** The fake, with a hook after each embedding call returned (the vectors not yet stored). */
class StoppingFake extends FakeAiProvider {
  afterEmbed?: (call: number) => Promise<void>;
  override embeddingModel(
    provider: ResolvedProvider,
    modelId: string,
    options: EmbeddingModelOptions = {},
  ): EmbeddingModel {
    const model = super.embeddingModel(provider, modelId, options);
    const mock = model as unknown as { doEmbed: (call: unknown) => Promise<unknown> };
    const doEmbed = mock.doEmbed.bind(mock);
    mock.doEmbed = async (call) => {
      const result = await doEmbed(call);
      await this.afterEmbed?.(this.callsOf('embed').length);
      return result;
    };
    return model;
  }
}

const fake = new StoppingFake();
const handle = await createDatabase({ databaseUrl, poolMax: 4 });
const identity = await ensureLocalIdentity(handle.db);
const ai = createAiModule({
  adapters: fake.adapters(),
  cipher: createKeyCipher(Buffer.from(cipherKey, 'hex')),
  deployment: 'embedded',
});
const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
await createServer({
  config: serverConfig,
  db: handle.db,
  modules: [mailWithCommands(), ai.module],
  deployment: 'embedded',
  serverIdentity: localServerIdentity('embedded', {}, identity),
});
const owner = { organizationId: identity.organizationId, userId: identity.userId };

if (scenario.kind === 'skill') {
  fake.on({ tier: 'fast' }).always({ text: scenario.reply });
  fake.on({ tier: 'standard' }).always({ text: scenario.reply });
  const ctx: RequestContext = {
    deployment: 'embedded',
    ...owner,
    actor: `user:${owner.userId}`,
    authMethod: 'local',
    role: 'owner',
  };
  await runSkill(ai.deps, ctx, {
    skillKey: scenario.skillKey,
    surface: 'thread',
    invocation: { threadId: scenario.threadId },
    runId: scenario.runId,
    keepOpen: true,
  });
  await stop('answer_committed');
} else {
  const { stop: at } = scenario;
  if ('afterCall' in at) {
    fake.afterEmbed = async (call) => {
      if (call === at.afterCall) await stop(`after_embed_call_${call}`);
    };
  }
  let batch = 0;
  await runEmbedding(ai.deps, {
    owner,
    jobId: scenario.jobId,
    beforeEmbed: async () => {
      batch += 1;
      if ('beforeBatch' in at && batch === at.beforeBatch) await stop(`before_batch_${batch}`);
    },
  });
  await stop('finished');
}
