// SPDX-License-Identifier: AGPL-3.0-only

// Command execution. A command runs in one transaction: its
// idempotency record is inserted first (so a concurrent duplicate waits on it), then the
// handler, then the recorded changes are appended with `appendChanges` and the stored response
// is written. A handler that throws `ServerError` rejects the command; the rejection is stored
// too, so a retry gets the same answer.
//
// Two entry points share that path:
//
// - `POST /v1/commands` (`CommandExecutor.execute`): the caller's request. It never carries
//   provenance: `commands.origin` stays null, every change gets the caller's actor, and
//   commands marked `internalOnly` answer as unknown.
// - The in-process runner (`CommandExecutor.run`, `ModuleApi.runCommand`): server code (an AI run,
//   an automation) issues a command as the user with `internal` provenance: `origin` is stored,
//   changes without their own actor get `internal.changeActor`, and the handler sees
//   `ctx.internal`. It must be called outside any open transaction (`insideTransaction` from
//   @cophrase/db; refused on both drivers): a command that runs another command does so from its
//   `prepare` phase, never from `handle`. It only takes derived ids (`deriveCommandId`, UUIDv8),
//   which the HTTP path refuses, so a client can never replay or squat an in-process command.
//
// Derived ids are keyed by a purpose first (`deriveCommandId(org, 'draft', runId, 'create')`):
// one of `CORE_COMMAND_ID_PURPOSES`, or a module's own purpose (`ModuleDefinition
// .commandIdPurposes`, prefixed with the module id), so two features never derive the same id
// from the same stable parts.
import { createHmac, randomBytes } from 'node:crypto';
import {
  Actor,
  CommandRequest,
  WORKSPACE_MISMATCH_REASON,
  type CommandResponse,
} from '@cophrase/contracts';
import {
  appendChanges,
  commandIdKeys,
  commands,
  insideTransaction,
  type Database,
  type NewChange,
  idInUse,
  organizationScope,
  trustedScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import { idFromUuid, idVersion, type Id } from '@cophrase/ids';
import { eq } from 'drizzle-orm';
import { assertTokenCommand } from './api-scopes.ts';
import { ServerError, badRequestFromZod } from './errors.ts';
import type { EventHub } from './events.ts';
import { assertWorkspaceUsable } from './workspace-policy.ts';
import { canonicalJson, sha256Hex } from './hash.ts';
import type {
  CommandChange,
  CommandContext,
  CommandDefinition,
  PrepareContext,
  RequestContext,
} from './module.ts';

export interface CommandOutcome {
  response: CommandResponse;
  /** True when the response was stored by an earlier request with the same id. */
  replayed: boolean;
}

/**
 * Provenance of a command issued in process (never from HTTP). The command record keeps the
 * user's actor, so the replay check and undo work as for the user's own commands.
 */
export interface InternalProvenance {
  /** Stored in `commands.origin`: `run:<runId>` or `automation:<ruleId>`. */
  origin: string;
  /**
   * Actor of the changes the handler records without their own: `system:<runId>` for a run's
   * tool call, `automation:<ruleId>` for an automation step. Omitted: the user's actor.
   */
  changeActor?: string;
  /** Extra facts for the handler (e.g. a confidence); not stored by the executor. */
  meta?: Readonly<Record<string, unknown>>;
}

/** A command request as a module builds it (validated like an HTTP body). */
export interface InternalCommandRequest {
  id: Id<'cmd'>;
  type: string;
  payload: unknown;
  expectedRevision?: number;
}

/**
 * Runs a command in process as `ctx`'s user with `internal` provenance, and signals clients when
 * it applied changes. Call outside any open transaction; a retry with the same id replays.
 */
export type CommandRunner = (
  request: InternalCommandRequest,
  ctx: RequestContext,
  internal: InternalProvenance,
) => Promise<CommandOutcome>;

/** Matches the `commands_origin_check` constraint. */
const ORIGIN = /^(run:run|automation:rul)_[0-9a-z]{26}$/;

class DuplicateCommand extends Error {}

/**
 * Derived (in-process) command ids are UUIDv8; clients send UUIDv7 (`newId`). The HTTP path
 * refuses v8 ids, so a client can never take an id an AI run or proposal will use.
 */
const DERIVED_ID_VERSION = 8;

/** Whether `id` is in the derived (in-process only) namespace (false for a malformed id). */
export function isDerivedCommandId(id: Id<'cmd'>): boolean {
  try {
    return idVersion(id) === DERIVED_ID_VERSION;
  } catch {
    return false;
  }
}

/**
 * The purposes every server knows, the first part of a derived id: an AI draft (`draft`), a brief
 * (`brief`), an AI label assignment (`label`), learning from a correction (`teach`), an accepted
 * proposal (`proposal`), a run's tool call (`tool`), a run's own command (`run`), an automation
 * step (`automation`). Modules add their own (`ModuleDefinition.commandIdPurposes`).
 */
export const CORE_COMMAND_ID_PURPOSES = [
  'draft',
  'brief',
  'label',
  'teach',
  'proposal',
  'tool',
  'run',
  'automation',
] as const;

/**
 * The first part of a derived id: a core purpose, or a module purpose prefixed with the module's
 * id (`calendar.reply`), declared in its `commandIdPurposes`. Checked again at run time.
 */
export type CommandIdPurpose = (typeof CORE_COMMAND_ID_PURPOSES)[number] | `${string}.${string}`;

/** A module purpose: `<module id>.<name>`, lowercase. */
export const MODULE_COMMAND_ID_PURPOSE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*[.][a-z][a-z0-9_]*$/;

/**
 * A command id from a secret key, the organization and stable parts (a run id and a step index,
 * a proposal id), so a retried step reuses its id and replays instead of applying twice, while
 * nobody without the key can predict it. HMAC-SHA256, truncated to a UUIDv8.
 */
export function commandIdFromKey(
  key: Uint8Array,
  organizationId: Id<'org'>,
  parts: readonly string[],
): Id<'cmd'> {
  if (parts.length === 0) throw new Error('A derived command id needs at least one part');
  const bytes = createHmac('sha256', key)
    .update(
      `command:${[organizationId, ...parts].map((part) => `${part.length}:${part}`).join('|')}`,
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | (DERIVED_ID_VERSION << 4);
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return idFromUuid(
    'cmd',
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

/**
 * Derives an in-process command id for an organization from a purpose and at least one stable
 * part (see `commandIdFromKey`). Refuses an unknown purpose, and refuses inside a transaction.
 */
export type CommandIdDeriver = (
  organizationId: Id<'org'>,
  purpose: CommandIdPurpose,
  ...parts: readonly [string, ...string[]]
) => Promise<Id<'cmd'>>;

/**
 * Derives command ids under a per-organization random key kept in `public.command_id_keys`
 * (created on first use, cached in memory; never served, synced, logged or backed up). Reads
 * the database: call outside any open transaction, like `runCommand` (refused inside one).
 * `purposes` are the modules' own purposes, added to `CORE_COMMAND_ID_PURPOSES`.
 */
export function createCommandIdDeriver(
  db: Database,
  purposes: readonly string[] = [],
): CommandIdDeriver {
  const known = new Set<string>([...CORE_COMMAND_ID_PURPOSES, ...purposes]);
  const keys = new Map<Id<'org'>, Promise<Uint8Array>>();
  const load = async (organizationId: ScopeOrganizationId): Promise<Uint8Array> => {
    await db
      .insert(commandIdKeys)
      .values(organizationScope(organizationId).values({ key: new Uint8Array(randomBytes(32)) }))
      .onConflictDoNothing({ target: commandIdKeys.organizationId });
    const [row] = await db
      .select({ key: commandIdKeys.key })
      .from(commandIdKeys)
      .where(organizationScope(organizationId).where(commandIdKeys));
    if (!row) throw new Error('No command id key for the organization');
    return row.key;
  };
  return async (organizationId, purpose, ...parts) => {
    if (insideTransaction()) {
      throw new Error('deriveCommandId inside a transaction: derive ids before opening one');
    }
    if (!known.has(purpose)) throw new Error(`Unknown command id purpose "${purpose}"`);
    if (parts.length === 0) throw new Error('A derived command id needs a part after its purpose');
    let key = keys.get(organizationId);
    if (!key) {
      // The key of the workspace the caller derives ids for: it only names command ids there.
      key = load(trustedScope(organizationId));
      keys.set(organizationId, key);
      key.catch(() => keys.delete(organizationId));
    }
    return commandIdFromKey(await key, organizationId, [purpose, ...parts]);
  };
}

/** The Postgres SQLSTATE of an error, looking through driver and ORM wrappers (`cause`). */
export function postgresErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Database errors a handler can cause deterministically (a unique or foreign key violation)
 * become a stored `conflict` rejection; transient ones (deadlock, serialization failure)
 * become a 409 that is not stored, so a retry with the same id runs again.
 */
function mapDatabaseError(error: unknown): ServerError | undefined {
  const code = postgresErrorCode(error);
  if (code === '23505')
    return new ServerError('conflict', 'The change conflicts with existing data');
  if (code === '23503') return new ServerError('conflict', 'The change references missing data');
  return undefined;
}

function isTransientDatabaseError(error: unknown): boolean {
  const code = postgresErrorCode(error);
  return code === '40P01' || code === '40001';
}

type StoredCommand = typeof commands.$inferSelect;

function hashCommand(request: CommandRequest, secretFields: readonly string[] = []): string {
  let payload = request.payload;
  if (
    secretFields.length > 0 &&
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload)
  ) {
    payload = Object.fromEntries(
      Object.entries(payload as Record<string, unknown>).filter(
        ([key]) => !secretFields.includes(key),
      ),
    );
  }
  return sha256Hex(
    canonicalJson({
      type: request.type,
      payload,
      expectedRevision: request.expectedRevision,
    }),
  );
}

function replay(
  stored: StoredCommand,
  ctx: RequestContext,
  request: CommandRequest,
  hash: string,
  origin: string | null,
): CommandOutcome {
  if (
    stored.type !== request.type ||
    stored.payloadHash !== hash ||
    stored.organizationId !== ctx.organizationId ||
    stored.actor !== ctx.actor ||
    // A command issued in process never replays a client's (or another origin's) command with
    // the same id, and a client never reads the result of an in-process one.
    (stored.origin ?? null) !== origin
  ) {
    throw new ServerError(
      'idempotency_mismatch',
      'A different command was already submitted with this id',
      { id: request.id },
    );
  }
  if (!stored.result) {
    throw new ServerError('conflict', 'This command is still being applied', { id: request.id });
  }
  return { response: stored.result as CommandResponse, replayed: true };
}

/**
 * The caller's workspace's command record with this id. Ids are global: one taken in another
 * workspace answers `idempotency_mismatch` (as any other command with the same id would),
 * never its record.
 */
async function findCommand(
  db: Database,
  ctx: RequestContext,
  id: Id<'cmd'>,
): Promise<StoredCommand | undefined> {
  const read = async () => {
    const [row] = await db
      .select()
      .from(commands)
      .where(organizationScope(ctx).where(commands, eq(commands.id, id)));
    return row;
  };
  const stored = await read();
  if (stored) return stored;
  if (await idInUse(db, commands, id)) {
    // A concurrent command with this id may have committed between the two reads: its record
    // is then the caller's to replay. Records never move between workspaces, so one still not
    // found here belongs to another workspace.
    const committed = await read();
    if (committed) return committed;
    throw new ServerError(
      'idempotency_mismatch',
      'A different command was already submitted with this id',
      { id },
    );
  }
  return undefined;
}

/** Only the request context's own fields: nothing a caller attached rides along. */
function requestContextOf(ctx: RequestContext): RequestContext {
  return {
    deployment: ctx.deployment,
    userId: ctx.userId,
    organizationId: ctx.organizationId,
    actor: ctx.actor,
    authMethod: ctx.authMethod,
    role: ctx.role,
    // The caller's own session, so account commands can keep it ("sign out all others").
    ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.token
      ? { token: Object.freeze({ id: ctx.token.id, scopes: Object.freeze([...ctx.token.scopes]) }) }
      : {}),
  };
}

function checkProvenance(internal: InternalProvenance): InternalProvenance {
  if (!ORIGIN.test(internal.origin)) {
    throw new Error(`Invalid command origin "${internal.origin}"`);
  }
  if (internal.changeActor !== undefined && !Actor.safeParse(internal.changeActor).success) {
    throw new Error(`Invalid change actor "${internal.changeActor}"`);
  }
  return Object.freeze({
    origin: internal.origin,
    ...(internal.changeActor !== undefined ? { changeActor: internal.changeActor } : {}),
    ...(internal.meta !== undefined ? { meta: Object.freeze({ ...internal.meta }) } : {}),
  });
}

async function execute(
  db: Database,
  registry: ReadonlyMap<string, CommandDefinition>,
  runCommand: CommandRunner,
  deriveCommandId: CommandIdDeriver,
  callerContext: RequestContext,
  body: unknown,
  internal: InternalProvenance | undefined,
): Promise<CommandOutcome> {
  const ctx = requestContextOf(callerContext);
  const parsed = CommandRequest.safeParse(body);
  if (!parsed.success) throw badRequestFromZod(parsed.error, 'Invalid command');
  const request = parsed.data;
  // A queued command names the workspace it was made in; it never runs in another one.
  if (request.organizationId !== undefined && request.organizationId !== ctx.organizationId) {
    throw new ServerError('conflict', 'This command was made in another workspace', {
      id: request.id,
      reason: WORKSPACE_MISMATCH_REASON,
    });
  }
  if (!internal && isDerivedCommandId(request.id)) {
    throw new ServerError('bad_request', 'Command ids of this kind are reserved for the server', {
      id: request.id,
    });
  }
  const definition = registry.get(request.type);
  // An internal-only command does not exist for HTTP callers (same answer as an unknown type,
  // and nothing is stored).
  if (!definition || (definition.internalOnly && !internal)) {
    throw new ServerError('bad_request', `Unknown command type "${request.type}"`, {
      type: request.type,
    });
  }
  // A token runs only commands declaring a scope it holds, here and in process (a route a token
  // reached can't run a command beyond the token's scopes).
  assertTokenCommand(ctx, request.type, definition.apiScope);
  if (request.expectedRevision !== undefined && !definition.supportsExpectedRevision) {
    throw new ServerError('bad_request', `"${request.type}" does not take expectedRevision`, {
      type: request.type,
    });
  }
  const payload = definition.payload.safeParse(request.payload);
  if (!payload.success) throw badRequestFromZod(payload.error, 'Invalid command payload');
  // A suspended workspace runs only commands that declare they work there (nothing is stored,
  // so the same command goes through once the workspace is usable again).
  if (!definition.allowWhenSuspended) await assertWorkspaceUsable(db, ctx.organizationId);
  const hash = hashCommand(request, definition.secretPayloadFields);
  const origin = internal?.origin ?? null;

  const existing = await findCommand(db, ctx, request.id);
  if (existing) return replay(existing, ctx, request, hash, origin);

  const record = {
    id: request.id,
    organizationId: ctx.organizationId,
    actor: ctx.actor,
    type: request.type,
    payloadHash: hash,
    origin,
  };

  try {
    const prepareContext: PrepareContext = {
      ...ctx,
      commandId: request.id,
      ...(internal ? { internal } : {}),
      runCommand,
      deriveCommandId: (purpose, ...parts) =>
        deriveCommandId(ctx.organizationId, purpose, ...parts),
    };
    const prepared = definition.prepare
      ? await definition.prepare(prepareContext, payload.data)
      : undefined;
    const response = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(commands)
        .values(organizationScope(ctx).values({ ...record, status: 'applied', result: null }))
        .onConflictDoNothing({ target: commands.id })
        .returning({ id: commands.id });
      if (inserted.length === 0) throw new DuplicateCommand();

      const recorded: CommandChange[] = [];
      const commandContext: CommandContext = {
        ...ctx,
        commandId: request.id,
        commandType: request.type,
        expectedRevision: request.expectedRevision,
        ...(internal ? { internal } : {}),
        recordChange: (change) => {
          recorded.push(change);
        },
      };
      const result = await definition.handle(commandContext, payload.data, tx, prepared);
      const seqs = await appendChanges(
        tx,
        ctx.organizationId,
        recorded.map((change): NewChange => ({
          ...change,
          commandId: request.id,
          actor: change.actor ?? internal?.changeActor ?? ctx.actor,
        })),
      );
      const seq = seqs.at(-1);
      const applied: CommandResponse = {
        id: request.id,
        status: 'applied',
        ...(result !== undefined ? { result } : {}),
        ...(seq ? { seq } : {}),
      };
      // A result shown only once is stored redacted (`storedResult`); replays return that.
      const stored: CommandResponse =
        definition.storedResult && result !== undefined
          ? { ...applied, result: definition.storedResult(result) }
          : applied;
      await tx
        .update(commands)
        .set({ result: stored })
        .where(organizationScope(ctx).where(commands, eq(commands.id, request.id)));
      return applied;
    });
    if (definition.afterCommit && response.status === 'applied') {
      try {
        definition.afterCommit(ctx, payload.data, response.result);
      } catch {
        // Side effects after the commit never change the stored outcome.
      }
    }
    return { response, replayed: false };
  } catch (error) {
    if (error instanceof DuplicateCommand) {
      const stored = await findCommand(db, ctx, request.id);
      if (stored) return replay(stored, ctx, request, hash, origin);
      throw new ServerError('conflict', 'This command is being applied concurrently', {
        id: request.id,
      });
    }
    if (isTransientDatabaseError(error)) {
      throw new ServerError('conflict', 'The command conflicted with a concurrent one; retry it', {
        id: request.id,
        retryable: true,
      });
    }
    const rejection = error instanceof ServerError ? error : mapDatabaseError(error);
    if (!rejection || rejection.code === 'internal') throw error;
    const rejected: CommandResponse = {
      id: request.id,
      status: 'rejected',
      error: rejection.toJSON(),
    };
    const inserted = await db
      .insert(commands)
      .values(organizationScope(ctx).values({ ...record, status: 'rejected', result: rejected }))
      .onConflictDoNothing({ target: commands.id })
      .returning({ id: commands.id });
    if (inserted.length === 0) {
      const stored = await findCommand(db, ctx, request.id);
      if (stored) return replay(stored, ctx, request, hash, origin);
    }
    return { response: rejected, replayed: false };
  }
}

