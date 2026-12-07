// SPDX-License-Identifier: AGPL-3.0-only

// Provider sources: an extension point of the AI module. An app that composes the server can
// pass `AiModuleOptions.providerSources`: AI providers that the app supplies itself (its own
// endpoint and key, its own model per tier), offered beside the providers people add with their
// own keys. By default there are none: only people's and workspaces' own providers run, and
// nothing in this file runs.
//
// - A source keeps one row per workspace in `ai_providers` (`owner_type = 'source'`), with a
//   stable id derived from the source's id and the workspace (`sourceProviderId`), so members'
//   tier choices survive the row being removed and made again. `syncSourceProvider` keeps the
//   row present exactly while the source is `available` to the workspace; members see it in the
//   organization scope, with the source's id as its type and the source's name.
// - The endpoint and key come from the source on every call: never stored, returned or logged.
//   Calls through it run on the source's model for the requested tier (the model a member's tier
//   names is ignored: the row picks its own model) with the source's adapter.
// - Before every vendor call through it (each agent step too) the source may refuse (`admit`)
//   with a reason of its own; a refused call moves to the next model in the fallback order, so
//   members' own providers keep working, and when nothing else answers AI pauses for the person
//   with that reason. After every vendor call the source is told of it with its token counts
//   (`recordCall`), in the transaction that writes the usage row.
// - The source, not the person, picks the model: a call's model as clients see it (runs,
//   Activity) is the source's `modelLabel`. The vendor model is recorded only in `ai_usage`, on
//   the server.
// - A vendor failure on the source's endpoint (refused, unreachable, busy) is not the member's:
//   nobody is paused or told to check a key. The call moves to the next model in the fallback
//   order and, if none answers, fails with `source_unavailable`; the cause (a kind and status,
//   never a vendor message) goes to the source's `failed`.
import {
  AI_ENTITIES,
  AI_PAUSE_REASON_FORMAT,
  isBuiltInAiPauseReason,
  PROVIDER_TYPES,
  type ModelTier,
  type ProviderType,
} from '@cophrase/contracts';
import {
  appendChanges,
  organizationScope,
  type Database,
  type Executor,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, eq, sql } from 'drizzle-orm';
import type { ModelAdapter } from './adapters.ts';
import { AI_SYSTEM_ACTOR, providerUpsert, type ProviderRow } from './providers/repository.ts';
import type { SafeCause, VendorErrorKind } from './runtime/errors.ts';
import { aiProviders, type UsageKind, type UsageTier } from './schema.ts';
import { stableId } from './skills/output.ts';

/** Form of a source's id: lowercase snake_case, like the provider types clients see. */
export const PROVIDER_SOURCE_ID_FORMAT = /^[a-z][a-z0-9_]{0,39}$/;

/** A source of AI providers a module adds beside the providers people add with their own keys. */
export interface ProviderSource {
  /**
   * Stable lowercase snake_case id (`PROVIDER_SOURCE_ID_FORMAT`). Seeds the ids of the rows it
   * keeps and is the provider type clients see for them. Never a catalog key.
   */
  id: string;
  /** The vendor the server calls (server side only: clients see `id`). */
  providerType: ProviderType;
  /** Name of its provider rows, shown to people. */
  displayName: string;
  /** Shown as the model of calls through it, in place of a vendor model. */
  modelLabel(tier: ModelTier): string;
  /** Endpoint and key (null base URL: the vendor's default), read per call. Never logged. */
  endpoint(): { apiKey: string; baseUrl: string | null; fetch?: typeof globalThis.fetch };
  /** Builds models for calls through it (it may set vendor options of its own). */
  adapter: ModelAdapter;
  /** The vendor model a tier (or `embedding`) runs on; people pick no model for its rows. */
  model(tier: UsageTier): string;
  /** Whether a workspace may use this source now; its row is kept present exactly then. */
  available(db: Executor, organizationId: ScopeOrganizationId): Promise<boolean>;
  /**
   * Checked before every vendor call through the source (each agent step too). Absent: admits
   * every call. It must have no side effects: it is also asked for display (whether a pause has
   * lifted when the AI state is read, whether an ask across workspaces can run for the
   * capabilities), where no call follows.
   */
  admit?(db: Executor, request: AdmissionRequest): Promise<Admission>;
  /**
   * Called after every vendor call through the source, in the transaction that records it. It is
   * independent of `admit`: a source that records calls without defining `admit` admits every
   * call, so any limit it keeps on what it records is enforced only through `admit`.
   */
  recordCall?(tx: Executor, call: SourceCall): Promise<void>;
  /** Told of every vendor failure on the source's endpoint (kind and status only). */
  failed?(failure: SourceFailure): void;
  /**
   * Of a person's reachable workspaces (home first), the one whose row answers an ask across
   * them, or null when none may. The answer must be one of the candidates. Absent: no ask across
   * workspaces runs through this source.
   */
  pickWorkspace?(db: Executor, input: WorkspacePickInput): Promise<Id<'org'> | null>;
}

