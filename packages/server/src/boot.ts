// SPDX-License-Identifier: AGPL-3.0-only

// Boot sequence: database, migrations (core + modules), the migration check, the identity
// provider (the one given, else the local identity, which a networked server serves only where it is
// allowed), the event fan-out, the app, the job runner, then listen (remote) or not (embedded).
import type { ServerConfig } from '@cophrase/config';
import type { Deployment } from '@cophrase/contracts';
import type { WorkspaceMode } from './context.ts';
import {
  assertLocalIdentityAllowed,
  localIdentity,
  type IdentityHost,
  type IdentityProvider,
  type LocalIdentityPolicy,
  type ServerIdentity,
} from './identity.ts';
import { createMcpModule } from './modules/mcp/index.ts';
import {
  assertMigrationsApplied,
  createDatabase,
  latestSeq,
  runMigrations,
  type DatabaseConfig,
  type DatabaseHandle,
  type MigrationModule,
  type LocalIdentity,
  type RunMigrationsOptions,
} from '@cophrase/db';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { createEventHub, createLocalEventFanout, type EventFanout } from './events.ts';
import type { FanoutLog } from './events-postgres.ts';
import { createReadiness, type HostReadinessCheck } from './health.ts';
import {
  createJobRunner,
  type JobDefinition,
  type JobRunner,
  type JobRunnerOptions,
} from './jobs.ts';
import type { ServerModule } from './module.ts';
import type { WorkspacePolicy } from './workspace-policy.ts';
import { PRUNE_CHANGES_JOB, pruneChangesJob } from './retention.ts';
import { createServer, orderServerModules, type NetworkOptions } from './server.ts';

/** Migration entries for modules that own tables. */
export function moduleMigrations(modules: readonly ServerModule[]): MigrationModule[] {
  return modules
    .filter((module) => module.migrations)
    .map((module) => ({
      id: module.id,
      migrationsFolder: module.migrations!.folder,
      requires: (module.requires?.modules ?? []).filter((id) =>
        modules.some((other) => other.id === id && other.migrations),
      ),
    }));
}

/**
 * Core jobs (change-log retention), the identity provider's (`ServerIdentity.jobs`) and every
 * module's job kinds.
 */
export function serverJobs(
  modules: readonly ServerModule[],
  config: Pick<ServerConfig, 'CHANGES_RETENTION_DAYS'>,
  identityJobs: Readonly<Record<string, JobDefinition>> = {},
): Record<string, JobDefinition> {
  const jobs: Record<string, JobDefinition> = {
    [PRUNE_CHANGES_JOB]: pruneChangesJob(config.CHANGES_RETENTION_DAYS),
  };
  for (const [kind, definition] of Object.entries(identityJobs)) {
    if (jobs[kind]) throw new Error(`Job kind "${kind}" is registered twice`);
    jobs[kind] = definition;
  }
  for (const module of modules) {
    for (const [kind, definition] of Object.entries(module.jobs ?? {})) {
      if (jobs[kind]) throw new Error(`Job kind "${kind}" is registered twice`);
      jobs[kind] = definition;
    }
  }
  return jobs;
}

/** Where a networked server listens. */
export interface ListenAddress {
  host: string;
  port: number;
}

/** A networked server listens here unless told otherwise: loopback only. */
export const DEFAULT_LISTEN: ListenAddress = { host: '127.0.0.1', port: 4400 };

export interface EventFanoutContext {
  /** Connection losses and recoveries. */
  log?: FanoutLog;
}

/**
 * Builds the event fan-out between server processes; may connect first (a listening database
 * connection), hence the promise.
 */
export type EventFanoutFactory = (
  context: EventFanoutContext,
) => EventFanout | Promise<EventFanout>;

