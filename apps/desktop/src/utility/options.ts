// SPDX-License-Identifier: AGPL-3.0-only

// The embedding API of the built-in server's process: the options of `startUtility`
// (utility/start.ts). An app that embeds the shell can supply extra server modules, named
// controls the main process sends, job kinds that run while background work is paused, the
// refusal pages get meanwhile, the database's extra steps and tables, and test diagnostics. The
// desktop app passes none: the server runs its own modules and built-in controls only.
import type { ServerConfig } from '@cophrase/config';
import type { Database, OpenEmbeddedOptions } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { SecretCipher as MailSecretCipher, AwaitsPassword } from '@cophrase/mail';
import type {
  BlobService,
  FilesystemBlobStore,
  InProcessDispatcher,
  ServerModule,
} from '@cophrase/server';
import type { RpcHandlers } from '../shared/rpc.ts';
import type { PausedRefusal } from './pipeline.ts';

/** What the options' server modules are built with, once the server's storage exists. */
export interface UtilityModuleContext {
  /** The owned-blob store beside the database (uploads, archives). */
  blobStore: FilesystemBlobStore;
  blobs: BlobService;
  config: ServerConfig;
  /** The PGlite data directory. */
  dataDir: string;
}

/** What the options' controls and diagnostics reach, once the server has booted. */
export interface UtilityContext {
  db: Database;
  /** The local identity's one workspace and its user. */
  organizationId: Id<'org'>;
  userId: string;
  /** The cipher secrets are sealed with (safeStorage through the main process). */
  cipher: MailSecretCipher;
  /** The server's in-process dispatcher (requests as the local user). */
  dispatcher: InProcessDispatcher;
}

/** One named control: what it returns (or resolves with) goes back to the main process. */
export type UtilityControl = (payload: never) => unknown;

export interface UtilityOptions {
  /** Extra modules for the built-in server, built once its storage exists. */
  modules?: (context: UtilityModuleContext) => readonly ServerModule[];
  /**
   * Named controls the main process can send (`DesktopHost.builtIn.control`). The built-in
   * `pause`, `resume` and `status` keep their meaning.
   */
  controls?: (context: UtilityContext) => Readonly<Record<string, UtilityControl>>;
  /**
   * Job kinds that keep running while background work is paused (sends always do). The main
   * process pauses it through the built-in `pause` control or `launch({ paused })`, for
   * maintenance on the data while the app runs (a consistent copy of the data folder, for
   * example).
   */
  runWhilePaused?: readonly string[];
  /** The answer to a page's change while background work is paused, in the options' words. */
  pausedRefusal?: PausedRefusal;
  /**
   * Runs in the same transaction before any module migrates, when the database opens; a host can
   * create or adjust its own tables and journal rows here (`OpenEmbeddedOptions.beforeMigrate`).
   */
  beforeMigrate?: OpenEmbeddedOptions['beforeMigrate'];
  /** More tables the local-data backup never holds or restores, as `schema.table`. */
  neverBackedUp?: readonly string[];
  /**
   * Whether an IMAP mailbox waits for its password to arrive on its own (the options' modules
   * bring mailboxes in without it); offers `mail.mailbox.transfer_password` (see
   * `LinkingOptions.awaitsPassword`).
   */
  awaitsPassword?: AwaitsPassword;
  /** Extra test diagnostics (end-to-end tests only, on the debug port). */
  diagnostics?: (context: UtilityContext) => Readonly<Record<string, UtilityControl>>;
}

/** `extra` handlers with the built-in ones on top: the options can add names, not replace them. */
export function withBuiltIns(
  extra: Readonly<RpcHandlers> | undefined,
  builtIn: RpcHandlers,
): RpcHandlers {
  return { ...extra, ...builtIn };
}