/** What `ProviderSource.admit` is asked about: a call through the workspace's row. */
export interface AdmissionRequest {
  /** The workspace whose row serves the call. */
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  tier: UsageTier;
  now: Date;
}

/**
 * Whether a source admits a call. Refused: `reason` (lowercase snake_case, never a built-in pause
 * reason) becomes the person's pause reason; `until` is when it may admit again, when known.
 */
export type Admission = { ok: true } | { ok: false; reason: string; until: Date | null };

/** One vendor call through a source, as `recordCall` is told of it. */
export interface SourceCall {
  /** The `ai_usage` row written for the call. */
  usageId: Id<'aiu'>;
  /** The workspace the usage row lives in (the call's). */
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  runId: Id<'run'> | null;
  /** Workspace whose row served the call (differs from `organizationId` for an ask across workspaces). */
  sourceOrganizationId: Id<'org'>;
  tier: UsageTier;
  kind: UsageKind;
  /** The vendor model. */
  model: string;
  outcome: 'ok' | 'error';
  /** Input tokens, cached ones included. */
  inputTokens: number;
  /** Of `inputTokens`, those the vendor served from its prompt cache. */
  cachedInputTokens: number;
  outputTokens: number;
  at: Date;
}

/** A vendor call through a source that failed on the source's side. */
export interface SourceFailure {
  /** The workspace whose row served the call. */
  organizationId: Id<'org'>;
  tier: UsageTier;
  /** The vendor model the call used (for the server log only). */
  model: string;
  kind: VendorErrorKind;
  cause: SafeCause;
}

/** What `ProviderSource.pickWorkspace` is asked with. */
export interface WorkspacePickInput {
  userId: Id<'usr'>;
  /** The person's reachable workspaces (members, not suspended), the home first. */
  candidateOrganizationIds: readonly Id<'org'>[];
  now: Date;
}

/** The row id of a source's provider in a workspace (stable, so tier choices survive). */
export function sourceProviderId(sourceId: string, organizationId: Id<'org'>): Id<'aip'> {
  return stableId('aip', `${sourceId}:${organizationId}`);
}

/** The source a provider row belongs to, or null for people's and workspaces' own rows. */
export function sourceOfRow(
  sources: readonly ProviderSource[],
  row: Pick<ProviderRow, 'id' | 'ownerType' | 'organizationId'>,
): ProviderSource | null {
  if (row.ownerType !== 'source') return null;
  return (
    sources.find((source) => sourceProviderId(source.id, row.organizationId) === row.id) ?? null
  );
}

/** Throws unless every source has a well-formed id of its own that is no catalog key. */
export function checkProviderSources(sources: readonly ProviderSource[]): void {
  const seen = new Set<string>();
  for (const source of sources) {
    if (!PROVIDER_SOURCE_ID_FORMAT.test(source.id)) {
      throw new Error(`Provider source id "${source.id}" is not lowercase snake_case`);
    }
    if ((PROVIDER_TYPES as readonly string[]).includes(source.id)) {
      throw new Error(`Provider source id "${source.id}" is a provider catalog key`);
    }
    if (seen.has(source.id)) throw new Error(`Provider source "${source.id}" is listed twice`);
    seen.add(source.id);
  }
}