/** `C` is the configuration the host boots with; the identity provider receives the same. */
export interface BootOptions<C extends ServerConfig = ServerConfig> {
  config: C;
  modules?: readonly ServerModule[];
  deployment: Deployment;
  /** One workspace per server or several. Default `single`. */
  workspaceMode?: WorkspaceMode;
  /** An open database; when omitted, boot opens `databaseConfig` and closes it again. */
  database?: DatabaseHandle;
  /** The database boot opens when `database` is omitted. Default PGlite in `config.DATA_DIR`. */
  databaseConfig?: DatabaseConfig;
  /**
   * Apply pending migrations at boot. Default true; the boot check runs either way. Pass false
   * when migrations run separately before boot.
   */
  migrate?: boolean;
  /**
   * Runs in the same transaction before any module migrates; a host can create or adjust its own
   * tables and journal rows here (`RunMigrationsOptions.beforeMigrate`). Only with `migrate`.
   */
  beforeMigrate?: RunMigrationsOptions['beforeMigrate'];
  /**
   * Where a networked server listens, or false to not listen. Default `DEFAULT_LISTEN` in remote
   * deployment; embedded deployment never listens.
   */
  listen?: ListenAddress | false;
  /**
   * Serve the local identity on a networked server without an identity provider (development
   * only: refused in production and off a loopback listen address). Default false.
   */
  allowLocalIdentity?: boolean;
  /** How a networked server is reached (`createServer`'s `network`). */
  network?: NetworkOptions;
  /**
   * How server events reach clients connected to other server processes. Default: this process
   * only.
   */
  eventFanout?: EventFanoutFactory;
  /** Job runner settings, or false to not start one. */
  jobRunner?:
    | Omit<
        JobRunnerOptions,
        'db' | 'jobs' | 'events' | 'modules' | 'runCommand' | 'deriveCommandId'
      >
    | false;
  logger?: FastifyServerOptions['logger'];
  heartbeatMs?: number;
  /** The host's own `/readyz` check, applied per request (networked servers). Default none. */
  readinessCheck?: HostReadinessCheck;
  /**
   * The host's workspace policy (creating workspaces, adding members, linking mailboxes, access
   * states). Default none: everything allowed, every workspace `ok`.
   */
  workspacePolicy?: WorkspacePolicy;
  /**
   * Who is calling. Default: `localIdentity()`. A networked server without one boots only where the
   * local identity is allowed (`assertLocalIdentityAllowed`: development, on a loopback address).
   */
  identity?: IdentityProvider<C>;
}

export interface BootedServer {
  app: FastifyInstance;
  database: DatabaseHandle;
  deployment: Deployment;
  jobs: JobRunner | undefined;
  /** The one caller when every request has the same one (`ServerIdentity.fixed`). */
  localIdentity: LocalIdentity | undefined;
  /** Listening address in remote deployment. */
  address: string | undefined;
  /**
   * Stops the job runner, closes the app (in-flight requests finish first), then the identity
   * provider, and closes the database if boot opened it.
   */
  close: () => Promise<void>;
}

