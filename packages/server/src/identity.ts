// SPDX-License-Identifier: AGPL-3.0-only

// Who is calling: the server's identity provider, an extension point of `bootServer`
// (`BootOptions.identity`). The default, `localIdentity()`, serves every request as one local
// user who owns one workspace, with no sign-in: that is what the desktop app's built-in server
// runs. An app that composes the server can supply another identity provider instead (for
// example one with sign-in and several people). A provider starts once at boot, after
// migrations and before the server is created, and answers with how requests are resolved to a
// caller, plus the modules, routes and jobs it needs.
import type { ServerConfig } from '@cophrase/config';
import type { Deployment } from '@cophrase/contracts';
import { type Database, type Executor, ensureLocalIdentity } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { FastifyInstance } from 'fastify';
import { localIdentityResolver, type IdentityResolver } from './context.ts';
import type { JobDefinition, SystemMail } from './jobs.ts';
import type { ClientTraits, ServerModule } from './module.ts';

/** A session that is still live, as `ServerIdentity.liveSession` answers. */
export interface LiveClientSession {
  userId: Id<'usr'>;
  /** What the provider says about the session's client (`RequestContext.client`). */
  client?: ClientTraits;
}

/** Log lines a provider writes; dropped until the server exists. */
export interface IdentityLog {
  info: (obj: object, message: string) => void;
  warn: (obj: object, message: string) => void;
  error: (obj: object, message: string) => void;
}

/** What a provider gets at boot: `C` is the configuration the host booted with. */
export interface IdentityHost<C extends ServerConfig = ServerConfig> {
  db: Database;
  config: C;
  deployment: Deployment;
  /** Where the local identity may be served (`assertLocalIdentityAllowed`). */
  localIdentityPolicy: LocalIdentityPolicy;
  /** The modules the caller passed, in load order. */
  modules: readonly ServerModule[];
  /** Ends the event streams of sessions or credentials that ended. Usable once the server runs. */
  closeStreams: (ended: { sessionIds?: readonly string[]; tokenIds?: readonly string[] }) => void;
  log: IdentityLog;
}

/** How the server resolves its callers, as a started provider answers. */
export interface ServerIdentity {
  /**
   * The caller of a request, or null when it carries no valid credential. A provider that serves
   * every request as one caller, credential or not, must also set `fixed`: that is what makes a
   * remote deployment refuse it unless the local identity is allowed there.
   */
  resolve: IdentityResolver;
  /**
   * Re-checks the caller of an open event stream. Default `resolve`. A provider whose `resolve`
   * counts requests against a limit answers here without counting.
   */
  revalidate?: IdentityResolver;
  /** Modules this provider needs loaded, after the caller's. */
  modules?: readonly ServerModule[];
  /**
   * Runs once on the new app, before the server adds its own request hooks and routes: an
   * `onRequest` hook added here runs before every other one (identity, cross-site and access
   * checks included), so it can answer a request before any of them sees it.
   */
  prepare?: (app: FastifyInstance) => void;
  /**
   * Routes outside `/v1/`, registered on the root app after the server's core routes. The
   * server's identity check covers only `/v1/` and `/connect/`; these routes check their own
   * callers.
   */
  routes?: (app: FastifyInstance) => void | Promise<void>;
  /**
   * Looks up a client session that is still live at `now`, by id. Signed blob URLs (links a
   * client's embedded web view loads without its bearer header) are minted and accepted only when
   * this is given, and every signed URL is checked against it when used.
   */
  liveSession?: (
    db: Executor,
    sessionId: Id<'ses'>,
    now: Date,
  ) => Promise<LiveClientSession | null>;
  /**
   * Job kinds of the provider, registered beside the server's own when the job runner starts.
   * Unlike a module's, their kinds need no module-id prefix; a kind registered twice fails boot.
   */
  jobs?: Readonly<Record<string, JobDefinition>>;
  /**
   * The one caller, when every request has the same one. Required of any provider whose
   * `resolve` answers a caller for a request without credentials: a remote deployment refuses a
   * fixed caller unless the local identity is allowed there (`assertLocalIdentityAllowed`), and
   * that check runs only when this is set.
   */
  fixed?: { userId: Id<'usr'>; organizationId: Id<'org'> };
  /** The server's own mail, for jobs' notices (`JobContext.systemMail`). */
  systemMail?: SystemMail;
  /** Runs once the server is created, before it listens. */
  started?: (app: FastifyInstance) => Promise<void>;
  /** Runs at shutdown once the job runner has stopped and the app has drained its requests. */
  close?: () => Promise<void>;
}

/** Decides who is calling (`BootOptions.identity`). `C` is the configuration it needs at boot. */
export interface IdentityProvider<C extends ServerConfig = ServerConfig> {
  /**
   * Modules whose tables the provider reads and writes: boot migrates them with the caller's
   * modules, before `start`. One the caller already passes (same id) is not added again.
   */
  tables?: readonly ServerModule[];
  /** Called once at boot, after migrations and before the server is created. */
  start(host: IdentityHost<C>): Promise<ServerIdentity>;
}

/**
 * Where a `remote` deployment may serve the local identity (every request as one local user,
 * without credentials). The desktop's embedded server always may; a remote one only for
 * development.
 */
export interface LocalIdentityPolicy {
  /** The host allows it (development only). Default false. */
  allowed?: boolean;
  /** The server runs in production, where it is never allowed. Default false. */
  production?: boolean;
  /** The address the server listens on, which must be a loopback address. Default `127.0.0.1`. */
  listenHost?: string;
}

const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

/**
 * Throws unless the deployment may serve the local identity: embedded always; a remote one only
 * when the policy allows it, outside production, listening on a loopback address.
 */
export function assertLocalIdentityAllowed(
  deployment: Deployment,
  policy: LocalIdentityPolicy = {},
): void {
  if (deployment !== 'remote') return;
  if (policy.allowed !== true) {
    throw new Error(
      'The local identity on a networked server must be allowed by its host (development only)',
    );
  }
  if (policy.production === true) {
    throw new Error('The local identity is not allowed on a networked server in production');
  }
  if (!LOOPBACK_HOSTS.includes(policy.listenHost ?? '127.0.0.1')) {
    throw new Error('The local identity on a networked server needs a loopback listen address');
  }
}

/**
 * Every request is this one caller, owner of its one workspace. Throws when the deployment may
 * not serve it (`assertLocalIdentityAllowed`).
 */
export function localServerIdentity(
  deployment: Deployment,
  policy: LocalIdentityPolicy,
  identity: { userId: Id<'usr'>; organizationId: Id<'org'> },
): ServerIdentity {
  assertLocalIdentityAllowed(deployment, policy);
  return { resolve: localIdentityResolver(deployment, identity), fixed: identity };
}

/**
 * One user who owns one workspace, made on first start. No sign-in. Embedded servers, and remote
 * ones only where the host allows it (`assertLocalIdentityAllowed`); a refused start writes
 * nothing.
 */
export function localIdentity(): IdentityProvider {
  return {
    async start(host) {
      // Checked before the local user is made, so a refused boot leaves no rows behind.
      assertLocalIdentityAllowed(host.deployment, host.localIdentityPolicy);
      const identity = await ensureLocalIdentity(host.db);
      return {
        ...localServerIdentity(host.deployment, host.localIdentityPolicy, identity),
        started(app) {
          // Only reached on a remote deployment whose host allows the local identity (checked above).
          if (host.deployment === 'remote') {
            app.log.warn(
              '!!! The local identity is on: every request is served as the local user without sign-in. Development only. !!!',
            );
          }
          return Promise.resolve();
        },
      };
    },
  };
}