/** A source refused with a reason that is malformed or a built-in one (`admitThrough`). */
export class ProviderSourceReasonError extends Error {
  constructor(sourceId: string, reason: string) {
    super(`Provider source "${sourceId}" refused with reason "${reason}"`);
    this.name = 'ProviderSourceReasonError';
  }
}

/**
 * Whether `source` refuses a call; a source without `admit` admits every call. Throws a
 * `ProviderSourceReasonError` when a refusal's reason is malformed or a built-in one (it would
 * pause people's own providers too), so the call does not run.
 */
export async function admitThrough(
  source: ProviderSource,
  db: Executor,
  request: AdmissionRequest,
): Promise<Admission> {
  if (!source.admit) return { ok: true };
  const admission = await source.admit(db, request);
  if (
    !admission.ok &&
    (!AI_PAUSE_REASON_FORMAT.test(admission.reason) || isBuiltInAiPauseReason(admission.reason))
  ) {
    throw new ProviderSourceReasonError(source.id, admission.reason);
  }
  return admission;
}

/**
 * The first source that picks a workspace for an ask across `input`'s candidates, with its
 * choice; null when none does. A choice that is not a candidate is ignored.
 */
export async function pickSourceWorkspace(
  sources: readonly ProviderSource[],
  db: Executor,
  input: WorkspacePickInput,
): Promise<{ source: ProviderSource; organizationId: Id<'org'> } | null> {
  if (input.candidateOrganizationIds.length === 0) return null;
  for (const source of sources) {
    if (!source.pickWorkspace) continue;
    const chosen = await source.pickWorkspace(db, input);
    if (chosen && input.candidateOrganizationIds.includes(chosen)) {
      return { source, organizationId: chosen };
    }
  }
  return null;
}

/**
 * Makes the workspace's row of `source` present (`available`) or absent, recording the feed
 * change when it changes; a present row takes the source's current name and id. Returns the
 * change's seq to notify clients with, if any.
 */
export async function syncSourceProvider(
  db: Database,
  source: Pick<ProviderSource, 'id' | 'displayName'>,
  organizationId: ScopeOrganizationId,
  available: boolean,
): Promise<string | undefined> {
  const id = sourceProviderId(source.id, organizationId);
  const scope = organizationScope(organizationId);
  const ofSource = scope.where(
    aiProviders,
    and(eq(aiProviders.id, id), eq(aiProviders.ownerType, 'source')),
  );
  const [existing] = await db
    .select({ displayName: aiProviders.displayName, providerType: aiProviders.providerType })
    .from(aiProviders)
    .where(ofSource);
  if (
    existing &&
    available &&
    (existing.displayName !== source.displayName || existing.providerType !== source.id)
  ) {
    // Renamed by the server (its configuration changed): members see the new name.
    return db.transaction(async (tx) => {
      const [row] = await tx
        .update(aiProviders)
        .set({
          displayName: source.displayName,
          providerType: source.id,
          revision: sql`${aiProviders.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(ofSource)
        .returning();
      if (!row) return undefined;
      const [seq] = await appendChanges(tx, organizationId, [
        { ...providerUpsert(row), actor: AI_SYSTEM_ACTOR },
      ]);
      return seq;
    });
  }
  if (Boolean(existing) === available) return undefined;
  return db.transaction(async (tx) => {
    if (available) {
      const [row] = await tx
        .insert(aiProviders)
        .values(
          scope.values({
            id,
            ownerType: 'source' as const,
            ownerId: organizationId,
            providerType: source.id,
            displayName: source.displayName,
            baseUrl: null,
            secretId: null,
          }),
        )
        .onConflictDoNothing()
        .returning();
      if (!row) return undefined;
      const [seq] = await appendChanges(tx, organizationId, [
        { ...providerUpsert(row), actor: AI_SYSTEM_ACTOR },
      ]);
      return seq;
    }
    const [row] = await tx.delete(aiProviders).where(ofSource).returning();
    if (!row) return undefined;
    const [seq] = await appendChanges(tx, organizationId, [
      {
        scopeType: 'organization',
        scopeId: organizationId,
        entity: AI_ENTITIES.aiProvider,
        entityId: row.id,
        op: 'delete',
        revision: row.revision + 1,
        actor: AI_SYSTEM_ACTOR,
      },
    ]);
    return seq;
  });
}
