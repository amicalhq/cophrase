// SPDX-License-Identifier: AGPL-3.0-only

// Opening the embedded database: open, check integrity, migrate, and recover a damaged data
// directory.
//
// Only real damage triggers a rebuild: a table that cannot be read or counted consistently,
// or a data directory that does not open for a reason other than the machine's resources
// (disk full, permissions, too many files, memory). A migration journal that differs from the
// code or a schema that differs from the recorded hash is a bug or a tampered install, not
// damage: it is a fatal start error shown to the user and never "repaired".
//
// Recovery never deletes anything and survives a crash at any point:
// 1. a fresh database is built in `<parent>/data-rebuild-<ts>`: created, migrated, and the
//    newest readable local-data backup restored into it. Any failure removes that directory
//    and leaves the original untouched (a later start tries again);
// 2. a `recovery-pending` record is written next to the data directory (fsync'd);
// 3. the damaged directory moves to `<parent>/data-corrupt-<ts>` and the rebuilt one takes its
//    place. A crash between the renames is finished on the next start from the record;
// 4. the caller runs the modules' `afterRestore` hooks (for example a mail re-sync) and then
//    `completeRecovery()`, which removes the record. Until then every start reports the
//    recovery again, so the hooks run until they complete (they must be idempotent).
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  listLocalBackups,
  readLocalBackup,
  restoreLocalBackup,
  type LocalBackup,
  type RestoreResult,
} from './backup.ts';
import {
  createDatabase as createDatabaseDefault,
  isDataDirInitialized,
  type DatabaseHandle,
  type EmbeddedOptions,
} from './database.ts';
import { checkIntegrity, recordSchemaHash, type IntegrityProblem } from './integrity.ts';
import { runMigrations, type MigrationModule, type RunMigrationsOptions } from './migrations.ts';

export interface EmbeddedLogger {
  info: (obj: object, message?: string) => void;
  warn: (obj: object, message?: string) => void;
  error: (obj: object, message?: string) => void;
}

export interface OpenEmbeddedOptions extends EmbeddedOptions {
  dataDir: string;
  /** Module migrations (core is implicit). */
  modules: readonly MigrationModule[];
  /** Local-data backups, restored when the database had to be rebuilt. */
  backupsDir?: string;
  /**
   * Runs in the same transaction before any module migrates; a host can create or adjust its own
   * tables and journal rows here (`RunMigrationsOptions.beforeMigrate`).
   */
  beforeMigrate?: RunMigrationsOptions['beforeMigrate'];
  /** More tables a restored backup may never write, as `schema.table` (`NEVER_BACKED_UP`). */
  neverBackedUp?: readonly string[];
  /** Run the integrity check on an existing data directory. Default true. */
  check?: boolean;
  log?: EmbeddedLogger;
  now?: () => Date;
  /** @internal Replaces `createDatabase` (tests inject open failures). */
  openDatabase?: typeof createDatabaseDefault;
}

/** What happened when a damaged database was rebuilt. */
export interface DataRecovery {
  /** When the rebuild happened (ISO 8601). */
  recoveredAt: string;
  /** Why the database was rebuilt. */
  problems: IntegrityProblem[];
  /** Where the damaged data directory was moved; it is never deleted automatically. */
  corruptDataDir: string;
  /** The restored backup, or null when there was none (or none was readable). */
  backup: {
    path: string;
    createdAt: string;
    restored: RestoreResult['restored'];
    skipped: RestoreResult['skipped'];
    dangling: RestoreResult['dangling'];
  } | null;
  /** True when this start resumed a recovery an earlier start did not complete. */
  resumed: boolean;
}

export interface OpenEmbeddedResult {
  handle: DatabaseHandle;
  /** The data directory had to be created (first run, or after recovery). */
  created: boolean;
  /**
   * Set while a rebuild is pending completion: in the start that rebuilt the database, and in
   * every later start until `completeRecovery()` ran.
   */
  recovery: DataRecovery | undefined;
  /** Marks the recovery complete (after the `afterRestore` hooks); a no-op without one. */
  completeRecovery: () => Promise<void>;
}

/** Why the embedded database could not start; shown to the user, never repaired. */
export class EmbeddedDatabaseError extends Error {
  readonly kind: 'resource' | 'migrations' | 'schema' | 'rebuild';
  readonly problems: IntegrityProblem[];
  constructor(
    kind: EmbeddedDatabaseError['kind'],
    message: string,
    problems: IntegrityProblem[] = [],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'EmbeddedDatabaseError';
    this.kind = kind;
    this.problems = problems;
  }
}

/** Filesystem and resource errors: the machine's state, not damage to the database. */
const RESOURCE_CODES = ['ENOSPC', 'EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOMEM'];