export interface CommandExecutor {
  /** A caller's command (`POST /v1/commands`): never carries provenance. */
  execute: (ctx: RequestContext, body: unknown) => Promise<CommandOutcome>;
  /** The in-process runner (see `CommandRunner`). */
  run: CommandRunner;
  /** Keyed ids for in-process commands (see `createCommandIdDeriver`). */
  deriveCommandId: CommandIdDeriver;
}

export interface CommandExecutorOptions {
  db: Database;
  registry: ReadonlyMap<string, CommandDefinition>;
  /** Signals clients after an applied command; omitted in tests that read the feed directly. */
  events?: Pick<EventHub, 'notifyChanges'>;
  /** The modules' command id purposes (`ModuleDefinition.commandIdPurposes`). */
  commandIdPurposes?: readonly string[];
}

export function createCommandExecutor(options: CommandExecutorOptions): CommandExecutor {
  const { db, registry, events } = options;
  const deriveCommandId = createCommandIdDeriver(db, options.commandIdPurposes);
  const run: CommandRunner = async (request, ctx, internal) => {
    if (insideTransaction()) {
      throw new Error(
        'runCommand inside a transaction: run inner commands from `prepare`, not `handle`',
      );
    }
    // Only derived ids: an id the HTTP path refuses, so no client replays or squats it.
    if (!isDerivedCommandId(request.id)) {
      throw new Error(
        `runCommand takes derived command ids (deriveCommandId), not "${request.id}"`,
      );
    }
    const provenance = checkProvenance(internal);
    const outcome = await execute(db, registry, run, deriveCommandId, ctx, request, provenance);
    if (!outcome.replayed && outcome.response.status === 'applied' && outcome.response.seq) {
      events?.notifyChanges(ctx.organizationId, outcome.response.seq);
    }
    return outcome;
  };
  return {
    execute: (ctx, body) => execute(db, registry, run, deriveCommandId, ctx, body, undefined),
    run,
    deriveCommandId,
  };
}

/** A caller's command without provenance (as `POST /v1/commands` runs it). */
export function executeCommand(
  db: Database,
  registry: ReadonlyMap<string, CommandDefinition>,
  ctx: RequestContext,
  body: unknown,
): Promise<CommandOutcome> {
  return createCommandExecutor({ db, registry }).execute(ctx, body);
}
