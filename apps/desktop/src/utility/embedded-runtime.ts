// SPDX-License-Identifier: AGPL-3.0-only

// The embedded database runtime of the utility process:
// open with the startup integrity check (rebuilding a damaged data directory from the
// newest local-data backup), the maintenance scheduler (checkpoints, idle VACUUM/ANALYZE),
// the 15-minute local-data backup, and the interactive lane for renderer requests.
import {
  activity,
  openEmbeddedDatabase,
  runInteractive,
  startLocalBackups,
  startMaintenance,
  type DataRecovery,
  type DatabaseHandle,
  type EmbeddedLogger,
  type LocalBackups,
  type Maintenance,
  type MaintenanceOptions,
  type OpenEmbeddedOptions,
  type LocalBackupsOptions,
} from '@cophrase/db';
import {
  localDataTables,
  moduleMigrations,
  orderServerModules,
  runAfterRestore,
  type ServerModule,
} from '@cophrase/server';
import { dirname, join } from 'node:path';

/** The quit backup gives up after this; the previous backup stays the newest. */
const QUIT_BACKUP_DEADLINE_MS = 5000;
/** Less WAL than this replays quickly at the next start: no checkpoint on quit. */
const QUIT_CHECKPOINT_MIN_WAL = 8 * 1024 * 1024;

export interface EmbeddedRuntimeOptions {
  /** The PGlite data directory (`<userData>/pglite`). */
  dataDir: string;
  modules: readonly ServerModule[];
  /** Where local-data backups go. Default `<userData>/backups`, next to the data directory. */
  backupsDir?: string;
  log: EmbeddedLogger;
  maintenance?: Omit<MaintenanceOptions, 'log'>;
  backups?: Omit<LocalBackupsOptions, 'db' | 'dir' | 'tables' | 'log'>;
  /** Runs before migrations, inside their transaction (`OpenEmbeddedOptions.beforeMigrate`). */
  beforeMigrate?: OpenEmbeddedOptions['beforeMigrate'];
  /** More tables the local-data backup never holds or restores, as `schema.table`. */
  neverBackedUp?: readonly string[];
}

export interface UtilityDatabase {
  handle: DatabaseHandle;
  /** The data directory was created in this start (first run, or after a rebuild). */
  created: boolean;
  /** Set when the data directory was found damaged and rebuilt in this start. */
  recovery: DataRecovery | undefined;
  backupsDir: string;
  maintenance: Maintenance;
  backups: LocalBackups;
  /** Runs `fn` in the interactive lane and marks the UI active: every renderer request. */
  interactive: <T>(fn: () => Promise<T>) => Promise<T>;
  /**
   * Final backup and checkpoint, then closes the database. Call after the server closed.
   * `progress` is called before each step (the main process extends its kill timer).
   */
  close: (progress?: (step: 'backup' | 'checkpoint' | 'close') => void) => Promise<void>;
}

export async function openUtilityDatabase(
  options: EmbeddedRuntimeOptions,
): Promise<UtilityDatabase> {
  const { dataDir, log } = options;
  const modules = orderServerModules(options.modules, 'embedded');
  const backupsDir = options.backupsDir ?? join(dirname(dataDir), 'backups');
  const opened = await openEmbeddedDatabase({
    dataDir,
    modules: moduleMigrations(modules),
    backupsDir,
    log,
    ...(options.beforeMigrate ? { beforeMigrate: options.beforeMigrate } : {}),
    ...(options.neverBackedUp ? { neverBackedUp: options.neverBackedUp } : {}),
    runtime: {
      onSlow: (timing) => log.info(timing, 'slow embedded database operation'),
    },
  });
  const { handle, recovery } = opened;
  const { db } = handle;
  if (recovery) {
    // The pending record is cleared only after every hook completed; a hook that fails (or a
    // crash) leaves it, and the next start runs the hooks again. The app still starts.
    try {
      await runAfterRestore(modules, db, recovery);
      await opened.completeRecovery();
    } catch (error) {
      log.error({ err: error }, 'post-restore hooks failed; they run again on the next start');
    }
  }
  const maintenance = startMaintenance(db, { ...options.maintenance, log });
  const backups = startLocalBackups({
    ...options.backups,
    db,
    dir: backupsDir,
    tables: localDataTables(modules),
    log,
    ...(options.neverBackedUp ? { neverBackedUp: options.neverBackedUp } : {}),
  });
  let closing: Promise<void> | undefined;
  return {
    handle,
    created: opened.created,
    recovery,
    backupsDir,
    maintenance,
    backups,
    interactive(fn) {
      activity(db);
      return runInteractive(fn);
    },
    close(progress) {
      closing ??= (async () => {
        try {
          progress?.('backup');
          await backups
            .stop({ final: true, deadlineMs: QUIT_BACKUP_DEADLINE_MS })
            .catch((error: unknown) => log.warn({ err: error }, 'final local data backup failed'));
          await maintenance.stop();
          // A checkpoint on quit keeps the next start's WAL replay short; skipped when there
          // is little to replay.
          const wal = await maintenance.walSinceCheckpoint().catch(() => 0);
          if (wal >= QUIT_CHECKPOINT_MIN_WAL) {
            progress?.('checkpoint');
            await maintenance
              .checkpoint()
              .catch((error: unknown) => log.warn({ err: error }, 'checkpoint on quit failed'));
          }
        } finally {
          progress?.('close');
          await handle.close();
        }
      })();
      return closing;
    },
  };
}