/** The resource error code in `error` or its causes, if any. */
export function resourceErrorCode(error: unknown): string | undefined {
  for (let current: unknown = error, depth = 0; current && depth < 8; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && RESOURCE_CODES.includes(code)) return code;
    const text =
      current instanceof Error ? current.message : typeof current === 'string' ? current : '';
    const found = RESOURCE_CODES.find((candidate) => text.includes(candidate));
    if (found) return found;
    if (/no space left on device/i.test(text)) return 'ENOSPC';
    if (/out of memory/i.test(text)) return 'ENOMEM';
    if (/permission denied|operation not permitted/i.test(text)) return 'EACCES';
    if (/too many open files/i.test(text)) return 'EMFILE';
    current = current instanceof Error ? current.cause : undefined;
  }
  return undefined;
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace('.', '');
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const REBUILD_PREFIX = 'data-rebuild-';
const CORRUPT_PREFIX = 'data-corrupt-';

interface PendingRecovery {
  version: 1;
  recoveredAt: string;
  problems: IntegrityProblem[];
  corruptDataDir: string;
  rebuildDir: string;
  backup: DataRecovery['backup'];
}

const pendingPath = (dataDir: string) =>
  join(dirname(dataDir), `${basename(dataDir)}.recovery-pending.json`);

