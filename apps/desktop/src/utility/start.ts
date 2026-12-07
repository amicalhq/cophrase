// SPDX-License-Identifier: AGPL-3.0-only

// Utility process: the built-in server on PGlite in the app's userData directory. It opens no
// socket: renderers reach it through MessagePorts handed over by the main process, blobs stream to
// the main process's `cophrase://` handler, and secrets are encrypted by the main process
// (safeStorage) through a dedicated port. The options (`UtilityOptions`) may add server modules,
// named controls the main process sends, job kinds that run while background work is paused and
// the refusal pages get meanwhile, a step that runs before migrations, tables the local-data
// backup never holds, whether an IMAP mailbox awaits its password, and test diagnostics.
import { vendorAdapters } from '@cophrase/ai';
import type { FakeAiProvider } from '@cophrase/ai/testing';
import { loadServerConfig } from '@cophrase/config';
import { SecretUnreadableError, type SecretCipher as MailSecretCipher } from '@cophrase/mail';
import {
  BlobService,
  FilesystemBlobStore,
  bootServer,
  createInProcessDispatcher,
  createJobRunner,
  serverJobs,
  type BootedServer,
  type InProcessDispatcher,
} from '@cophrase/server';
import { dirname, join } from 'node:path';
import { serveBlobs, type BlobRequest } from '../shared/blob-stream.ts';
import type { FromUtility, ToUtility } from '../shared/control.ts';
import { fromMessagePortMain, isObject } from '../shared/ports.ts';
import { createRpcClient, serveRpc } from '../shared/rpc.ts';
import { bridgeClient, type ClientBridge } from './bridge.ts';
import { diagnostics } from './diagnostics.ts';
import { openUtilityDatabase, type UtilityDatabase } from './embedded-runtime.ts';
import { utilityModules } from './modules.ts';
import { builtInOAuthClients } from './oauth-clients.ts';
import { withBuiltIns, type UtilityContext, type UtilityOptions } from './options.ts';
import { createPipeline, readOnlyWhile, type Pipeline } from './pipeline.ts';
import { SAFE_STORAGE_KEY_VERSION, createSecretStore, type SecretStore } from './secret-store.ts';

export type {
  UtilityContext,
  UtilityControl,
  UtilityModuleContext,
  UtilityOptions,
} from './options.ts';
export type { PausedRefusal } from './pipeline.ts';
export { utilityModules, type UtilityModules, type UtilityModulesInput } from './modules.ts';

const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'];

