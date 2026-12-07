// SPDX-License-Identifier: AGPL-3.0-only

// The Fastify host: core endpoints (capabilities, session, commands, changes, snapshot,
// events) plus every module's routes, commands, entities and scopes.
import cors from '@fastify/cors';
import type { ServerConfig } from '@cophrase/config';
import {
  API_VERSION,
  ChangesQuery,
  SnapshotBatchRequest,
  SnapshotQuery,
  type CapabilitiesResponse,
  type ChangesResponse,
  type Deployment,
  type Scope,
  type ServerEvent,
  type SessionResponse,
  type SnapshotBatchEntry,
  type SnapshotBatchResponse,
  type SnapshotResponse,
} from '@cophrase/contracts';
import {
  latestSeq,
  organizationScope,
  trustedScope,
  orderModules,
  readChanges,
  runInteractive,
  type Database,
  type Executor,
  type LocalIdentity,
  members,
  organizations,
  users,
} from '@cophrase/db';
import { idSchema, type Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { ServerResponse } from 'node:http';
import { assertTokenRoute, type RouteScope } from './api-scopes.ts';
import { sendBlob } from './blob-response.ts';
import { installCompression } from './compression.ts';
import {
  signedBlobKey,
  signedBlobMinter,
  signedBlobQuery,
  verifySignedBlobToken,
} from './signed-blobs.ts';
import { createCommandExecutor, type CommandIdDeriver, type CommandRunner } from './commands.ts';
import { registerApiDocs } from './openapi.ts';
import { MIN_CLIENT_VERSION } from './version.ts';
import {
  assertLocalIdentityAllowed,
  type LocalIdentityPolicy,
  type ServerIdentity,
} from './identity.ts';
import { registerLocalMcpRoute } from './mcp-endpoint.ts';
import { PLATFORM_MODULE_ID, platformModule } from './modules/platform/index.ts';
import { membershipsOf } from './workspaces/list.ts';
import { hasBearerScheme, memberContext, type WorkspaceMode } from './context.ts';
import { createEventHub, type EventHub } from './events.ts';
import { installModuleAccess } from './access.ts';
import { installNotificationHooks, notificationHooks } from './notification-hooks.ts';
import { ServerError, badRequestFromZod, installErrorHandlers } from './errors.ts';
import { createFeatureFlags, type FeatureFlagReader } from './feature-flags.ts';
import { registerHealthRoutes, type Readiness, type ReadinessRequest } from './health.ts';
import {
  installWorkspacePolicy,
  workspaceAccess,
  OPEN_WORKSPACE_POLICY,
  workspaceSuspendedError,
  type WorkspacePolicy,
} from './workspace-policy.ts';
import { installSessionEndedListener } from './session-ended.ts';
import { requestedWorkspace, workspaceResolutionError } from './workspace-request.ts';
import type {
  Capabilities,
  CapabilityContext,
  CommandDefinition,
  EntityDefinition,
  ModuleApi,
  RequestContext,
  ScopeGrant,
  ServerModule,
} from './module.ts';

export interface ServerRuntime {
  deployment: Deployment;
  db: Database;
  /** Modules in load (dependency) order. */
  modules: readonly ServerModule[];
  events: EventHub;
  /**
   * The one caller when every request has the same one (`ServerIdentity.fixed`): the local
   * identity in embedded mode, and on a networked server whose host allows it.
   */
  localIdentity: LocalIdentity | undefined;
  /** The caller's readable scopes: core `user` and `organization`, plus module `scopeAccess`. */
  resolveScopes: (ctx: RequestContext, db?: Executor) => Promise<ScopeGrant[]>;
  /** The in-process command runner (`ModuleApi.runCommand`; jobs get it too). */
  runCommand: CommandRunner;
  /** Keyed in-process command ids (`ModuleApi.deriveCommandId`). */
  deriveCommandId: CommandIdDeriver;
  /**
   * These sessions ended (revoked or reset): ends their open event streams at once and tells the
   * modules' notification hooks (`sessionEnded`), which drop what they keep for them.
   */
  closeSessionStreams: (sessionIds: readonly string[]) => void;
  /** Ends the open event streams of these tokens at once (a revoked token). */
  closeTokenStreams: (tokenIds: readonly string[]) => void;
  /**
   * A person lost a workspace (it left their workspaces, or it was deleted): their
   * open event streams stop carrying it and say `workspace_removed`, whatever session or token
   * opened them. A stream pinned to that one workspace (a token's) ends.
   */
  closeMemberStreams: (member: { userId: string; organizationId: string }) => void;
  /**
   * A person gained a workspace: their open event streams across workspaces say
   * `workspace_added` and carry it from now on (unless it is suspended). Pinned streams don't
   * change.
   */
  openMemberStreams: (member: { userId: string; organizationId: string }) => void;
  /** The host's workspace policy, or the open one (`OPEN_WORKSPACE_POLICY`). */
  workspacePolicy: WorkspacePolicy;
  /** Every route registered, with its declaration (the API reference and the declaration test). */
  routes: readonly RegisteredRoute[];
  /** Commands available in this deployment, by type. */
  commands: ReadonlyMap<string, CommandDefinition>;
}

/** A route as registered: method, pattern and its declaration. */
export interface RegisteredRoute {
  method: string;
  url: string;
  public: boolean;
  apiScope: RouteScope | undefined;
  summary: string | undefined;
  /** The module that registered it; undefined for core routes. */
  module: string | undefined;
}

declare module 'fastify' {
  interface FastifyInstance {
    cophrase: ServerRuntime;
  }
  interface FastifyRequest {
    cophraseContext: RequestContext | null;
  }
  interface FastifyContextConfig {
    /** The route needs no authenticated caller. */
    public?: boolean;
    /**
     * `false`: its responses are never compressed (they hold a secret beside content someone
     * else wrote; see `compression.ts`).
     */
    compress?: boolean;
    /** Registered with `ModuleApi.blob`; the only routes `BLOB_ONLY_HEADER` requests reach. */
    blob?: boolean;
    /**
     * What a token caller needs here: a scope, `person` (never a token), or `command`
     * (`/v1/commands`: each command declares its own). Undeclared routes refuse tokens.
     */
    apiScope?: RouteScope;
    /** One line for the API reference (`/docs`). */
    summary?: string;
    /**
     * A client session may call the route without naming a workspace; it then acts in the
     * person's personal workspace. Only for routes about the person rather than a workspace:
     * listing their workspaces (so a desktop whose shown workspace is gone finds where to go).
     */
    personalWorkspaceFallback?: boolean;
    /**
     * The route works in a suspended workspace (the workspace policy's `suspended` state): the
     * workspace list, capabilities, session and event stream, and what leaves, deletes or
     * restores a workspace. Every other route in a suspended workspace is refused (`forbidden`
     * with the policy's reason) once the caller is resolved. `POST /v1/commands` defers to each
     * command's own `allowWhenSuspended`.
     */
    allowWhenSuspended?: boolean;
    /**
     * A URL-loaded `GET` (an image, a download): the workspace may be named with
     * `?workspace=<organization id>` instead of the header, checked exactly like it. Every
     * `ModuleApi.blob` route takes it.
     */
    workspaceQuery?: boolean;
    /**
     * A provider push endpoint (`PROVIDER_PUSH_PREFIX`): the provider calls it without a browser,
     * session or Origin, and the route authenticates each notification by its own secret or
     * signed token. Exempt from the cross-site rule; only public routes under the prefix may
     * carry it (checked when the route is registered).
     */
    providerPush?: boolean;
  }
}

/**
 * Marks an in-process request as a blob fetch (`InProcessDispatcher.blob`, behind the
 * desktop's `cophrase://` scheme). Such requests reach only `ModuleApi.blob` routes; every
 * other route answers 404 before its handler runs.
 */
export const BLOB_ONLY_HEADER = 'x-cophrase-blob-only';

/**
 * OAuth redirect targets: browsers arrive here from a provider's consent screen, at a path
 * registered with that provider. Same identity rules as `/v1/` routes.
 */
export const CONNECT_PREFIX = '/connect/';

/** What an unmatched request's path logs as (it may hold anything, a token included). */
export const UNMATCHED_ROUTE_LOG = '[unmatched route]';

/**
 * The request as it appears in logs: the matched route pattern (`/v1/blobs/:id`), never the raw
 * path, and never a query string. Paths and queries can carry secrets (links with tokens, OAuth
 * codes); an unmatched request logs no path at all.
 */
export function redactedRequestLog(request: {
  method: string;
  url: string;
  routeOptions?: { url?: string | undefined } | undefined;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number | undefined } | null;
}): Record<string, unknown> {
  const pattern = request.routeOptions?.url;
  const route = pattern === undefined || pattern === '' ? UNMATCHED_ROUTE_LOG : pattern;
  return {
    method: request.method,
    url: request.url.includes('?') ? `${route}?[redacted]` : route,
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}

/**
 * Fields no log line carries, wherever a caller put them: credentials and the headers that hold
 * them, at the top level and one level down. Values are replaced, keys kept.
 */
export const LOG_REDACT_PATHS: readonly string[] = [
  'authorization',
  'cookie',
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'secret',
  'headers',
  'req.headers',
  '*.authorization',
  '*.cookie',
  '*.password',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.secret',
];

function redactedLogger(
  logger: FastifyServerOptions['logger'] | undefined,
): FastifyServerOptions['logger'] {
  if (!logger) return false;
  const base = logger === true ? {} : logger;
  const given = base.redact;
  const paths = Array.isArray(given) ? given : (given?.paths ?? []);
  return {
    ...base,
    redact: {
      ...(given && !Array.isArray(given) ? given : {}),
      paths: [...new Set([...LOG_REDACT_PATHS, ...paths])],
    },
    serializers: { ...base.serializers, req: redactedRequestLog },
  };
}

/** Where provider push endpoints live (the only routes `providerPush` may mark). */
export const PROVIDER_PUSH_PREFIX = '/v1/push/';

/**
 * Whether a request is exempt from `assertSameSiteWrite`: its matched route is a provider push
 * endpoint. Decided on the route's pattern and config, never the raw URL.
 */
export function isProviderPushRoute(request: FastifyRequest): boolean {
  const pattern = request.routeOptions.url;
  return (
    request.routeOptions.config?.providerPush === true &&
    request.routeOptions.config.public === true &&
    pattern !== undefined &&
    pattern.startsWith(PROVIDER_PUSH_PREFIX)
  );
}

function isApiRoute(pattern: string): boolean {
  return pattern.startsWith('/v1/') || pattern.startsWith(CONNECT_PREFIX);
}

/** The built-in server's own URL, where its API and OAuth callbacks are reached. */
export const DEFAULT_PUBLIC_URL = 'http://localhost:4400';

/** How a networked server is reached (remote deployment). */
export interface NetworkOptions {
  /** This server's own URL (the API reference, allowed origins). Default `DEFAULT_PUBLIC_URL`. */
  publicUrl?: string;
  /**
   * Origins allowed to call the API with credentials (cross-origin requests and same-site
   * writes), beside `publicUrl`'s own. Default none: only `publicUrl`'s origin.
   */
  allowedOrigins?: readonly string[];
  /**
   * Proxies whose forwarded client address is trusted (IP addresses or CIDR ranges), for rate
   * limits behind a reverse proxy or tunnel. Default none: the connection's address counts.
   */
  trustProxy?: readonly string[];
  /**
   * The key (32 bytes, base64) that signed file URLs for client sessions derive from. Default
   * none: no signed file URLs are minted or accepted.
   */
  signedFileKey?: string;
}

export interface CreateServerOptions {
  config: ServerConfig;
  db: Database;
  modules?: readonly ServerModule[];
  deployment: Deployment;
  /** One workspace per server or several. Default `single`. */
  workspaceMode?: WorkspaceMode;
  /** How a networked server is reached. Defaults as in `NetworkOptions`. */
  network?: NetworkOptions;
  /**
   * Where a fixed caller (the local identity) may be served on a networked server
   * (`assertLocalIdentityAllowed`); `production` defaults to the config's `NODE_ENV`. Default:
   * not allowed.
   */
  localIdentityPolicy?: LocalIdentityPolicy;
  /**
   * How callers are resolved: what a started identity provider answered (`bootServer` passes
   * it). For the local identity: `localServerIdentity(deployment, policy, identity)`.
   */
  serverIdentity: ServerIdentity;
  logger?: FastifyServerOptions['logger'];
  events?: EventHub;
  /** SSE heartbeat interval. Default 25 s. */
  heartbeatMs?: number;
  /**
   * Every this many heartbeats an SSE stream re-resolves its caller and ends when the session,
   * the membership or the workspace changed (expiry, a reset from the shell, removal). Default 2.
   */
  revalidateEveryHeartbeats?: number;
  /** Serves the public `/healthz` and `/readyz` with this readiness check (networked servers). */
  readiness?: (request?: ReadinessRequest) => Promise<Readiness>;
  /** Feature flags (`feature-flags.ts`). Default: read from this server's database. */
  featureFlags?: FeatureFlagReader;
  /**
   * The host's workspace policy (`workspace-policy.ts`). Default none: everything allowed, every
   * workspace `ok`.
   */
  workspacePolicy?: WorkspacePolicy;
}

/** Orders modules so dependencies load first, and checks their deployment requirements. */
export function orderServerModules(
  given: readonly ServerModule[],
  deployment: Deployment,
  /** The server's workspace mode, checked against each module's `requires.workspaceMode`. */
  workspaceMode?: WorkspaceMode,
): ServerModule[] {
  // The platform module (settings, notifications) is part of every server.
  const modules = given.some((module) => module.id === PLATFORM_MODULE_ID)
    ? given
    : [platformModule, ...given];
  const byId = new Map(modules.map((module) => [module.id, module]));
  const ordered = orderModules(
    modules.map((module) => ({
      id: module.id,
      migrationsFolder: module.migrations?.folder ?? '',
      requires: module.requires?.modules ?? [],
    })),
  )
    .slice(1)
    .map((entry) => byId.get(entry.id)!);
  for (const module of ordered) {
    const allowed = module.requires?.deployment;
    if (allowed && !allowed.includes(deployment)) {
      throw new Error(
        `Module "${module.id}" runs only in ${allowed.join(', ')} deployment, not ${deployment}`,
      );
    }
    const modes = module.requires?.workspaceMode;
    if (modes && workspaceMode && !modes.includes(workspaceMode)) {
      throw new Error(
        `Module "${module.id}" runs only in ${modes.join(', ')} workspace mode, not ${workspaceMode}`,
      );
    }
  }
  return ordered;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request forgery: a state-changing `/v1/` or `/connect/` request that relies on the
 * browser's cookie (or, in development, the local identity) must come from the server's own
 * origin or a trusted one. Browsers send `Origin` on such requests; without it, `Sec-Fetch-Site`
 * must say same-origin, same-site or none. Requests with neither are not from a browser page.
 * Bearer (client session or token) requests carry their own credential and are exempt.
 */
export function assertSameSiteWrite(request: FastifyRequest, allowedOrigins: Set<string>): void {
  if (SAFE_METHODS.has(request.method) || hasBearerScheme(request)) return;
  const origin = request.headers.origin;
  if (typeof origin === 'string') {
    if (allowedOrigins.has(origin)) return;
    throw new ServerError('forbidden', 'Cross-site request refused', { reason: 'origin' });
  }
  const site = request.headers['sec-fetch-site'];
  if (site === undefined || site === 'same-origin' || site === 'same-site' || site === 'none') {
    return;
  }
  throw new ServerError('forbidden', 'Cross-site request refused', { reason: 'origin' });
}

/** An open event stream, as the runtime's membership hooks reach it. */
interface OpenStream {
  cleanup: () => void;
  userId: string;
  sessionId?: string;
  tokenId?: string;
  /** One workspace for the stream's life (see `GET /v1/events`): it ends when that one is lost. */
  pinned: boolean;
  /** The workspaces the stream serves (its events are delivered unless suspended). */
  workspaces: ReadonlySet<Id<'org'>>;
  /** The person lost a workspace: stop carrying it and say `workspace_removed`. */
  lose: (organizationId: Id<'org'>) => void;
  /** The person gained a workspace: say `workspace_added` and carry it unless suspended. */
  gain: (organizationId: Id<'org'>) => Promise<void>;
}

/** Most workspaces one event stream names with `?workspaces=`. */
export const MAX_STREAM_WORKSPACES = 100;

/**
 * The workspaces an event stream names (`?workspaces=org_a,org_b`), or undefined without the
 * parameter. Malformed: `bad_request`.
 */
export function namedStreamWorkspaces(query: unknown): Id<'org'>[] | undefined {
  const value = (query as Record<string, unknown> | null | undefined)?.workspaces;
  if (value === undefined) return undefined;
  const ids = typeof value === 'string' ? value.split(',').map((id) => id.trim()) : [];
  const parsed = ids.map((id) => idSchema('org').safeParse(id));
  if (
    ids.length === 0 ||
    ids.length > MAX_STREAM_WORKSPACES ||
    parsed.some((result) => !result.success)
  ) {
    throw new ServerError('bad_request', 'workspaces must list workspace ids, comma-separated', {
      parameter: 'workspaces',
    });
  }
  return [...new Set(parsed.map((result) => result.data as Id<'org'>))];
}

/** True when an event stream asks for the caller's recent `ai_chat` events (`?replay=ai_chat`). */
export function replaysAiChat(query: unknown): boolean {
  const value = (query as Record<string, unknown> | null | undefined)?.replay;
  return typeof value === 'string' && value.split(',').includes('ai_chat');
}

/** The authenticated caller of a route; throws 401 when there is none. */
export function requestContext(request: FastifyRequest): RequestContext {
  const ctx = request.cophraseContext;
  if (!ctx) throw new ServerError('unauthenticated', 'Sign in required');
  return ctx;
}

function scopeKey(scope: Scope): string {
  return `${scope.type}\u0000${scope.id}`;
}

export async function createServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const { config, db, deployment } = options;
  const workspaceMode = options.workspaceMode ?? 'single';
  const network = options.network ?? {};
  const publicUrl = network.publicUrl ?? DEFAULT_PUBLIC_URL;
  const trustedOrigins = [...(network.allowedOrigins ?? [])];
  const modules = orderServerModules(options.modules ?? [], deployment, workspaceMode);
  const identity = options.serverIdentity;
  // One fixed caller for every request: on a networked server only where the local identity is.
  if (identity.fixed) {
    assertLocalIdentityAllowed(deployment, {
      production: config.NODE_ENV === 'production',
      ...options.localIdentityPolicy,
    });
  }
  const resolveIdentity = identity.resolve;
  const revalidateIdentity = identity.revalidate ?? identity.resolve;
  const events = options.events ?? createEventHub();
  const featureFlags = options.featureFlags ?? createFeatureFlags(db);
  const heartbeatMs = options.heartbeatMs ?? 25_000;
  const revalidateEvery = Math.max(1, options.revalidateEveryHeartbeats ?? 2);

  const commandRegistry = new Map<string, CommandDefinition>();
  const entityRegistry = new Map<string, EntityDefinition>();
  for (const module of modules) {
    for (const command of module.commands ?? []) {
      if (command.deployments && !command.deployments.includes(deployment)) continue;
      if (commandRegistry.has(command.type)) {
        throw new Error(`Command type "${command.type}" is registered twice`);
      }
      commandRegistry.set(command.type, command);
    }
    for (const entity of module.entities ?? []) {
      if (entityRegistry.has(entity.name)) {
        throw new Error(`Entity "${entity.name}" is registered twice`);
      }
      entityRegistry.set(entity.name, entity);
    }
  }

  const resolveScopes = async (ctx: RequestContext, executor: Executor = db) => {
    const scopes: ScopeGrant[] = [
      { type: 'user', id: ctx.userId },
      { type: 'organization', id: ctx.organizationId },
    ];
    for (const module of modules) {
      if (module.scopeAccess) scopes.push(...(await module.scopeAccess(ctx, executor)));
    }
    // One entry per scope. Fail closed: once any module limits a scope to some entities, it stays
    // limited (the union of the limited lists), so a whole grant from another module can never
    // widen a member's view of a mailbox to its owner's data.
    const merged = new Map<string, ScopeGrant>();
    for (const scope of scopes) {
      const key = scopeKey(scope);
      const seen = merged.get(key);
      if (!seen) {
        merged.set(
          key,
          scope.entities ? { ...scope, entities: [...scope.entities] } : { ...scope },
        );
      } else if (scope.entities) {
        seen.entities = [...new Set([...(seen.entities ?? []), ...scope.entities])];
      }
    }
    return [...merged.values()];
  };

  const commandIdPurposes = modules.flatMap((module) => module.commandIdPurposes ?? []);
  const executor = createCommandExecutor({
    db,
    registry: commandRegistry,
    events,
    commandIdPurposes,
  });

  // Open SSE streams with their caller and cleanup. Cleanups stop the heartbeat and the hub
  // subscriptions before a stream ends, so nothing writes after end.
  const streams = new Map<ServerResponse, OpenStream>();
  const endStream = (stream: ServerResponse) => {
    const entry = streams.get(stream);
    entry?.cleanup();
    stream.end();
  };
  // Every path that ends sessions calls this after the change commits, so it is also where
  // notification hooks hear of it (a push module deletes the session's device).
  const closeSessionStreams = (sessionIds: readonly string[]) => {
    const ended = new Set(sessionIds);
    for (const [stream, entry] of [...streams]) {
      if (entry.sessionId !== undefined && ended.has(entry.sessionId)) endStream(stream);
    }
    for (const sessionId of ended) void notificationHooks.sessionEnded(sessionId);
  };
  const closeTokenStreams = (tokenIds: readonly string[]) => {
    const ended = new Set(tokenIds);
    for (const [stream, entry] of [...streams]) {
      if (entry.tokenId !== undefined && ended.has(entry.tokenId)) endStream(stream);
    }
  };
  const closeMemberStreams = (member: { userId: string; organizationId: string }) => {
    const organizationId = member.organizationId as Id<'org'>;
    for (const [stream, entry] of [...streams]) {
      if (entry.userId !== member.userId) continue;
      if (entry.pinned) {
        if (entry.workspaces.has(organizationId)) endStream(stream);
        continue;
      }
      entry.lose(organizationId);
    }
  };
  const openMemberStreams = (member: { userId: string; organizationId: string }) => {
    for (const entry of [...streams.values()]) {
      if (entry.userId !== member.userId || entry.pinned) continue;
      void entry.gain(member.organizationId as Id<'org'>);
    }
  };
  const routes: RegisteredRoute[] = [];
  /** The module whose routes are registering (undefined for core routes). */
  let currentModule: string | undefined;

  const app = Fastify({
    logger: redactedLogger(options.logger),
    // The forwarded client address counts only from listed proxies (rate limits, sessions).
    trustProxy: network.trustProxy?.length ? [...network.trustProxy] : false,
  });
  // Modules' mail grants and audit sinks, reachable from module code (`access.ts`).
  const removeModuleAccess = installModuleAccess(modules);
  // The host's workspace policy, reachable from module code the same way.
  const removeWorkspacePolicy = installWorkspacePolicy(options.workspacePolicy);
  // Modules' notification hooks (`notification-hooks.ts`), the same way.
  const removeNotificationHooks = installNotificationHooks(modules, (error, event) =>
    app.log.warn(
      { event, errorName: error instanceof Error ? error.name : typeof error },
      'notification hook failed',
    ),
  );
  // Sessions ended by jobs (a workspace deletion's removals) reach this server too.
  const removeSessionEnded = installSessionEndedListener(closeSessionStreams);
  app.addHook('onClose', () => {
    removeModuleAccess();
    removeWorkspacePolicy();
    removeNotificationHooks();
    removeSessionEnded();
    return Promise.resolve();
  });
  app.decorate('cophrase', {
    deployment,
    db,
    modules,
    events,
    localIdentity: identity.fixed,
    resolveScopes,
    runCommand: executor.run,
    deriveCommandId: executor.deriveCommandId,
    closeSessionStreams,
    closeTokenStreams,
    closeMemberStreams,
    openMemberStreams,
    workspacePolicy: options.workspacePolicy ?? OPEN_WORKSPACE_POLICY,
    routes,
    commands: commandRegistry,
  } satisfies ServerRuntime);
  // Every route with its declaration, core and module routes alike (child contexts inherit it).
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    const config = (route.config ?? {}) as {
      public?: boolean;
      apiScope?: RouteScope;
      summary?: string;
    };
    for (const method of methods) {
      if (method === 'HEAD') continue;
      routes.push({
        method,
        url: route.url,
        public: config.public === true,
        apiScope: config.apiScope,
        summary: config.summary,
        module: currentModule,
      });
    }
  });
  app.decorateRequest('cophraseContext', null);
  installErrorHandlers(app);
  // `br` or `gzip` for API answers on every deployment (not only behind a CDN).
  installCompression(app);
  // The identity provider's own early hooks: they run before every hook below.
  identity.prepare?.(app);
  // A request is someone waiting: on the embedded database its statements go ahead of
  // background work (sync, jobs) in the lane scheduler, on a networked server as in the desktop app.
  // The rest of the request's hooks and its handler run inside this context.
  app.addHook('onRequest', (_request, _reply, done) => {
    runInteractive(done);
  });

  if (deployment === 'remote') {
    await app.register(cors, {
      origin: trustedOrigins,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      // A browser client on another origin of the same site reads these (downloads name their file;
      // a refusal says when to try again).
      exposedHeaders: ['Content-Disposition', 'Retry-After'],
      // Browsers cap this (Chromium at 2 hours); it saves a preflight per request.
      maxAge: 600,
    });
  }

  // Signed blob URLs for client sessions: networked servers only, when the identity provider can say which
  // sessions are live (`liveSession`); the key derives from the host's signed file key.
  const liveSession = identity.liveSession;
  const signedKey =
    deployment === 'remote' && network.signedFileKey && liveSession
      ? signedBlobKey(network.signedFileKey)
      : null;
  /** The client session a signed blob URL was minted for, in the workspace it names. */
  const signedBlobContext = async (
    request: FastifyRequest,
    signed: { token: string; workspace: string },
  ): Promise<RequestContext | null> => {
    if (!signedKey || !liveSession) return null;
    const checked = await verifySignedBlobToken(db, signedKey, liveSession, {
      ...signed,
      path: request.url.split('?')[0]!,
      now: new Date(),
    });
    if (!checked.ok) return null;
    const ctx = await memberContext(db, {
      deployment,
      userId: checked.userId,
      activeOrganizationId: null,
      requestedOrganizationId: signed.workspace as Id<'org'>,
      workspaceMode,
      authMethod: 'bearer',
      sessionId: checked.sessionId,
    });
    return checked.client ? { ...ctx, client: checked.client } : ctx;
  };

  const allowedOrigins = new Set([publicUrl, ...trustedOrigins].map((url) => new URL(url).origin));

  // Decided on the matched route pattern, never the raw URL, so path encodings or duplicate
  // slashes cannot reach a /v1 handler without identity. Unmatched requests (404) need none.
  // Handlers read the caller through `requestContext`, which fails closed with 401.
  app.addHook('onRequest', async (request) => {
    if (request.headers[BLOB_ONLY_HEADER] !== undefined && !request.routeOptions.config?.blob) {
      throw new ServerError('not_found', 'Not a blob route');
    }
    const pattern = request.routeOptions.url;
    if (request.method === 'OPTIONS' || pattern === undefined || !isApiRoute(pattern)) {
      return;
    }
    // Provider push endpoints are the one exemption (see `isProviderPushRoute`).
    if (deployment === 'remote' && !isProviderPushRoute(request)) {
      assertSameSiteWrite(request, allowedOrigins);
    }
    if (request.routeOptions.config?.public) return;
    // A blob loaded by a signed URL (`?st=`, a client's embedded web view) is judged by its token
    // alone.
    const signed =
      signedKey && request.routeOptions.config?.blob === true && !hasBearerScheme(request)
        ? signedBlobQuery(request.query)
        : null;
    const ctx = signed ? await signedBlobContext(request, signed) : await resolveIdentity(request);
    if (ctx) {
      // Tokens only where the route declares a scope they hold (deny by default).
      if (ctx.authMethod === 'token') {
        assertTokenRoute(ctx, pattern, request.routeOptions.config?.apiScope);
      }
      // A suspended workspace answers only what declares it works there; commands decide each.
      const config = request.routeOptions.config;
      if (config?.allowWhenSuspended !== true && config?.apiScope !== 'command') {
        const access = await workspaceAccess(db, ctx.organizationId);
        if (access.state === 'suspended') throw workspaceSuspendedError(access);
      }
      request.cophraseContext = ctx;
      return;
    }
    // OAuth redirect targets answer a browser, so they decide how to report a missing session
    // (`requestContext` still fails closed with 401).
    if (pattern.startsWith(CONNECT_PREFIX)) return;
    throw new ServerError('unauthenticated', 'Sign in required');
  });

  // MCP: the desktop's call route (embedded). A network endpoint is the identity provider's.
  const mcpTools = modules.find((module) => module.mcpTools)?.mcpTools;
  if (mcpTools && deployment === 'embedded') registerLocalMcpRoute(app, mcpTools);

  const capabilityContext = (ctx: RequestContext): CapabilityContext => ({ ...ctx, db });

  const read = { config: { apiScope: 'read' as const } };

  // Any valid token: who it acts for and what the server offers (in a suspended workspace too).
  const anyToken = { config: { apiScope: 'any' as const, allowWhenSuspended: true } };

  app.get('/v1/capabilities', anyToken, async (request): Promise<CapabilitiesResponse> => {
    const ctx = capabilityContext(requestContext(request));
    let capabilities: Capabilities = {};
    for (const module of modules) {
      const provided =
        typeof module.capabilities === 'function'
          ? await module.capabilities(ctx)
          : (module.capabilities ?? {});
      capabilities = { ...capabilities, ...provided };
    }
    // Core grants everything; a module's `adjustCapabilities` hook may then disable
    // capabilities for this caller and workspace.
    for (const module of modules) {
      if (module.adjustCapabilities) {
        capabilities = await module.adjustCapabilities(ctx, capabilities);
      }
    }
    return {
      apiVersion: API_VERSION,
      minClientVersion: MIN_CLIENT_VERSION,
      deployment,
      capabilities,
      features: await featureFlags.values(ctx.organizationId),
    };
  });

  app.get('/v1/session', anyToken, async (request): Promise<SessionResponse> => {
    const ctx = requestContext(request);
    const [user] = await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, ctx.userId));
    const [organization] = await db
      .select({ id: organizations.id, name: organizations.name, slug: organizations.slug })
      .from(organizations)
      .where(eq(organizations.id, ctx.organizationId));
    if (!user || !organization) throw new ServerError('unauthenticated', 'Unknown caller');
    return {
      user: { id: ctx.userId, name: user.name, email: user.email },
      organization: { id: ctx.organizationId, name: organization.name, slug: organization.slug },
      scopes: (await resolveScopes(ctx)).map((scope) =>
        scope.entities
          ? { ...scope, entities: [...scope.entities] }
          : { type: scope.type, id: scope.id },
      ),
    };
  });

  // A caller's command: never carries provenance (`internal`), and internal-only commands do
  // not exist here. Only `ModuleApi.runCommand` issues commands with an origin.
  app.post('/v1/commands', { config: { apiScope: 'command' } }, async (request) => {
    const ctx = requestContext(request);
    const { response } = await executor.execute(ctx, request.body);
    if (response.status === 'applied' && response.seq) {
      events.notifyChanges(ctx.organizationId, response.seq);
    }
    return response;
  });

  app.get('/v1/changes', read, async (request): Promise<ChangesResponse> => {
    const ctx = requestContext(request);
    const query = ChangesQuery.safeParse(request.query);
    if (!query.success) throw badRequestFromZod(query.error, 'Invalid changes query');
    const { cursor, limit, entity, since } = query.data;
    const entities = (entity ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    const scopes = await resolveScopes(ctx);
    const result = await readChanges(db, ctx.organizationId, cursor, scopes, limit, { entities });
    if (result.status === 'expired') {
      throw new ServerError('cursor_expired', 'The cursor is older than the retained change log', {
        prunedThroughSeq: result.prunedThroughSeq,
      });
    }
    // Upserts reaching the caller through a limited scope pass their entity's `redact`.
    const limited = new Set(scopes.filter((scope) => scope.entities).map(scopeKey));
    const data: unknown[] = result.changes.map((change) => change.data);
    const keep = result.changes.map(() => true);
    const pending = new Map<string, number[]>();
    result.changes.forEach((change, index) => {
      if (change.op !== 'upsert') return;
      if (!limited.has(scopeKey({ type: change.scopeType, id: change.scopeId }))) return;
      if (!entityRegistry.get(change.entity)?.redact) return;
      pending.set(change.entity, [...(pending.get(change.entity) ?? []), index]);
    });
    for (const [name, indexes] of pending) {
      const out = await entityRegistry.get(name)!.redact!(
        ctx,
        indexes.map((index) => data[index]),
        db,
      );
      indexes.forEach((index, i) => {
        if (out[i] === undefined) keep[index] = false;
        else data[index] = out[i];
      });
    }
    // `since`: an upsert of a windowed entity (a thread) older than the window arrives as a
    // dataless delete, so a client drops a row that left its window (its newest message
    // deleted, a snooze cancelled) and never stores one it never had. The cursor moves as ever.
    const outside = result.changes.map(() => false);
    if (since !== undefined) {
      const start = new Date(since);
      const windowed = new Map<string, number[]>();
      result.changes.forEach((change, index) => {
        if (change.op !== 'upsert' || !keep[index]) return;
        if (!entityRegistry.get(change.entity)?.inWindow) return;
        windowed.set(change.entity, [...(windowed.get(change.entity) ?? []), index]);
      });
      for (const [name, indexes] of windowed) {
        const inside = entityRegistry.get(name)!.inWindow!(
          indexes.map((index) => data[index]),
          start,
        );
        indexes.forEach((index, i) => {
          if (!inside[i]) outside[index] = true;
        });
      }
    }
    return {
      changes: result.changes.flatMap(({ createdAt: _createdAt, ...change }, index) => {
        if (!keep[index]) return [];
        if (outside[index]) {
          const { data: _data, ...rest } = change;
          return [{ ...rest, op: 'delete' as const }];
        }
        return [data[index] === undefined ? change : { ...change, data: data[index] }];
      }),
      cursor: result.cursor,
      hasMore: result.hasMore,
    };
  });

  /** One snapshot page as `GET /v1/snapshot` answers it; refusals throw `ServerError`. */
  const snapshotPage = async (
    ctx: RequestContext,
    query: SnapshotQuery,
    scopes: readonly ScopeGrant[],
  ): Promise<SnapshotResponse> => {
    const { entity: name, scopeType, scopeId, cursor, limit } = query;
    const entity = entityRegistry.get(name);
    if (!entity) throw new ServerError('bad_request', `Unknown entity "${name}"`, { entity: name });
    const scope: Scope = { type: scopeType, id: scopeId };
    const granted = scopes.find((candidate) => scopeKey(candidate) === scopeKey(scope));
    if (!granted || (granted.entities && !granted.entities.includes(name))) {
      throw new ServerError('forbidden', 'Scope not accessible', { scopeType, scopeId });
    }
    // Watermark first, rows after, in one repeatable-read snapshot: every change at or below
    // the watermark is reflected in the rows.
    return db.transaction(
      async (tx) => {
        const watermark = await latestSeq(tx, ctx.organizationId);
        const page = await entity.read(ctx, scope, cursor, limit, tx);
        return {
          rows: page.rows,
          ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
          hasMore: page.hasMore,
          watermark,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  };

  app.get('/v1/snapshot', read, async (request): Promise<SnapshotResponse> => {
    const ctx = requestContext(request);
    const query = SnapshotQuery.safeParse(request.query);
    if (!query.success) throw badRequestFromZod(query.error, 'Invalid snapshot query');
    return snapshotPage(ctx, query.data, await resolveScopes(ctx));
  });

  // Several snapshot pages in one round trip, in order, each failing on its own.
  app.post('/v1/snapshot/batch', read, async (request): Promise<SnapshotBatchResponse> => {
    const ctx = requestContext(request);
    const body = SnapshotBatchRequest.safeParse(request.body);
    if (!body.success) throw badRequestFromZod(body.error, 'Invalid snapshot batch');
    const scopes = await resolveScopes(ctx);
    const results: SnapshotBatchEntry[] = [];
    for (const query of body.data.requests) {
      try {
        results.push({ ok: true, page: await snapshotPage(ctx, query, scopes) });
      } catch (error) {
        if (!(error instanceof ServerError)) throw error;
        results.push({ ok: false, error: { code: error.code, message: error.message } });
      }
    }
    return { results };
  });

  app.addHook('preClose', (done) => {
    for (const stream of [...streams.keys()]) endStream(stream);
    done();
  });

  // Embedded deployment has no SSE: the in-process dispatcher subscribes to the hub directly.
  if (deployment === 'remote') {
    const multi = workspaceMode === 'multi';
    /** Every workspace the person belongs to now. */
    const membershipsNow = async (userId: Id<'usr'>): Promise<Set<Id<'org'>>> =>
      new Set((await membershipsOf(db, userId)).map((row) => row.organizationId as Id<'org'>));
    const usable = async (organizationId: Id<'org'>) =>
      (await workspaceAccess(db, organizationId)).state !== 'suspended';

    app.get(
      '/v1/events',
      {
        config: {
          apiScope: 'read',
          allowWhenSuspended: true,
          // A device naming its workspaces with `?workspaces=` (and no header) resolves in its
          // home; without either it still answers `workspace_required` (below).
          personalWorkspaceFallback: true,
          summary: 'Server events of your workspaces, each naming its workspace',
        },
      },
      async (request, reply) => {
        const ctx = requestContext(request);
        const named = namedStreamWorkspaces(request.query);
        const header = requestedWorkspace(request);
        // Pinned: one workspace for the stream's life (single mode, tokens, the local identity).
        // It ends when that one is lost.
        const pinned = !multi || ctx.authMethod === 'token' || ctx.authMethod === 'local';
        let seen: Set<Id<'org'>>;
        let known: Set<Id<'org'>>;
        if (pinned) {
          if (named?.some((id) => id !== ctx.organizationId)) {
            throw workspaceResolutionError('not_a_member');
          }
          seen = new Set([ctx.organizationId]);
          known = new Set([ctx.organizationId]);
        } else {
          if (ctx.authMethod === 'bearer' && named === undefined && header === undefined) {
            throw workspaceResolutionError('workspace_required');
          }
          seen = await membershipsNow(ctx.userId);
          if (named) {
            if (named.some((id) => !seen.has(id))) throw workspaceResolutionError('not_a_member');
            known = new Set(named);
          } else {
            known = new Set(seen);
          }
        }
        const initial: Id<'org'>[] = [];
        for (const organizationId of known) {
          if (await usable(organizationId)) initial.push(organizationId);
        }

        reply.hijack();
        const raw = reply.raw;
        const inherited: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(reply.getHeaders())) {
          if (value !== undefined) inherited[name] = Array.isArray(value) ? value : String(value);
        }
        raw.writeHead(200, {
          ...inherited,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        raw.on('error', () => {});
        const write = (chunk: string) => {
          if (raw.writableEnded || raw.destroyed) return;
          raw.write(chunk);
        };
        const send = (event: ServerEvent) => write(`data: ${JSON.stringify(event)}\n\n`);
        write('retry: 3000\n\n');
        let cleaned = false;
        // Each workspace's events, plus events addressed to the caller (never another user's),
        // each stamped with its workspace.
        const subscriptions = new Map<Id<'org'>, () => void>();
        // Only a workspace the stream still serves: a loss while an access check was awaited
        // must not leave a subscription behind.
        // Answers whether it subscribed now.
        const subscribe = (organizationId: Id<'org'>): boolean => {
          if (cleaned || !known.has(organizationId) || subscriptions.has(organizationId)) {
            return false;
          }
          subscriptions.set(
            organizationId,
            events.subscribe(
              organizationId,
              (event: ServerEvent) => send({ ...event, organizationId }),
              { userId: ctx.userId },
            ),
          );
          return true;
        };
        const unsubscribe = (organizationId: Id<'org'>) => {
          subscriptions.get(organizationId)?.();
          subscriptions.delete(organizationId);
        };
        for (const organizationId of initial) subscribe(organizationId);
        // A reopened stream (`?replay=ai_chat`) first gets the caller's recent `ai_chat` events,
        // so an answer streamed while the client was reconnecting still arrives. Subscribed
        // first: an event between the two arrives twice, and clients drop it by `seq`.
        if (replaysAiChat(request.query)) {
          for (const organizationId of subscriptions.keys()) {
            for (const event of events.recentAiChat(organizationId, ctx.userId)) {
              send({ ...event, organizationId });
            }
          }
        }

        const lose = (organizationId: Id<'org'>) => {
          seen.delete(organizationId);
          if (!known.delete(organizationId)) return;
          unsubscribe(organizationId);
          send({ type: 'workspace_removed', organizationId });
        };
        /**
         * A workspace the person belongs to now (a join, or a module reopening members' streams
         * once the workspace is usable again). One the stream already saw but doesn't carry was left out on purpose
         * (`?workspaces=` named a subset) and stays out. `verified`: the caller read the
         * membership just now; else it is read again (a module's call may be stale).
         */
        const gain = async (organizationId: Id<'org'>, verified = false) => {
          if (cleaned) return;
          if (seen.has(organizationId) && !known.has(organizationId)) return;
          if (!verified) {
            const member = await membershipsNow(ctx.userId)
              .then((current) => current.has(organizationId))
              .catch(() => false);
            if (!member || cleaned) return;
            if (seen.has(organizationId) && !known.has(organizationId)) return;
          }
          seen.add(organizationId);
          if (known.has(organizationId)) {
            // Already a member, but not carried (suspended by the host's workspace policy):
            // usable now, it is added as if new, so clients show it.
            if (subscriptions.has(organizationId)) return;
            if (!(await usable(organizationId).catch(() => false))) return;
            if (cleaned || !known.has(organizationId) || subscriptions.has(organizationId)) return;
            send({ type: 'workspace_added', organizationId });
            subscribe(organizationId);
            return;
          }
          known.add(organizationId);
          send({ type: 'workspace_added', organizationId });
          // `subscribe` re-checks that it wasn't lost meanwhile.
          if (await usable(organizationId).catch(() => false)) subscribe(organizationId);
        };
        /**
         * Memberships changed on another process (or between reading them and registering this
         * stream): catch up; then a workspace suspended or restored since stops or starts.
         */
        const catchUp = async () => {
          if (!pinned) {
            const current = await membershipsNow(ctx.userId);
            for (const organizationId of [...known]) {
              if (!current.has(organizationId)) lose(organizationId);
            }
            for (const organizationId of current) {
              if (!seen.has(organizationId)) await gain(organizationId, true);
            }
            seen = current;
          }
          for (const organizationId of [...known]) {
            const ok = await usable(organizationId);
            // Usable since (restored on another process): added as if new, so clients show it.
            if (ok && subscribe(organizationId)) send({ type: 'workspace_added', organizationId });
            else if (!ok) unsubscribe(organizationId);
          }
        };

        let beats = 0;
        let checking = false;
        const revalidate = async () => {
          checking = true;
          try {
            const now = await revalidateIdentity(request).catch(() => null);
            const same =
              now !== null &&
              now.userId === ctx.userId &&
              now.sessionId === ctx.sessionId &&
              now.token?.id === ctx.token?.id &&
              (!pinned || now.organizationId === ctx.organizationId);
            if (!same) {
              cleanup();
              raw.end();
              return;
            }
            await catchUp();
          } catch {
            // Checked again at the next turn.
          } finally {
            checking = false;
          }
        };
        const heartbeat = setInterval(() => {
          write(': heartbeat\n\n');
          beats += 1;
          if (ctx.authMethod !== 'local' && beats % revalidateEvery === 0 && !checking) {
            void revalidate();
          }
        }, heartbeatMs);
        heartbeat.unref();
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          clearInterval(heartbeat);
          for (const organizationId of [...subscriptions.keys()]) unsubscribe(organizationId);
          streams.delete(raw);
        };
        streams.set(raw, {
          cleanup,
          userId: ctx.userId,
          pinned,
          workspaces: known,
          lose,
          gain,
          ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
          ...(ctx.token ? { tokenId: ctx.token.id } : {}),
        });
        request.raw.on('close', cleanup);
        raw.on('close', cleanup);
        // Registered now: a membership change from here on reaches it in process. One that
        // landed while the stream was being set up is caught up once.
        checking = true;
        void catchUp()
          .catch(() => {})
          .finally(() => {
            checking = false;
          });
      },
    );
  }

  // The identity provider's own routes, outside `/v1/`.
  if (identity.routes) await identity.routes(app);

  for (const module of modules) {
    if (!module.routes) continue;
    const moduleRoutes = module.routes;
    currentModule = module.id;
    await app.register(async (instance) => {
      instance.addHook('onRoute', (route) => {
        if (!isApiRoute(route.url)) {
          throw new Error(
            `Module "${module.id}" route ${route.url} must be under /v1/ or ${CONNECT_PREFIX}`,
          );
        }
        const config = route.config;
        if (
          config?.providerPush &&
          (!route.url.startsWith(PROVIDER_PUSH_PREFIX) || config.public !== true)
        ) {
          throw new Error(
            `Module "${module.id}" route ${route.url}: providerPush routes must be public and under ${PROVIDER_PUSH_PREFIX}`,
          );
        }
      });
      const api: ModuleApi = {
        fastify: instance,
        db,
        context: requestContext,
        features: featureFlags,
        signedBlobs: (ctx) => {
          const sessionId = idSchema('ses').safeParse(ctx.sessionId);
          // Only for clients that load files through links: others send their credential.
          const linked = ctx.client?.signedFileLinks === true;
          if (!signedKey || ctx.authMethod !== 'bearer' || !linked || !sessionId.success) {
            return null;
          }
          return signedBlobMinter(signedKey, {
            userId: ctx.userId,
            sessionId: sessionId.data,
            workspaceId: ctx.organizationId,
            nowSeconds: Math.floor(Date.now() / 1000),
          });
        },
        verifySignedBlob: async (input) => {
          if (!signedKey || !liveSession) return { ok: false, reason: 'invalid' };
          const checked = await verifySignedBlobToken(db, signedKey, liveSession, {
            ...input,
            now: new Date(),
          });
          if (!checked.ok) return checked;
          // Still a member of the workspace the URL names (as blob routes check through the
          // request context). The id is the server's own: the verified MAC covers it.
          const [membership] = await db
            .select({ id: members.id })
            .from(members)
            .where(
              organizationScope(trustedScope(input.workspace as Id<'org'>)).where(
                members,
                eq(members.userId, checked.userId),
              ),
            )
            .limit(1);
          return membership ? checked : { ok: false, reason: 'invalid' };
        },
        runCommand: executor.run,
        deriveCommandId: executor.deriveCommandId,
        publish: (organizationId, event, publishOptions) =>
          events.publish(organizationId, event, publishOptions),
        control: { publishControl: events.publishControl, onControl: events.onControl },
        onChanges: events.onChanges,
        modules,
        // Looked up at call time on the server's decoration (one place, as core routes use it).
        openMemberStreams: (member) => app.cophrase.openMemberStreams(member),
        closeStreams: (ended) => {
          if (ended.sessionIds?.length) app.cophrase.closeSessionStreams(ended.sessionIds);
          if (ended.tokenIds?.length) app.cophrase.closeTokenStreams(ended.tokenIds);
          for (const member of ended.members ?? []) app.cophrase.closeMemberStreams(member);
        },
        blob(path, handler, blobOptions) {
          const config = {
            blob: true,
            // Loaded by URL (an <img>, a download): `?workspace=` names the workspace.
            workspaceQuery: true,
            apiScope: blobOptions?.apiScope ?? ('read' as const),
            ...(blobOptions?.summary ? { summary: blobOptions.summary } : {}),
          };
          // `HEAD` (Fastify's, from this route) answers the same headers without the body.
          instance.get(path, { config }, async (request, reply) => {
            const result = await handler(requestContext(request), request);
            if (!result) throw new ServerError('not_found', 'Blob not found');
            return sendBlob(request, reply, result);
          });
        },
      };
      await moduleRoutes(api);
    });
    currentModule = undefined;
  }

  // The API reference: OpenAPI built from the declarations and contracts, rendered by Scalar.
  if (deployment === 'remote') await registerApiDocs(app, { publicUrl });

  if (options.readiness) registerHealthRoutes(app, options.readiness);

  await app.ready();
  return app;
}

export { contentDisposition } from './blob-response.ts';