async function fsyncPath(path: string, flags: 'r' | 'r+' = 'r') {
  // Windows cannot open a directory for fsync; renames there are durable once they return.
  if (process.platform === 'win32') return;
  const handle = await open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readPending(dataDir: string): Promise<PendingRecovery | undefined> {
  try {
    return JSON.parse(await readFile(pendingPath(dataDir), 'utf8')) as PendingRecovery;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writePending(dataDir: string, pending: PendingRecovery) {
  const path = pendingPath(dataDir);
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(pending), { mode: 0o600 });
  await fsyncPath(temporary, 'r+');
  await rename(temporary, path);
  await fsyncPath(dirname(dataDir));
}

/** Finishes the directory swap of a recovery an earlier start began; returns its record. */
async function resumeSwap(dataDir: string, log?: EmbeddedLogger) {
  const pending = await readPending(dataDir);
  if (!pending) return undefined;
  if (existsSync(pending.rebuildDir)) {
    if (existsSync(dataDir) && !existsSync(pending.corruptDataDir)) {
      await rename(dataDir, pending.corruptDataDir);
    }
    if (!existsSync(dataDir)) await rename(pending.rebuildDir, dataDir);
    await fsyncPath(dirname(dataDir));
    log?.warn({ corruptDataDir: pending.corruptDataDir }, 'finished an interrupted rebuild');
  }
  return pending;
}

/** Rebuild directories left by a start that crashed before its swap began. */
async function removeStaleRebuilds(dataDir: string, keep: string | undefined) {
  const parent = dirname(dataDir);
  for (const name of await readdir(parent).catch(() => [] as string[])) {
    const path = join(parent, name);
    if (name.startsWith(REBUILD_PREFIX) && path !== keep) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

async function migrate(
  handle: DatabaseHandle,
  modules: readonly MigrationModule[],
  options: RunMigrationsOptions,
) {
  await runMigrations(handle.db, modules, options);
  await recordSchemaHash(handle.db);
}

/**
 * Opens (or creates) the embedded database in `dataDir`, migrated and checked, and rebuilds a
 * damaged one from the newest local-data backup (see the file comment). Throws
 * `EmbeddedDatabaseError` for a start that must not continue.
 */
export async function openEmbeddedDatabase(
  options: OpenEmbeddedOptions,
): Promise<OpenEmbeddedResult> {
  const { dataDir, modules, log } = options;
  const migrations: RunMigrationsOptions = options.beforeMigrate
    ? { beforeMigrate: options.beforeMigrate }
    : {};
  const now = options.now ?? (() => new Date());
  const databaseOptions: EmbeddedOptions = {
    ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(options.template ? { template: options.template } : {}),
  };
  const parent = dirname(dataDir);
  const createDatabase = options.openDatabase ?? createDatabaseDefault;
  await mkdir(parent, { recursive: true });

  const pending = await resumeSwap(dataDir, log);
  await removeStaleRebuilds(dataDir, undefined);
  const result = (
    handle: DatabaseHandle,
    created: boolean,
    record: PendingRecovery | undefined,
    resumed = true,
  ) => ({
    handle,
    created,
    recovery: record
      ? {
          recoveredAt: record.recoveredAt,
          problems: record.problems,
          corruptDataDir: record.corruptDataDir,
          backup: record.backup,
          resumed,
        }
      : undefined,
    async completeRecovery() {
      if (!record) return;
      await rm(pendingPath(dataDir), { force: true });
      await fsyncPath(parent).catch(() => {});
    },
  });

  if (!isDataDirInitialized(dataDir)) {
    await mkdir(dataDir, { recursive: true });
    const handle = await createDatabase({ dataDir, ...databaseOptions });
    try {
      await migrate(handle, modules, migrations);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    return result(handle, true, pending);
  }

  let problems: IntegrityProblem[] = [];
  let handle: DatabaseHandle | undefined;
  try {
    handle = await createDatabase({ dataDir, ...databaseOptions });
  } catch (error) {
    const code = resourceErrorCode(error);
    if (code) {
      throw new EmbeddedDatabaseError(
        'resource',
        `The local database could not be opened (${code}): ${message(error)}`,
        [],
        { cause: error },
      );
    }
    problems = [{ check: 'open', message: `open failed: ${message(error)}` }];
  }
  if (handle && options.check !== false) {
    const report = await checkIntegrity(handle.db, modules);
    log?.info(
      { tables: report.tables, rows: report.rows, ms: Math.round(report.durationMs) },
      'embedded database integrity check',
    );
    problems = report.problems;
    const resource = problems.find(
      (problem) => problem.check === 'table' && resourceErrorCode(problem.message),
    );
    if (resource) {
      await handle.close().catch(() => {});
      throw new EmbeddedDatabaseError(
        'resource',
        `The local database could not be read: ${resource.message}`,
        problems,
      );
    }
    if (problems.length > 0 && !problems.some((problem) => problem.check === 'table')) {
      await handle.close().catch(() => {});
      const kind = problems.some((problem) => problem.check === 'migrations')
        ? 'migrations'
        : 'schema';
      throw new EmbeddedDatabaseError(
        kind,
        kind === 'migrations'
          ? 'The local database was migrated by a different build of the app.'
          : 'The local database schema differs from the one this app recorded.',
        problems,
      );
    }
  }
  if (handle && problems.length === 0) {
    // A failing migration is a bug, not damage, and a database another version of the app
    // migrated is refused: both are thrown, never "repaired".
    try {
      await migrate(handle, modules, migrations);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    return result(handle, false, pending);
  }
  await handle?.close().catch(() => {});
  log?.error({ problems }, 'embedded database is damaged; rebuilding it');

  const recoveredAt = now();
  const rebuildDir = join(parent, `${REBUILD_PREFIX}${timestamp(recoveredAt)}`);
  const corruptDataDir = join(parent, `${CORRUPT_PREFIX}${timestamp(recoveredAt)}`);
  let backup: DataRecovery['backup'] = null;
  try {
    await mkdir(rebuildDir, { recursive: true });
    const rebuilt = await createDatabase({ dataDir: rebuildDir, ...databaseOptions });
    try {
      await migrate(rebuilt, modules, migrations);
      for (const file of options.backupsDir ? await listLocalBackups(options.backupsDir) : []) {
        let snapshot: LocalBackup;
        try {
          snapshot = await readLocalBackup(file.path);
        } catch (error) {
          log?.warn({ path: file.path, err: error }, 'skipping unreadable local data backup');
          continue;
        }
        const restored = await restoreLocalBackup(rebuilt.db, snapshot, {
          ...(options.neverBackedUp ? { neverBackedUp: options.neverBackedUp } : {}),
        });
        backup = { path: file.path, createdAt: snapshot.createdAt, ...restored };
        break;
      }
    } finally {
      await rebuilt.close();
    }
  } catch (error) {
    await rm(rebuildDir, { recursive: true, force: true }).catch(() => {});
    throw new EmbeddedDatabaseError(
      'rebuild',
      `The local database is damaged and could not be rebuilt: ${message(error)}`,
      problems,
      { cause: error },
    );
  }

  const fresh: PendingRecovery = {
    version: 1,
    recoveredAt: recoveredAt.toISOString(),
    problems,
    corruptDataDir,
    rebuildDir,
    backup,
  };
  await writePending(dataDir, fresh);
  await rename(dataDir, corruptDataDir);
  await rename(rebuildDir, dataDir);
  await fsyncPath(parent);
  log?.warn(
    { corruptDataDir, backup: backup?.path ?? null, skipped: backup?.skipped ?? [] },
    'embedded database rebuilt',
  );
  return result(await createDatabase({ dataDir, ...databaseOptions }), true, fresh, false);
}

/**
 * Builds an initialised, empty data directory as a gzipped tarball (PGlite `dumpDataDir`).
 * Shipping it with the app lets first run unpack it instead of running `initdb`, which
 * peaks at about 1.5 GB of memory. The template must
 * come from the same PGlite version that opens it; build it from the bundled package.
 */
export async function createDataDirTemplate(outputPath: string): Promise<number> {
  const workDir = `${outputPath}.work`;
  await rm(workDir, { recursive: true, force: true });
  const client = new PGlite(workDir, { extensions: { vector } });
  try {
    await client.waitReady;
    await client.exec('CHECKPOINT');
    const blob = await client.dumpDataDir('gzip');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, bytes);
    return bytes.length;
  } finally {
    await client.close().catch(() => {});
    if (existsSync(workDir)) await rm(workDir, { recursive: true, force: true });
  }
}
