// SPDX-License-Identifier: AGPL-3.0-only

// Maintenance for the embedded database.
// PGlite never checkpoints on its own and has no autovacuum worker, so the app does both:
//
// - CHECKPOINT once enough WAL has been written since the last one, or every few minutes when
//   anything was written. Without it `pg_wal` grows without bound.
// - VACUUM (ANALYZE) on tables with many dead rows, ANALYZE on tables with many changes.
//
// Everything runs in the background lane and only after the UI has been idle for a while
// (`idleMs`). One exception keeps the disk safe: when the WAL passes `forceCheckpointWalBytes`
// a checkpoint runs even while the UI is active (it still waits for queued UI reads).
import type { Database } from './database.ts';
import { embeddedRuntime, type EmbeddedRuntime } from './lanes.ts';

export interface MaintenanceLogger {
  info: (obj: object, message?: string) => void;
  warn: (obj: object, message?: string) => void;
}

export interface MaintenanceOptions {
  /** Idle time (no UI activity) before maintenance runs. Default 2 s. */
  idleMs?: number;
  /** How often the scheduler checks. Default 1 s. */
  tickMs?: number;
  /** Checkpoint when this much WAL was written since the last one. Default 32 MB. */
  checkpointWalBytes?: number;
  /** Checkpoint at least this often when WAL was written. Default 3 minutes. */
  checkpointEveryMs?: number;
  /** Checkpoint even while the UI is active past this much WAL. Default 256 MB. */
  forceCheckpointWalBytes?: number;
  /** How often to look for tables to vacuum or analyze. Default 30 s. */
  vacuumScanEveryMs?: number;
  /** VACUUM (ANALYZE) a table with at least this many dead rows ... Default 1,000. */
  vacuumMinDeadRows?: number;
  /** ... that are at least this fraction of its live rows. Default 0.1. */
  vacuumDeadFraction?: number;
  /** ANALYZE a table with at least this many changes since its last analyze. Default 5,000. */
  analyzeMinChanges?: number;
  /** ... that are at least this fraction of its live rows. Default 0.1. */
  analyzeChangeFraction?: number;
  log?: MaintenanceLogger;
  now?: () => number;
}

export interface MaintenanceAction {
  kind: 'checkpoint' | 'vacuum' | 'analyze';
  /** Schema-qualified table, for vacuum and analyze. */
  table?: string;
  /** WAL since the previous checkpoint, for checkpoints. */
  walBytes?: number;
  ms: number;
  forced?: boolean;
}

export interface Maintenance {
  /** Runs one scheduling round now (what the timer does every `tickMs`). */
  tick: () => Promise<MaintenanceAction[]>;
  /** Checkpoints now, regardless of activity (used before quitting). */
  checkpoint: () => Promise<MaintenanceAction | undefined>;
  /** WAL bytes written since the last checkpoint (0 on Postgres). */
  walSinceCheckpoint: () => Promise<number>;
  /** Stops the timer and waits for a running round. */
  stop: () => Promise<void>;
}

interface TableStats {
  schemaname: string;
  relname: string;
  n_live_tup: string | number;
  n_dead_tup: string | number;
  n_mod_since_analyze: string | number;
}

/** A checkpoint record itself is WAL; timed checkpoints skip anything this small. */
const MIN_TIMED_CHECKPOINT_WAL = 64 * 1024;

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

const noop: Maintenance = {
  tick: () => Promise.resolve([]),
  checkpoint: () => Promise.resolve(undefined),
  walSinceCheckpoint: () => Promise.resolve(0),
  stop: () => Promise.resolve(),
};