export async function bootServer<C extends ServerConfig>(
  options: BootOptions<C>,
): Promise<BootedServer> {
  const { config, deployment } = options;
  const workspaceMode = options.workspaceMode ?? 'single';
  const listenAddress =
    deployment === 'remote' && options.listen !== false
      ? (options.listen ?? DEFAULT_LISTEN)
      : undefined;
  const localIdentityPolicy: LocalIdentityPolicy = {
    allowed: options.allowLocalIdentity === true,
    production: config.NODE_ENV === 'production',
    listenHost: (listenAddress ?? DEFAULT_LISTEN).host,
  };
  const given = options.modules ?? [];
  // The identity provider's own tables migrate ahead of the caller's modules (which may build on
  // them), whether or not the caller passed them too.
  const providerTables = (options.identity?.tables ?? []).filter(
    (module) => !given.some((other) => other.id === module.id),
  );
  const modules = orderServerModules([...providerTables, ...given], deployment, workspaceMode);
  const ownsDatabase = !options.database;
  const database =
    options.database ??
    (await createDatabase(options.databaseConfig ?? { dataDir: config.DATA_DIR }));
  let app: FastifyInstance | undefined;
  let jobs: JobRunner | undefined;
  let identity: ServerIdentity | undefined;
  let fanout: EventFanout | undefined;
  try {
    const migrations = moduleMigrations(modules);
    if (options.migrate !== false) {
      await runMigrations(
        database.db,
        migrations,
        options.beforeMigrate ? { beforeMigrate: options.beforeMigrate } : {},
      );
    }
    await assertMigrationsApplied(database.db, migrations);

    let serverModules = modules;
    const mcpTools = modules.some((module) => module.mcpTools);
    if (mcpTools && deployment === 'embedded') {
      // Desktop app: local MCP clients through the desktop app (stdio), no network endpoint.
      serverModules = [
        ...serverModules,
        createMcpModule({ capability: { url: null, oauth: false, apiKeys: false, stdio: true } }),
      ];
    }
    if (!options.identity && deployment === 'remote') {
      // Never a silent fall to the local identity: refused unless it is allowed here.
      try {
        assertLocalIdentityAllowed(deployment, localIdentityPolicy);
      } catch (error) {
        throw new Error(
          `A networked server needs an identity provider (bootServer's identity): ${(error as Error).message}`,
          { cause: error },
        );
      }
    }
    const provider: IdentityProvider<C> = options.identity ?? localIdentity();
    const host: IdentityHost<C> = {
      db: database.db,
      config,
      deployment,
      localIdentityPolicy,
      modules,
      closeStreams: (ended) => {
        if (ended.sessionIds) app?.cophrase.closeSessionStreams(ended.sessionIds);
        if (ended.tokenIds) app?.cophrase.closeTokenStreams(ended.tokenIds);
      },
      log: {
        info: (obj, message) => app?.log.info(obj, message),
        warn: (obj, message) => app?.log.warn(obj, message),
        error: (obj, message) => app?.log.error(obj, message),
      },
    };
    identity = await provider.start(host);
    serverModules = [...serverModules, ...(identity.modules ?? [])];

    // Server events reach clients on every process through the host's fan-out (this process
    // only by default). After a gap (a dropped listening connection) clients are told to pull
    // from the latest seq.
    fanout = options.eventFanout
      ? await options.eventFanout({
          log: {
            info: (obj, message) => app?.log.info(obj, message),
            warn: (obj, message) => app?.log.warn(obj, message),
          },
        })
      : createLocalEventFanout();
    const events = createEventHub({
      fanout,
      latestSeq: (organizationId) => latestSeq(database.db, organizationId),
      onGapError: (error) =>
        app?.log.warn({ err: error }, 'could not tell clients to pull after an event gap'),
    });
    // Networked servers serve /healthz and /readyz; the job runner is read once it has started.
    const readiness =
      deployment === 'remote'
        ? createReadiness({
            db: database.db,
            migrations,
            jobs: () => jobs,
            onCheckFailed: (check, error) =>
              app?.log.warn(
                { event: 'readiness_failed', err: error, check },
                'readiness check failed',
              ),
            ...(options.readinessCheck ? { hostCheck: options.readinessCheck } : {}),
          })
        : undefined;
    app = await createServer({
      config,
      db: database.db,
      modules: serverModules,
      deployment,
      workspaceMode,
      localIdentityPolicy,
      ...(options.network ? { network: options.network } : {}),
      events,
      serverIdentity: identity,
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
      ...(readiness ? { readiness } : {}),
      ...(options.workspacePolicy ? { workspacePolicy: options.workspacePolicy } : {}),
    });
    await identity.started?.(app);

    // `jobRunner: false`: this process only serves requests (a restore check, maintenance).
    if (options.jobRunner !== false) {
      const appLog = app.log;
      jobs = createJobRunner({
        db: database.db,
        // With the identity provider's modules and jobs.
        jobs: serverJobs(serverModules, config, identity.jobs),
        events,
        modules: serverModules,
        runCommand: app.cophrase.runCommand,
        deriveCommandId: app.cophrase.deriveCommandId,
        ...(identity.systemMail ? { systemMail: identity.systemMail } : {}),
        log: {
          debug: (obj, message) => appLog.debug(obj, message),
          info: (obj, message) => appLog.info(obj, message),
          warn: (obj, message) => appLog.warn(obj, message),
          error: (obj, message) => appLog.error(obj, message),
        },
        ...(options.jobRunner ?? {}),
      });
      await jobs.start();
    }

    const address = listenAddress ? await app.listen(listenAddress) : undefined;

    const booted = app;
    const runner = jobs;
    const activeIdentity = identity;
    const activeFanout = fanout;
    return {
      app: booted,
      database,
      deployment,
      jobs: runner,
      localIdentity: identity.fixed,
      address,
      async close() {
        await runner?.stop();
        try {
          try {
            await booted.close();
            booted.cophrase.events.close();
            await activeFanout.close();
          } finally {
            // After the app has drained: requests still in flight while it closes resolve callers
            // and use what the identity provider installed until they finish.
            await activeIdentity.close?.();
          }
        } finally {
          if (ownsDatabase) await database.close();
        }
      },
    };
  } catch (error) {
    // A provider's close that throws (even synchronously) neither hides the boot error nor
    // skips the rest of the cleanup.
    const started = identity;
    await Promise.resolve()
      .then(() => started?.close?.())
      .catch(() => {});
    await jobs?.stop().catch(() => {});
    await app?.close().catch(() => {});
    await fanout?.close().catch(() => {});
    if (ownsDatabase) await database.close().catch(() => {});
    throw error;
  }
}