/** Logs runtime events at or above `level` to the utility's stdio (no message content). */
function consoleLog(level: string) {
  const min = Math.max(0, LEVELS.indexOf(level));
  const at = (name: 'info' | 'warn' | 'error') => (obj: object, message?: string) => {
    if (LEVELS.indexOf(name) < min) return;
    console[name](JSON.stringify({ level: name, msg: message, ...obj }, errorReplacer));
  };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

const errorReplacer = (_key: string, value: unknown) =>
  value instanceof Error ? { message: value.message, name: value.name } : value;

let started = false;

/** Starts the utility process: it waits for the main process's `init` on its parent port. */
export function startUtility(options: UtilityOptions = {}): void {
  if (started) throw new Error('startUtility runs once');
  started = true;
  const parent = process.parentPort;
  const send = (message: FromUtility) => parent.postMessage(message);

  let database: UtilityDatabase | undefined;
  let server: BootedServer | undefined;
  let dispatcher: InProcessDispatcher | undefined;
  let secretStore: SecretStore | undefined;
  /** Background work (it can be paused from the main process). */
  let pipeline: Pipeline | undefined;
  const clients = new Map<number, { bridge: ClientBridge; close: () => void }>();
  /** Connections that arrive while the server boots. */
  const waiting: Array<() => void> = [];
  let shuttingDown = false;

  async function boot(
    init: Extract<ToUtility, { kind: 'init' }>,
    ports: Electron.MessagePortMain[],
  ) {
    const [secretsPort, blobsPort, controlPort, debugPort] = ports;
    if (!secretsPort || !blobsPort || !controlPort) {
      throw new Error('init needs the secrets, blobs and control ports');
    }
    // Built-in OAuth clients: the environment's, else the ones this build was made with (never
    // logged). The desktop client's "secret" is not confidential for installed apps and stays
    // out of the renderer.
    const config = loadServerConfig({
      NODE_ENV: 'production',
      DATA_DIR: init.dataDir,
      ...builtInOAuthClients(process.env, {
        GOOGLE_DESKTOP_CLIENT_ID: COPHRASE_GOOGLE_DESKTOP_CLIENT_ID,
        GOOGLE_DESKTOP_CLIENT_SECRET: COPHRASE_GOOGLE_DESKTOP_CLIENT_SECRET,
        MICROSOFT_DEFAULT_CLIENT_ID: COPHRASE_MICROSOFT_DEFAULT_CLIENT_ID,
      }),
      // Public avatars: asked from the lookup address set at build time, else resolved on this computer.
      AVATAR_UPSTREAM: COPHRASE_AVATAR_UPSTREAM || undefined,
      AVATAR_UPSTREAM_IMAGE_BASE: COPHRASE_AVATAR_UPSTREAM_IMAGE_BASE || undefined,
    });
    const secretsAvailable = init.secrets.available;
    const secretsRpc = createRpcClient(fromMessagePortMain(secretsPort));
    const encrypt = async (plaintext: string) =>
      new Uint8Array(await secretsRpc.call<Uint8Array>('encrypt', { plaintext }));
    const decrypt = (ciphertext: Uint8Array) =>
      secretsRpc.call<{ plaintext: string; shouldReEncrypt: boolean }>('decrypt', { ciphertext });
    // Owned blobs (uploads, forwarded originals) live beside the database directory, never in
    // it: a rebuild moves the damaged data directory aside, and blob files must survive that.
    const blobStore = new FilesystemBlobStore({ root: join(dirname(init.dataDir), 'blob-store') });
    const blobs = new BlobService({ store: blobStore });
    // End-to-end builds under test answer model calls with the scripted fake (never a vendor);
    // release builds compile this branch out.
    const fakeAi: FakeAiProvider | undefined =
      COPHRASE_E2E_BUILD && init.diagnostics
        ? new (await import('@cophrase/ai/testing')).FakeAiProvider()
        : undefined;
    // safeStorage has one key; the organization and row context (aad) do not apply (the
    // context is still sealed inside the plaintext). Rows of another key version do not open.
    const mailCipher: MailSecretCipher = {
      encrypt: async (plaintext) => ({
        ciphertext: await encrypt(plaintext),
        keyVersion: SAFE_STORAGE_KEY_VERSION,
      }),
      // safeStorage refusing a ciphertext (another keychain, tampered bytes) means the
      // credential does not open: that is `SecretUnreadableError`, as mail expects.
      decrypt: (ciphertext, { keyVersion }) =>
        keyVersion === SAFE_STORAGE_KEY_VERSION
          ? decrypt(ciphertext).catch(() => {
              throw new SecretUnreadableError();
            })
          : Promise.reject(new SecretUnreadableError('A stored credential uses an unknown key')),
    };
    const { modules, product } = utilityModules({
      dataDir: init.dataDir,
      config,
      cipher: mailCipher,
      blobStore,
      blobs,
      aiAdapters: fakeAi ? fakeAi.adapters() : vendorAdapters(),
      secretsAvailable,
      options,
    });
    const level = process.env.COPHRASE_LOG_LEVEL ?? 'warn';
    // Open, integrity check, migrations and (when the data directory is damaged) the rebuild
    // from the newest local-data backup all happen before the server boots.
    database = await openUtilityDatabase({
      dataDir: init.dataDir,
      modules,
      log: consoleLog(level),
      ...(options.beforeMigrate ? { beforeMigrate: options.beforeMigrate } : {}),
      ...(options.neverBackedUp ? { neverBackedUp: options.neverBackedUp } : {}),
    });
    const firstRun = database.created && !database.recovery;
    try {
      server = await bootServer({
        config,
        deployment: 'embedded',
        modules,
        database: database.handle,
        migrate: false,
        listen: false,
        // The utility runs its own runners (utility/pipeline.ts), so they can be paused.
        jobRunner: false,
        logger: { level },
      });
    } catch (error) {
      await database.close().catch(() => {});
      throw error;
    }
    const runtimeApi = server.app.cophrase;
    const jobLog = consoleLog(level);
    pipeline = createPipeline({
      jobs: serverJobs(runtimeApi.modules, config),
      paused: init.paused === true,
      ...(options.runWhilePaused ? { runWhilePaused: options.runWhilePaused } : {}),
      createRunner: (jobs) =>
        createJobRunner({
          db: server!.database.db,
          jobs,
          events: runtimeApi.events,
          modules: runtimeApi.modules,
          runCommand: runtimeApi.runCommand,
          deriveCommandId: runtimeApi.deriveCommandId,
          log: jobLog,
        }),
    });
    await pipeline.start();
    dispatcher = createInProcessDispatcher(server.app);
    const identity = server.localIdentity!;

    secretStore = createSecretStore({
      db: server.database.db,
      organizationId: identity.organizationId,
      cipher: { encrypt, decrypt },
    });

    const inProcess = dispatcher;
    const runtime = database;
    const running = pipeline;
    const context: UtilityContext = {
      db: server.database.db,
      organizationId: identity.organizationId,
      userId: identity.userId,
      cipher: mailCipher,
      dispatcher: inProcess,
    };
    // Named controls: pausing and resuming background work, and the options' own. Only the main
    // process holds this port. Pausing is for an app that embeds this shell and does maintenance
    // on the data while it runs (a consistent copy of the data folder, for example): meanwhile
    // pages only read and only the kinds that run while paused do.
    serveRpc(
      fromMessagePortMain(controlPort),
      withBuiltIns(options.controls?.(context), {
        pause: async () => {
          await running.pause();
          return { paused: true };
        },
        resume: async () => {
          await running.resume();
          return { paused: false };
        },
        status: () => ({ paused: running.paused }),
      }),
    );
    serveBlobs(fromMessagePortMain(blobsPort), (request: BlobRequest, signal) =>
      // Only `ModuleApi.blob` routes answer; everything else is a 404 before any handler runs.
      runtime.interactive(() => inProcess.blob({ ...request, signal })),
    );

    if (init.diagnostics && debugPort) {
      serveRpc(
        fromMessagePortMain(debugPort),
        withBuiltIns(
          options.diagnostics?.(context),
          diagnostics({
            db: server.database.db,
            moduleIds: product.map((module) => module.id),
            firstRun,
            dataDir: init.dataDir,
            database: runtime,
            secretStore,
            localUserId: identity.userId,
            organizationId: identity.organizationId,
            mailCipher,
            dispatcher: inProcess,
            ...(fakeAi ? { fakeAi } : {}),
          }),
        ),
      );
    }

    const { recovery } = runtime;
    send({
      kind: 'ready',
      firstRun,
      secretsAvailable,
      // Only the start that rebuilt shows the notice; resumed hooks are not news to the user.
      ...(recovery && !recovery.resumed
        ? {
            recovery: {
              recoveredAt: recovery.recoveredAt,
              corruptDataDir: recovery.corruptDataDir,
              backupRestored: recovery.backup !== null,
            },
          }
        : {}),
    });
    for (const resume of waiting.splice(0)) resume();
  }

  function connect(clientId: number, ports: Electron.MessagePortMain[], main: boolean) {
    const [requestsPort, eventsPort] = ports;
    if (!requestsPort || !eventsPort) return;
    const start = () => {
      if (!dispatcher || shuttingDown) {
        requestsPort.close();
        eventsPort.close();
        return;
      }
      disconnect(clientId);
      const bridge = bridgeClient(
        // While background work is paused, pages only read. Main's own connection keeps the full
        // dispatcher.
        main
          ? dispatcher
          : readOnlyWhile(dispatcher, () => pipeline?.paused === true, options.pausedRefusal),
        fromMessagePortMain(requestsPort),
        fromMessagePortMain(eventsPort),
        database!.interactive,
      );
      const close = () => {
        bridge.close();
        requestsPort.close();
        eventsPort.close();
      };
      // The renderer side goes away on reload or window close.
      requestsPort.once('close', () => disconnect(clientId));
      clients.set(clientId, { bridge, close });
    };
    if (dispatcher) start();
    else waiting.push(start);
  }

  function disconnect(clientId: number) {
    const client = clients.get(clientId);
    if (!client) return;
    clients.delete(clientId);
    client.close();
  }

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const id of [...clients.keys()]) disconnect(id);
    try {
      try {
        send({ kind: 'stopping', step: 'server' });
        await pipeline?.stop();
        await server?.close();
      } finally {
        // Final local-data backup and checkpoint, then the database closes.
        await database?.close((step) => send({ kind: 'stopping', step }));
      }
    } finally {
      send({ kind: 'closed' });
      process.exit(0);
    }
  }

  parent.on('message', (event) => {
    const message: unknown = event.data;
    if (!isObject(message)) return;
    const control = message as unknown as ToUtility;
    switch (control.kind) {
      case 'init':
        boot(control, event.ports).catch((error: unknown) => {
          send({
            kind: 'boot-failed',
            message: error instanceof Error ? error.message : String(error),
          });
          console.error('Embedded server failed to start', error);
        });
        break;
      case 'connect':
        connect(control.clientId, event.ports, control.main === true);
        break;
      case 'disconnect':
        disconnect(control.clientId);
        break;
      case 'shutdown':
        void shutdown();
        break;
    }
  });
}
