// SPDX-License-Identifier: AGPL-3.0-only

// Starts the embedded server in a utility process and owns its internal ports: secrets
// (safeStorage, served here), blobs (for the `cophrase://` handler), the control port (pausing
// and resuming background work, and the controls the options add: `UtilityOptions.controls`) and
// the test-only diagnostics port.
import { MessageChannelMain, utilityProcess, type UtilityProcess } from 'electron';
import { join } from 'node:path';
import { createBlobClient } from '../shared/blob-stream.ts';
import type { FromUtility, RecoveryNotice, ToUtility } from '../shared/control.ts';
import { fromMessagePortMain, isObject } from '../shared/ports.ts';
import { createRpcClient, serveRpc, type RpcClient } from '../shared/rpc.ts';
import { secretsHandlers, type SecretStorageStatus } from './secrets-bridge.ts';

export interface ServerReady {
  firstRun: boolean;
  secretsAvailable: boolean;
  recovery: RecoveryNotice | undefined;
}

export interface EmbeddedServer {
  ready: Promise<ServerReady>;
  blobs: ReturnType<typeof createBlobClient>;
  diagnostics: RpcClient | undefined;
  /** Named controls: `pause`, `resume`, `status` and the ones `UtilityOptions.controls` adds. */
  control: RpcClient;
  pid: number | undefined;
  /** Hands a renderer's request and event ports to the server. */
  connect(
    clientId: number,
    requests: Electron.MessagePortMain,
    events: Electron.MessagePortMain,
    /** Main's own connection (pages only read while background work is paused). */
    main?: boolean,
  ): void;
  disconnect(clientId: number): void;
  /**
   * Asks the server to close the database and exit. It is killed when a shutdown step
   * (server, backup, checkpoint, close) takes longer than `timeoutMs`, or after
   * `maxMs` in all.
   */
  stop(timeoutMs?: number, maxMs?: number): Promise<void>;
  onUnexpectedExit(listener: (code: number) => void): void;
}

export function startEmbeddedServer(options: {
  dataDir: string;
  diagnostics: boolean;
  secrets: SecretStorageStatus;
  /** Start with background work paused (only the job kinds that run while paused run). */
  paused?: boolean;
}): EmbeddedServer {
  const child: UtilityProcess = utilityProcess.fork(join(__dirname, 'utility.cjs'), [], {
    serviceName: 'CoPhrase Embedded Server',
    stdio: 'inherit',
  });
  const post = (message: ToUtility, ports: Electron.MessagePortMain[] = []) =>
    child.postMessage(message, ports);

  const secrets = new MessageChannelMain();
  const blobs = new MessageChannelMain();
  const control = new MessageChannelMain();
  const debug = options.diagnostics ? new MessageChannelMain() : undefined;
  serveRpc(fromMessagePortMain(secrets.port1), secretsHandlers(options.secrets));
  const blobClient = createBlobClient(fromMessagePortMain(blobs.port1));
  const diagnostics = debug ? createRpcClient(fromMessagePortMain(debug.port1)) : undefined;
  const controlClient = createRpcClient(fromMessagePortMain(control.port1));

  let stopping = false;
  let exited = false;
  const exitListeners: Array<(code: number) => void> = [];
  const exitPromise = new Promise<void>((resolve) => {
    child.once('exit', (code) => {
      exited = true;
      diagnostics?.close();
      controlClient.close();
      if (!stopping) for (const listener of exitListeners) listener(code);
      resolve();
    });
  });

  let onProgress: (() => void) | undefined;
  const ready = new Promise<ServerReady>((resolve, reject) => {
    child.on('message', (message: unknown) => {
      if (!isObject(message)) return;
      const event = message as FromUtility;
      if (event.kind === 'ready') {
        resolve({
          firstRun: event.firstRun,
          secretsAvailable: event.secretsAvailable,
          recovery: event.recovery,
        });
      } else if (event.kind === 'boot-failed') reject(new Error(event.message));
      else if (event.kind === 'stopping') onProgress?.();
    });
    void exitPromise.then(() => reject(new Error('The embedded server exited during startup')));
  });

  child.once('spawn', () => {
    post(
      {
        kind: 'init',
        dataDir: options.dataDir,
        diagnostics: options.diagnostics,
        secrets: options.secrets.available
          ? { available: true }
          : { available: false, reason: options.secrets.reason },
        ...(options.paused ? { paused: true } : {}),
      },
      [secrets.port2, blobs.port2, control.port2, ...(debug ? [debug.port2] : [])],
    );
  });

  return {
    ready,
    blobs: blobClient,
    diagnostics,
    control: controlClient,
    get pid() {
      return child.pid;
    },
    connect(clientId, requests, events, main) {
      post({ kind: 'connect', clientId, ...(main ? { main: true } : {}) }, [requests, events]);
    },
    disconnect(clientId) {
      if (!exited) post({ kind: 'disconnect', clientId });
    },
    async stop(timeoutMs = 10_000, maxMs = 30_000) {
      if (exited) return;
      stopping = true;
      let timer = setTimeout(() => child.kill(), timeoutMs);
      // Each shutdown step restarts the step timer (a final backup or checkpoint is not
      // killed halfway); the overall cap still holds.
      onProgress = () => {
        clearTimeout(timer);
        timer = setTimeout(() => child.kill(), timeoutMs);
      };
      const cap = setTimeout(() => child.kill(), maxMs);
      post({ kind: 'shutdown' });
      await exitPromise;
      clearTimeout(timer);
      clearTimeout(cap);
    },
    onUnexpectedExit(listener) {
      exitListeners.push(listener);
    },
  };
}