/** Starts the maintenance scheduler for an embedded database; a no-op on Postgres. */
export function startMaintenance(db: Database, options: MaintenanceOptions = {}): Maintenance {
  const runtime = embeddedRuntime(db);
  if (!runtime) return noop;
  const maintenance = createMaintenance(runtime, options);
  const tickMs = options.tickMs ?? 1000;
  let stopped = false;
  let running: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    if (stopped) return;
    running = running
      .then(() => (stopped ? [] : maintenance.tick()))
      .catch((error: unknown) => options.log?.warn({ err: error }, 'database maintenance failed'));
  }, tickMs);
  timer.unref();
  return {
    ...maintenance,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

function createMaintenance(
  runtime: EmbeddedRuntime,
  options: MaintenanceOptions,
): Omit<Maintenance, 'stop'> {
  const { scheduler, connection } = runtime;
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? 2000;
  const checkpointWalBytes = options.checkpointWalBytes ?? 32 * 1024 * 1024;
  const checkpointEveryMs = options.checkpointEveryMs ?? 3 * 60_000;
  const forceCheckpointWalBytes = options.forceCheckpointWalBytes ?? 256 * 1024 * 1024;
  const vacuumScanEveryMs = options.vacuumScanEveryMs ?? 30_000;
  const vacuumMinDeadRows = options.vacuumMinDeadRows ?? 1000;
  const vacuumDeadFraction = options.vacuumDeadFraction ?? 0.1;
  const analyzeMinChanges = options.analyzeMinChanges ?? 5000;
  const analyzeChangeFraction = options.analyzeChangeFraction ?? 0.1;
  let lastCheckpointAt = now();
  let lastScanAt = 0;

  const idle = () => scheduler.idleMs() >= idleMs && !scheduler.interactiveWaiting;

  const walSinceCheckpoint = async () => {
    const [row] = await connection.query<{ bytes: string | number }>(
      `select pg_wal_lsn_diff(pg_current_wal_insert_lsn(), (pg_control_checkpoint()).redo_lsn)::bigint as bytes`,
      [],
      { lane: 'background', label: 'maintenance.wal' },
    );
    return Number(row?.bytes ?? 0);
  };

  const checkpoint = async (walBytes: number, forced: boolean): Promise<MaintenanceAction> => {
    const started = performance.now();
    await connection.exec('CHECKPOINT', { lane: 'background', label: 'maintenance.checkpoint' });
    lastCheckpointAt = now();
    const action: MaintenanceAction = {
      kind: 'checkpoint',
      walBytes,
      ms: performance.now() - started,
      ...(forced ? { forced } : {}),
    };
    options.log?.info(action, 'database checkpoint');
    return action;
  };

  const tables = () =>
    connection.query<TableStats>(
      `select schemaname, relname, n_live_tup, n_dead_tup, n_mod_since_analyze
         from pg_stat_user_tables
        order by n_dead_tup desc, n_mod_since_analyze desc`,
      [],
      { lane: 'background', label: 'maintenance.stats' },
    );

  return {
    walSinceCheckpoint,
    async checkpoint() {
      return checkpoint(await walSinceCheckpoint(), false);
    },
    async tick() {
      const actions: MaintenanceAction[] = [];
      const wal = await walSinceCheckpoint();
      if (wal >= forceCheckpointWalBytes && !idle()) {
        actions.push(await checkpoint(wal, true));
        return actions;
      }
      if (!idle()) return actions;
      if (
        wal >= checkpointWalBytes ||
        (wal >= MIN_TIMED_CHECKPOINT_WAL && now() - lastCheckpointAt >= checkpointEveryMs)
      ) {
        actions.push(await checkpoint(wal, false));
      }
      if (now() - lastScanAt < vacuumScanEveryMs) return actions;
      lastScanAt = now();
      for (const table of await tables()) {
        if (!idle()) break;
        const live = Number(table.n_live_tup);
        const dead = Number(table.n_dead_tup);
        const changed = Number(table.n_mod_since_analyze);
        const name = `${quoteIdent(table.schemaname)}.${quoteIdent(table.relname)}`;
        let kind: 'vacuum' | 'analyze' | undefined;
        if (dead >= vacuumMinDeadRows && dead >= vacuumDeadFraction * live) kind = 'vacuum';
        else if (changed >= analyzeMinChanges && changed >= analyzeChangeFraction * live) {
          kind = 'analyze';
        }
        if (!kind) continue;
        const started = performance.now();
        await connection.exec(kind === 'vacuum' ? `VACUUM (ANALYZE) ${name}` : `ANALYZE ${name}`, {
          lane: 'background',
          label: `maintenance.${kind}`,
        });
        const action: MaintenanceAction = {
          kind,
          table: `${table.schemaname}.${table.relname}`,
          ms: performance.now() - started,
        };
        options.log?.info({ ...action, dead, changed }, `database ${kind}`);
        actions.push(action);
      }
      return actions;
    },
  };
}
