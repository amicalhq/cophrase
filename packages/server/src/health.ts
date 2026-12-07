// SPDX-License-Identifier: AGPL-3.0-only

// Public health endpoints of a networked server: `/healthz` (the process answers) and `/readyz`
// (database reachable, every migration journal applied, job runner alive). Both are public and
// outside `/v1/`; they never return error details, which go to the log instead.
import { assertMigrationsApplied, type Database, type MigrationModule } from '@cophrase/db';
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { JobRunner } from './jobs.ts';

export type HealthCheckState = 'ok' | 'failed' | 'disabled';

export interface Readiness {
  ready: boolean;
  checks: {
    database: HealthCheckState;
    migrations: HealthCheckState;
    jobs: HealthCheckState;
    /** The host's own check (`ReadinessOptions.hostCheck`), present only when it has one. */
    host?: HealthCheckState;
  };
}

/** What a host's readiness check sees of a `/readyz` request. */
export interface ReadinessRequest {
  headers: Readonly<Record<string, string | string[] | undefined>>;
}

/**
 * A host's own readiness check, run on every `/readyz` request after the built-in checks and
 * never cached: the name of what failed, or undefined when ready. It sees the request, so it may
 * answer some callers differently (a platform's probes and outside monitors, say).
 */
export type HostReadinessCheck = (request: ReadinessRequest) => string | undefined;

export interface ReadinessOptions {
  db: Database;
  migrations: readonly MigrationModule[];
  /** The job runner, once started; undefined when the server runs without one. */
  jobs: () => JobRunner | undefined;
  /**
   * A settled result is reused this long, so a public endpoint can't drive database load.
   * Default 2 s. A check still running is always reused, whatever its age.
   */
  cacheMs?: number;
  /** A check that hasn't answered in this long counts as failed. Default 3 s. */
  timeoutMs?: number;
  /** Receives a failed check's error (logged by the server). */
  onCheckFailed?: (check: keyof Readiness['checks'], error: unknown) => void;
  /** The host's own check, applied per request (`HostReadinessCheck`). */
  hostCheck?: HostReadinessCheck;
}

/** Resolves with `work`, or rejects after `ms`. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`check did not answer within ${ms} ms`)), ms);
    timer.unref();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A coalescing, briefly cached readiness check with a timeout per check; the host's check, when
 * there is one, is applied to each request on top of the cached result.
 */
export function createReadiness(
  options: ReadinessOptions,
): (request?: ReadinessRequest) => Promise<Readiness> {
  const cacheMs = options.cacheMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 3_000;
  let inFlight: Promise<Readiness> | undefined;
  let settled: { at: number; result: Readiness } | undefined;

  const check = async (): Promise<Readiness> => {
    const fail = (name: keyof Readiness['checks'], error: unknown): HealthCheckState => {
      options.onCheckFailed?.(name, error);
      return 'failed';
    };
    let database: HealthCheckState = 'ok';
    let migrations: HealthCheckState = 'ok';
    try {
      await within(options.db.execute(sql`select 1`), timeoutMs);
    } catch (error) {
      database = fail('database', error);
    }
    if (database === 'ok') {
      try {
        await within(assertMigrationsApplied(options.db, options.migrations), timeoutMs);
      } catch (error) {
        migrations = fail('migrations', error);
      }
    } else {
      migrations = 'failed';
    }
    const runner = options.jobs();
    let jobs: HealthCheckState = 'disabled';
    if (runner) {
      jobs = runner.alive() ? 'ok' : fail('jobs', new Error('job runner is not polling'));
    }
    return {
      ready: database === 'ok' && migrations === 'ok' && jobs !== 'failed',
      checks: { database, migrations, jobs },
    };
  };

  const shared = (): Promise<Readiness> => {
    if (inFlight) return inFlight;
    if (settled && Date.now() - settled.at < cacheMs) return Promise.resolve(settled.result);
    // `check` never rejects: every failure becomes a failed check.
    const current = check().then((result) => {
      settled = { at: Date.now(), result };
      inFlight = undefined;
      return result;
    });
    inFlight = current;
    return current;
  };

  const hostCheck = options.hostCheck;
  if (!hostCheck) return () => shared();
  return async (request = { headers: {} }) => {
    const result = await shared();
    const failed = hostCheck(request);
    if (failed !== undefined) {
      options.onCheckFailed?.('host', new Error(`host check "${failed}" failed`));
    }
    const host: HealthCheckState = failed === undefined ? 'ok' : 'failed';
    return {
      ready: result.ready && host === 'ok',
      checks: { ...result.checks, host },
    };
  };
}

/** Registers `/healthz` and `/readyz` (public, no store). */
export function registerHealthRoutes(
  app: FastifyInstance,
  readiness: (request?: ReadinessRequest) => Promise<Readiness>,
): void {
  app.get('/healthz', { config: { public: true } }, (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return reply.send({ status: 'ok' });
  });
  app.get('/readyz', { config: { public: true } }, async (request, reply) => {
    const result = await readiness({ headers: request.headers });
    reply.header('cache-control', 'no-store');
    reply.status(result.ready ? 200 : 503);
    return reply.send({ status: result.ready ? 'ready' : 'not_ready', checks: result.checks });
  });
}
