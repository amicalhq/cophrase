// SPDX-License-Identifier: AGPL-3.0-only

// Child process for the SIGKILL crash test: drains one mailbox's AI pipeline against a Postgres
// database with the scripted fake provider, and stops dead (prints a line and waits forever) right
// before running the command of type `stopAt`, so the parent can kill it with SIGKILL between the
// committed model answer and its commands. It exits on its own when its parent goes away (stdin
// closes), so a failed test never leaves it running.
//
//   node drain-worker.ts <databaseUrl> <mailboxId> <stopAt> <cipherKeyHex>
import { loadServerConfig } from '@cophrase/config';
import { createDatabase, ensureLocalIdentity } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { createKeyCipher } from '@cophrase/mail';
import { createServer, type CommandRunner, localServerIdentity } from '@cophrase/server';
import { createAiModule } from '../../src/index.ts';
import { drainMailbox } from '../../src/pipeline/index.ts';
import { answerAll, FakeAiProvider } from '../../src/testing/index.ts';
import { mailWithCommands } from '../run-helpers.ts';

const [databaseUrl, mailboxId, stopAt, cipherKey] = process.argv.slice(2);
if (!databaseUrl || !mailboxId || !stopAt || !cipherKey) {
  throw new Error('usage: drain-worker.ts <databaseUrl> <mailboxId> <stopAt> <cipherKeyHex>');
}
process.stdin.resume();
process.stdin.on('close', () => process.exit(2));

const handle = await createDatabase({ databaseUrl, poolMax: 4 });
const identity = await ensureLocalIdentity(handle.db);
const fake = new FakeAiProvider();
fake.on({ kind: 'classify' }).always({ classify: answerAll(0.9) });
const ai = createAiModule({
  adapters: fake.adapters({ nativeClassify: true }),
  cipher: createKeyCipher(Buffer.from(cipherKey, 'hex')),
  deployment: 'embedded',
});
const serverConfig = loadServerConfig({ NODE_ENV: 'test' });
const app = await createServer({
  config: serverConfig,
  db: handle.db,
  modules: [mailWithCommands(), ai.module],
  deployment: 'embedded',
  serverIdentity: localServerIdentity('embedded', {}, identity),
});
const runCommand: CommandRunner = async (request, ctx, internal) => {
  if (request.type === stopAt) {
    process.stdout.write(
      `${JSON.stringify({ stoppedAt: stopAt, classifyCalls: fake.callsOf('classify').length })}\n`,
    );
    // Killed here: nothing after this point runs.
    await new Promise(() => {});
  }
  return app.cophrase.runCommand(request, ctx, internal);
};
const result = await drainMailbox(ai.deps, {
  mailboxId: mailboxId as Id<'mbx'>,
  host: { runCommand, deriveCommandId: app.cophrase.deriveCommandId },
});
process.stdout.write(
  `${JSON.stringify({ finished: result, classifyCalls: fake.callsOf('classify').length })}\n`,
);
await app.close();
await handle.close();
process.exit(0);
