// SPDX-License-Identifier: AGPL-3.0-only

// The module interface. Core features and optional features
// are modules with the same shape; the server is a host that loads a fixed list of them.
import type {
  ApiScope,
  Capability,
  McpToolName,
  McpToolOutcome,
  Deployment,
  LabelDefinition,
  RequiredScope,
  Scope,
  ServerEvent,
  SkillConfig,
  ToolEffect,
  WorkspaceRole,
} from '@cophrase/contracts';
import type {
  Database,
  DataRecovery,
  Executor,
  LocalTableRef,
  NewChange,
  ScopeOrganizationId,
  Transaction,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { SQL } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import type { z } from 'zod';
import {
  MODULE_COMMAND_ID_PURPOSE,
  type CommandIdDeriver,
  type CommandIdPurpose,
  type CommandOutcome,
  type CommandRunner,
  type InternalCommandRequest,
  type InternalProvenance,
} from './commands.ts';
import type { AccessContext, AuditRecord, MailboxGrant, ThreadGrant } from './access.ts';
import type { EventHub } from './events.ts';
import type { FeatureFlagReader } from './feature-flags.ts';
import type { SignedBlobCheck, SignedBlobMinter } from './signed-blobs.ts';
import type { JobDefinition } from './jobs.ts';
import type { DataLifecycle } from './lifecycle.ts';
import type { NotificationHook } from './notification-hooks.ts';

/** Who is calling, resolved once per request. */
export interface RequestContext {
  deployment: Deployment;
  userId: Id<'usr'>;
  organizationId: ScopeOrganizationId;
  /** Change-log actor: `user:<userId>`, or `token:<tokenId>` for a token caller. */
  actor: string;
  /**
   * How the caller proved who they are, as the identity provider resolved it. `local`: the
   * synthetic local identity; `session`: a browser session (cookie); `bearer`: a session whose
   * client sends a bearer header; `token`: a caller limited to scopes (scope-checked, see
   * `api-scopes.ts`).
   */
  authMethod: AuthMethod;
  /**
   * The credential behind a `token` caller, as the identity provider names it (an opaque id),
   * with its scopes.
   */
  token?: { id: string; scopes: readonly ApiScope[] };
  /**
   * The caller's role in `organizationId`, read once per request with the membership. The local
   * identity is its organization's owner. Check it with `requireRole`.
   */
  role: WorkspaceRole;
  /**
   * The session behind `session` and `bearer` callers (absent for `local`), so a revoked
   * session's event streams can be closed at once.
   */
  sessionId?: string;
  /** What the identity provider says about the caller's client; absent when it says nothing. */
  client?: ClientTraits;
}

/** What an identity provider says about a client, for a request or a live session. */
export interface ClientTraits {
  /**
   * The client loads files through signed links (`ModuleApi.signedBlobs`) instead of sending its
   * credential with each request, as an embedded web view does.
   */
  signedFileLinks?: boolean;
  /**
   * Where a browser flow this client starts returns, as a kind the host has a URL for (mail
   * linking's `linkedRedirects`): a lowercase word (`[a-z][a-z0-9_]*`, at most 40 characters).
   * Absent: the built-in kinds.
   */
  flowReturn?: string;
}

export type AuthMethod = 'local' | 'session' | 'bearer' | 'token';

/** A readable scope, optionally limited to some entities (absent: every entity). */
export interface ScopeGrant extends Scope {
  entities?: readonly string[];
}

/** A change recorded by a command; `commandId` and `actor` are filled in by the server. */
export type CommandChange = Omit<NewChange, 'commandId' | 'actor'> & { actor?: string };

export interface CommandContext extends RequestContext {
  commandId: Id<'cmd'>;
  commandType: string;
  /**
   * Set only when the in-process runner issued the command (`ModuleApi.runCommand`), never by
   * `POST /v1/commands`: clients cannot claim AI or automation provenance.
   */
  internal?: InternalProvenance;
  /** `expectedRevision` from the request, for commands that detect conflicts. */
  expectedRevision: number | undefined;
  /**
   * Records a change. Changes are appended to the log with `appendChanges` (with this
   * command's id and actor) after the handler returns, inside the same transaction, so the
   * per-organization append lock is held only at the end.
   */
  recordChange: (change: CommandChange) => void;
}

export interface CommandDefinition<S extends z.ZodType = z.ZodType, R = unknown, P = unknown> {
  /** Dotted command type, e.g. `demo_note.create`. */
  type: string;
  payload: S;
  /**
   * The scope a token caller needs to run it, or `person` when no token may (the caller's own
   * account, workspace administration). Commands without one are refused for
   * tokens; every command declares it. Checked for HTTP and in-process runs.
   */
  apiScope?: RequiredScope;
  /** One line for the API reference (`/docs`). */
  summary?: string;
  /**
   * Top-level payload fields holding secrets (a password). They are left out of the stored
   * idempotency hash, so the commands table never holds a digest an attacker could test
   * guesses against. A retry with the same id that differs only in these fields replays.
   */
  secretPayloadFields?: readonly string[];
  /**
   * Slow work that must not hold a transaction (network calls, encryption through another
   * process). Runs after the idempotency check and before the transaction; its result is
   * passed to `handle`. Throw `ServerError` to reject the command (stored like a handler
   * rejection). Not run when an earlier request with the same id is replayed.
   */
  prepare?: (ctx: PrepareContext, payload: z.output<S>) => Promise<P>;
  /**
   * Deployments the command exists in (default: every one). Elsewhere it is not registered, so
   * `POST /v1/commands` answers as for an unknown type.
   */
  deployments?: readonly Deployment[];
  /**
   * Only the in-process runner may issue it (`ModuleApi.runCommand`); `POST /v1/commands`
   * answers as for an unknown type and stores nothing.
   */
  internalOnly?: boolean;
  /**
   * The handler checks `ctx.expectedRevision`. Commands without it reject a request that
   * sends `expectedRevision` with `bad_request` instead of silently ignoring it.
   */
  supportsExpectedRevision?: boolean;
  /**
   * The command works in a suspended workspace (the workspace policy's `suspended` state): the
   * commands that take a workspace out of someone's list or end it, deleting the account, and what
   * restores the workspace. Every other command there is refused (`forbidden` with the policy's reason)
   * before anything is stored, for HTTP and in-process runs alike.
   */
  allowWhenSuspended?: boolean;
  /**
   * Runs inside the command's transaction; use only `tx`. Throw `ServerError` to reject the
   * command (the transaction rolls back and the rejection is stored). Returns the result.
   */
  handle: (ctx: CommandContext, payload: z.output<S>, tx: Transaction, prepared: P) => Promise<R>;
  /**
   * The result as stored in the command's idempotency record (default: unchanged). For results
   * the caller may see only once (a generated secret): the live response of the first execution
   * carries `handle`'s result, while the stored record, and so every replay of the same id,
   * carries this one instead. Must be pure and must not throw.
   */
  storedResult?: (result: R) => unknown;
  /**
   * In-process side effects once the command committed (applied, not replayed), such as
   * signalling work running in this process. Must not throw or touch the database; a failure
   * is ignored and never changes the stored outcome.
   */
  afterCommit?: (ctx: RequestContext, payload: z.output<S>, result: R) => void;
}

/**
 * What `prepare` sees: the caller, the command's id and provenance, and the in-process runner.
 * `prepare` runs outside any transaction, so it is where a command issues another command
 * (with an id derived from its own inputs, so a retry of the outer command replays the inner
 * one). A replayed outer command does not run `prepare` again.
 */
export interface PrepareContext extends RequestContext {
  commandId: Id<'cmd'>;
  internal?: InternalProvenance;
  runCommand: CommandRunner;
  /** A keyed command id for an inner command, from a purpose and stable parts (`CommandIdDeriver`). */
  deriveCommandId: (
    purpose: CommandIdPurpose,
    ...parts: readonly [string, ...string[]]
  ) => Promise<Id<'cmd'>>;
}

/** Keeps the payload type of one command for its handler. */
export function defineCommand<S extends z.ZodType, R, P = undefined>(
  command: CommandDefinition<S, R, P>,
): CommandDefinition {
  return command as unknown as CommandDefinition;
}

export interface SnapshotRow {
  entityId: string;
  revision: number;
  /** The entity's full public row, the same shape change upserts carry. */
  data: unknown;
}

export interface SnapshotPage {
  rows: SnapshotRow[];
  /** Cursor for the next page, when `hasMore`. */
  cursor?: string;
  hasMore: boolean;
}

export interface EntityDefinition {
  /** Entity name in changes and snapshots, e.g. `demo_note`. */
  name: string;
  /** The public row shape. */
  schema?: z.ZodType;
  /**
   * Reads one page of the current rows in `scope` (already checked as accessible) after
   * `cursor`. Runs in the snapshot's read-only transaction; use only `tx`.
   */
  read: (
    ctx: RequestContext,
    scope: Scope,
    cursor: string | undefined,
    limit: number,
    tx: Transaction,
  ) => Promise<SnapshotPage>;
  /**
   * For changes the feed delivers through a scope limited to some entities (a mailbox the
   * caller reads but doesn't own): each upsert's `data` as this caller may see it, or
   * `undefined` to leave the change out. Without it such changes are served as stored.
   */
  redact?: (ctx: RequestContext, data: readonly unknown[], db: Executor) => Promise<unknown[]>;
  /**
   * For the feed's `since` (a client caching a window of recent rows): of these upserts'
   * `data`, which fall inside a window starting at `since`; the others are sent as dataless
   * deletes. Entities without it are not windowed.
   */
  inWindow?: (data: readonly unknown[], since: Date) => boolean[];
}

export function defineEntity(entity: EntityDefinition): EntityDefinition {
  return entity;
}

export interface BlobResult {
  contentType: string;
  /** The bytes, or a stream of them. May be omitted when `openRange` and `length` are given. */
  body?: Buffer | Uint8Array | Readable;
  /**
   * Opens bytes `start` to `end` (inclusive) without reading what comes before them (a seekable
   * store or cache). Used for ranges, and for the whole body when `body` is omitted; null when
   * the bytes are gone.
   */
  openRange?: (start: number, end: number) => Promise<Readable | null>;
  /** Defaults to `private, no-cache`. */
  cacheControl?: string;
  /** Byte length, when known (always for bytes); a stream without it is never served in ranges. */
  length?: number;
  /** A strong `ETag`; computed from the bytes when unset (a stream without it sends none). */
  etag?: string;
  /** Sent as `Content-Disposition` with an RFC 6266 filename; omitted when unset. */
  disposition?: { type: 'inline' | 'attachment'; filename?: string | null };
  /** Sent as `Content-Security-Policy` (e.g. `default-src 'none'; sandbox`); omitted when unset. */
  contentSecurityPolicy?: string;
}

export interface ModuleApi {
  /**
   * The module's own encapsulated Fastify instance. Routes must live under `/v1/` (or
   * `/connect/` for OAuth redirect targets) and require an authenticated caller unless
   * registered with `config: { public: true }`. Every authenticated route declares the scope a
   * token caller needs (`config: { apiScope: 'read' }`, or `'person'`); undeclared routes
   * refuse tokens. Blob routes declare `read` unless their options say otherwise.
   */
  fastify: FastifyInstance;
  db: Database;
  /** The caller's context in a module route. */
  context: (request: FastifyRequest) => RequestContext;
  /** Feature flags (`feature-flags.ts`): routes a flag guards refuse when it is off. */
  features: FeatureFlagReader;
  /**
   * A streaming `GET` route returning a buffer or stream with a content type. Returning
   * null answers 404. Blob routes are what `cophrase://` URLs proxy to in the desktop app.
   */
  blob: (
    path: string,
    handler: (ctx: RequestContext, request: FastifyRequest) => Promise<BlobResult | null>,
    options?: { apiScope?: RequiredScope; summary?: string },
  ) => void;
  /**
   * Signed URLs for a body served to `ctx` (`signed-blobs.ts`): a minter when `ctx` is a device
   * session and the server has an image proxy key, else null (browsers, tokens, the local
   * identity keep plain paths). Blob routes accept the signed form instead of a bearer header.
   */
  signedBlobs: (ctx: RequestContext) => SignedBlobMinter | null;
  /**
   * Checks a signed token for `path` in `workspace` (for a public route checking its own signed
   * URLs, as the image proxy does). Never ok without the server's key.
   */
  verifySignedBlob: (input: {
    token: string;
    path: string;
    workspace: string;
  }) => Promise<SignedBlobCheck>;
  /**
   * Runs a command in process as `ctx`'s user with provenance (an AI run, an automation). Call
   * outside any open transaction; commands that run commands do it from `prepare`.
   */
  runCommand: CommandRunner;
  /**
   * Keyed, deterministic ids for in-process commands (a run step, a proposal), so a retry
   * replays; clients cannot predict them and `POST /v1/commands` refuses their namespace.
   */
  deriveCommandId: CommandIdDeriver;
  /** Publishes a server event (see `EventHub.publish`; `userId` addresses one user). */
  publish: (organizationId: Id<'org'>, event: ServerEvent, options?: PublishOptions) => void;
  /** Notes between server processes (`EventHub.publishControl` / `onControl`), never to clients. */
  control: Pick<EventHub, 'publishControl' | 'onControl'>;
  /**
   * Hears every workspace's committed changes (`EventHub.onChanges`), in every server process.
   * Listeners must be cheap (no database work inline); returns the unsubscribe.
   */
  onChanges: EventHub['onChanges'];
  /**
   * A person gained a workspace (the host's policy lifted a suspension, a module added them):
   * their open event streams across workspaces say `workspace_added` and carry it from now on.
   * Call after the change commits.
   */
  openMemberStreams: (member: { userId: Id<'usr'>; organizationId: Id<'org'> }) => void;
  /**
   * Ends what a removal ended (`startAccountRemoval`'s answer, or a module's own list): those
   * sessions' and tokens' streams close, and the streams of each person removed stop carrying
   * that workspace (`workspace_removed`). Call after the change commits.
   */
  closeStreams: (ended: {
    sessionIds?: readonly string[];
    tokenIds?: readonly string[];
    members?: readonly { userId: Id<'usr'>; organizationId: Id<'org'> }[];
  }) => void;
  /**
   * The server's modules in load order (as `JobContext.modules`), for registries built from
   * every loaded module's declarations (the AI tool registry).
   */
  modules: readonly ServerModule[];
}

export interface PublishOptions {
  /** Deliver only to this user's subscribers. `ai_chat` events always go to their `userId`. */
  userId?: Id<'usr'>;
  /** Deliver only to these users' subscribers (a module's events for some readers, `scopes_revoked`). */
  userIds?: readonly Id<'usr'>[];
}

export interface CapabilityContext extends RequestContext {
  db: Database;
}

export type Capabilities = Record<string, Capability>;

// Registries. Modules declare what they offer the AI runtime; the `ai` module builds
// its registries at runtime from the loaded modules (so a module that is not composed adds
// nothing). Declarations only: the core host does not run them.

/** What a tool sees when the AI runtime runs it for a user. */
export interface ToolContext extends RequestContext {
  db: Database;
  /** The AI run invoking the tool. */
  runId: Id<'run'>;
  /** Aborted when the run is cancelled or times out. */
  signal: AbortSignal;
  /**
   * Issues a command as the user with the run's provenance (`origin = run:<id>`, change actor
   * `system:<runId>`), with an id derived from the run and the tool call.
   */
  runCommand: (
    request: Omit<InternalCommandRequest, 'id'> & { id?: Id<'cmd'> },
  ) => Promise<CommandOutcome>;
}

/**
 * A tool the model may call: a typed wrapper over a command or a read API, run as the invoking
 * user. `effect` decides the approval policy; `threadScoped` tools name one thread in their input
 * (the "other thread" floor).
 */
export interface ModuleTool<S extends z.ZodType = z.ZodType> {
  /** Unique across modules (`search_mail`, `archive_thread`). */
  key: string;
  effect: ToolEffect;
  threadScoped: boolean;
  /** Shown to the model and in settings. */
  description: string;
  input: S;
  /** The thread a call acts on, for thread-scoped tools (from the parsed input). */
  threadOf?: (input: z.output<S>) => Id<'thr'> | readonly Id<'thr'>[] | null;
  run: (ctx: ToolContext, input: z.output<S>) => Promise<unknown>;
}

/** Keeps the input type of one tool for its `run`. */
export function defineTool<S extends z.ZodType>(tool: ModuleTool<S>): ModuleTool {
  return tool;
}

/** A built-in skill (users may override its prompt and config per user). */
export interface ModuleSkill {
  key: string;
  name: string;
  description: string;
  prompt: string;
  config: SkillConfig;
}

/** A label preset offered in the label editor (an AI or filter label definition). */
export interface ModuleLabelPreset {
  key: string;
  name: string;
  definition: LabelDefinition;
  /** Not listed in the sidebar by default (e.g. Needs reply). */
  hidden?: boolean;
}

/** A domain event type the module writes to `public.domain_events`. */
export interface ModuleEventType {
  /** Prefixed with the module id (`mail.received`). */
  type: string;
  description: string;
  /** The event's `subject` shape. */
  subject: z.ZodType;
}

/** Who an MCP tool call comes from (Activity names it). */
export interface McpClientInfo {
  /** `oauth`: an MCP grant; `token`: a token with the `mcp` scope; `local`: the desktop app. */
  kind: 'oauth' | 'token' | 'local';
  id: string;
  name: string | null;
}

/**
 * Runs MCP tool calls (`/mcp` on a networked server, the desktop's local bridge in the desktop app) as
 * commands and reads under the caller, with its tool scopes. One module provides it.
 */
export interface McpToolProvider {
  call(
    ctx: RequestContext,
    client: McpClientInfo,
    scopes: readonly ApiScope[],
    name: McpToolName,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<McpToolOutcome>;
  /**
   * Cancels the user's MCP calls still waiting for approval, in every organization: one OAuth
   * client's (its grant was revoked), or with `null` every OAuth client's and token's (the
   * account's access was revoked: a reset or removal). Runs in the revoking transaction.
   */
  cancelPending(db: Executor, userId: Id<'usr'>, clientId: string | null): Promise<void>;
}

export interface ModuleDefinition {
  /** Lowercase kebab-case id, e.g. `notes-demo`. */
  id: string;
  /** Capabilities this module provides when loaded. */
  capabilities?: Capabilities | ((ctx: CapabilityContext) => Capabilities | Promise<Capabilities>);
  requires?: {
    /** Deployments the module can run in; the server refuses to start otherwise. */
    deployment?: readonly Deployment[];
    /** Modules that load and migrate first. */
    modules?: readonly string[];
    /** Workspace modes (`WorkspaceMode`) the module can run in; the server refuses otherwise. */
    workspaceMode?: readonly ('single' | 'multi')[];
  };
  /** The module's Postgres schema and drizzle-kit migrations folder (absolute path). */
  migrations?: { schema: string; folder: string };
  /**
   * Embedded deployment: tables whose rows exist only on this device (settings,
   * preferences, data no provider holds). They go into the 15-minute local-data backup and
   * are restored when a damaged database is rebuilt. Data a provider re-syncs stays out.
   *
   * Restore runs with foreign-key checks off, so references into tables that re-sync later
   * are kept as they were. Reference mail by provider identities (mailbox id plus provider
   * message or thread id), which survive a re-sync, not by local row ids, which do not.
   */
  localData?: {
    tables: readonly LocalTableRef[];
    /**
     * Runs after a rebuild restored the backup, before the UI connects; for example to queue
     * a full re-sync of what is not in the backup. It runs again on every start until all
     * hooks of the recovery have completed once, so it must be idempotent.
     */
    afterRestore?: (ctx: { db: Database; recovery: DataRecovery }) => Promise<void>;
  };
  routes?: (api: ModuleApi) => void | Promise<void>;
  commands?: readonly CommandDefinition[];
  /** Job kinds, prefixed with the module id (`notes-demo.count`). */
  jobs?: Record<string, JobDefinition>;
  /**
   * Organizations whose jobs wait while this module holds them: a query selecting one column of
   * organization ids. Their jobs are claimed only for kinds marked `runsWhileHeld`.
   */
  heldOrganizations?: SQL;
  entities?: readonly EntityDefinition[];
  /**
   * Rights the caller gets on mailboxes of their workspace they don't own (delegated mailboxes).
   * The mail module merges them into its one access rule; resolved once per request. Read-only:
   * scope every query by `ctx.organizationId`.
   */
  mailboxAccess?: (ctx: AccessContext, db: Executor) => Promise<readonly MailboxGrant[]>;
  /**
   * Rights the caller gets on single threads of mailboxes they can't otherwise read: that
   * thread's messages, drafts and attachments only.
   */
  threadAccess?: (ctx: AccessContext, db: Executor) => Promise<readonly ThreadGrant[]>;
  /**
   * Stores an audit event (`audit(tx, event)`), inside the emitting transaction. At most a few
   * statements; a throw fails the audited change.
   */
  auditSink?: (tx: Executor, record: AuditRecord) => Promise<void>;
  /**
   * Extra scopes the caller may read, beyond core's `user` and `organization` scopes. A scope may
   * be limited to some entities (`ScopeGrant.entities`): the feed and snapshots then serve only
   * those entities in it.
   */
  scopeAccess?: (ctx: RequestContext, db: Executor) => ScopeGrant[] | Promise<ScopeGrant[]>;
  /**
   * Of `blobIds` (owned blobs in `public.blobs`), the ones this module's rows still reference.
   * Blob collection asks every module before removing a blob and keeps any a module names; core
   * cannot see module tables. Runs in the collector's transaction; scope by organization.
   */
  blobReferences?: (
    db: Executor,
    organizationId: Id<'org'>,
    blobIds: readonly Id<'blb'>[],
  ) => Promise<ReadonlySet<Id<'blb'>>>;
  /**
   * Of `blobIds` (owned blobs of the caller's workspace), the ones the caller may read through
   * this module's rows (mail: their drafts, signatures and templates). `BlobService.readable`
   * asks it: `GET /v1/blobs/:id` serves, and every new reference (`requireForReference`) takes,
   * only a blob its caller uploaded or may read here, so no reference can be made to a blob the
   * caller could not read already.
   */
  blobReadable?: (
    db: Executor,
    ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
    blobIds: readonly Id<'blb'>[],
  ) => Promise<ReadonlySet<Id<'blb'>>>;
  /**
   * Adjusts the merged capabilities for the caller and their workspace (a capability the host
   * turns off for them, with a reason). Runs in module order after every module's capabilities
   * are merged. Core grants everything by default.
   */
  adjustCapabilities?: (
    ctx: CapabilityContext,
    capabilities: Capabilities,
  ) => Capabilities | Promise<Capabilities>;
  /** Tools the AI runtime may call (keys unique across modules). */
  tools?: readonly ModuleTool[];
  /** The MCP server's tool runner (at most one module provides it). */
  mcpTools?: McpToolProvider;
  /**
   * Hears notification rows created, claimed and cleared, and sessions ending
   * (`notification-hooks.ts`), for example to deliver them where no client is running.
   */
  notificationHook?: NotificationHook;
  /** Built-in skills. */
  skills?: readonly ModuleSkill[];
  /** Label presets for the label editor. */
  labelPresets?: readonly ModuleLabelPreset[];
  /** Domain event types the module writes (automations trigger on them). */
  eventTypes?: readonly ModuleEventType[];
  /**
   * Export, import and purge of what this module owns: the data archive and the removal of a
   * person's data.
   */
  dataLifecycle?: DataLifecycle;
  /**
   * Purposes this module derives command ids for, beyond `CORE_COMMAND_ID_PURPOSES`: the first
   * part passed to `deriveCommandId`, prefixed with the module id (`calendar.reply`).
   */
  commandIdPurposes?: readonly `${string}.${string}`[];
}

export type ServerModule = Readonly<ModuleDefinition>;

const MODULE_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** Tool, skill and preset keys (`archive_thread`), and dotted event types (`mail.received`). */
const REGISTRY_KEY = /^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)*$/;

export function defineModule(definition: ModuleDefinition): ServerModule {
  if (!MODULE_ID.test(definition.id)) {
    throw new Error(`Module id "${definition.id}" must be lowercase kebab-case`);
  }
  for (const kind of Object.keys(definition.jobs ?? {})) {
    if (!kind.startsWith(`${definition.id}.`)) {
      throw new Error(`Job kind "${kind}" of module "${definition.id}" must start with its id`);
    }
  }
  for (const event of definition.eventTypes ?? []) {
    if (!event.type.startsWith(`${definition.id}.`)) {
      throw new Error(
        `Event type "${event.type}" of module "${definition.id}" must start with its id`,
      );
    }
  }
  const purposes = new Set<string>();
  for (const purpose of definition.commandIdPurposes ?? []) {
    if (purposes.has(purpose)) {
      throw new Error(
        `Command id purpose "${purpose}" of module "${definition.id}" is declared twice`,
      );
    }
    purposes.add(purpose);
    if (!MODULE_COMMAND_ID_PURPOSE.test(purpose) || !purpose.startsWith(`${definition.id}.`)) {
      throw new Error(
        `Command id purpose "${purpose}" of module "${definition.id}" must be "${definition.id}.<name>"`,
      );
    }
  }
  for (const [what, keys] of [
    ['tool', (definition.tools ?? []).map((tool) => tool.key)],
    ['skill', (definition.skills ?? []).map((skill) => skill.key)],
    ['label preset', (definition.labelPresets ?? []).map((preset) => preset.key)],
    ['event type', (definition.eventTypes ?? []).map((event) => event.type)],
  ] as const) {
    const seen = new Set<string>();
    for (const key of keys) {
      if (!REGISTRY_KEY.test(key)) {
        throw new Error(`${what} key "${key}" of module "${definition.id}" is not a valid key`);
      }
      if (seen.has(key))
        throw new Error(`${what} "${key}" of module "${definition.id}" is declared twice`);
      seen.add(key);
    }
  }
  return Object.freeze({ ...definition });
}

/**
 * Of `blobIds`, the ones any module still references (`blobReferences`). Blob collection keeps
 * these; it also keeps blobs of completed uploads until the upload expires (core's own rows).
 */
export async function referencedBlobs(
  modules: readonly ServerModule[],
  db: Executor,
  organizationId: Id<'org'>,
  blobIds: readonly Id<'blb'>[],
): Promise<Set<Id<'blb'>>> {
  const referenced = new Set<Id<'blb'>>();
  if (blobIds.length === 0) return referenced;
  for (const module of modules) {
    if (!module.blobReferences) continue;
    for (const id of await module.blobReferences(db, organizationId, blobIds)) referenced.add(id);
  }
  return referenced;
}
