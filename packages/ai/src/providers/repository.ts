// SPDX-License-Identifier: AGPL-3.0-only

// Provider rows: the public shape (never the key), feed changes, and resolution for a call (key
// decrypted in memory, base URL checked and, outside the desktop app, the connection pinned).
import {
  AI_ENTITIES,
  type AiProvider,
  type Deployment,
  type ProviderStatus,
  type ProviderType,
} from '@cophrase/contracts';
import {
  appendChanges,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
  trustedScope,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { openSecret, type SecretCipher, type SecretRef } from '@cophrase/mail';
import { KeyUnavailableError, keysUnavailable } from '@cophrase/server';
import { and, eq, or, sql } from 'drizzle-orm';
import type { ResolvedProvider } from '../adapters.ts';
import type { AiDeps } from '../contribution.ts';
import { aiProviders } from '../schema.ts';
import { sourceOfRow, type ProviderSource } from '../provider-sources.ts';
import { checkBaseUrl, pinnedFetch, type BaseUrlRefusal } from './base-url.ts';

export type ProviderRow = typeof aiProviders.$inferSelect;

/** `secrets.kind` of a provider key. */
export const PROVIDER_SECRET_KIND = 'ai.provider_key';

/** The stored secret value. */
export interface ProviderKeySecret {
  v: 1;
  apiKey: string;
}

export const AI_SYSTEM_ACTOR = 'system:ai';

export function toAiProvider(row: ProviderRow): AiProvider {
  return {
    id: row.id,
    ownerType: row.ownerType,
    ownerId: row.ownerId,
    // A source's row reports the source's id, never the vendor behind it.
    providerType: row.providerType,
    displayName: row.displayName,
    picksOwnModel: row.ownerType === 'source',
    baseUrl: row.baseUrl,
    hasKey: row.secretId !== null,
    status: row.status,
    lastErrorCode: row.lastErrorCode,
    revision: row.revision,
  };
}

/**
 * Where a provider's changes go: its owner's user scope, or the organization scope for an
 * organization or source provider (every member sees it, never its key).
 */
export function providerScope(
  row: Pick<ProviderRow, 'ownerType' | 'ownerId'>,
): Pick<NewChange, 'scopeType' | 'scopeId'> {
  return row.ownerType === 'organization' || row.ownerType === 'source'
    ? { scopeType: 'organization', scopeId: row.ownerId }
    : { scopeType: 'user', scopeId: row.ownerId };
}

export function providerUpsert(row: ProviderRow): Omit<NewChange, 'actor'> {
  return {
    ...providerScope(row),
    entity: AI_ENTITIES.aiProvider,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toAiProvider(row),
  };
}

export function providerSecretRef(
  row: Pick<ProviderRow, 'organizationId' | 'ownerId'>,
  id: Id<'sec'>,
): SecretRef {
  return {
    id,
    organizationId: row.organizationId,
    owner: row.ownerId as Id<'usr'>,
    kind: PROVIDER_SECRET_KIND,
  };
}

/** The caller's own provider row (owner type `user`). */
export async function ownProvider(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  id: Id<'aip'>,
  lock = false,
): Promise<ProviderRow | undefined> {
  const query = db
    .select()
    .from(aiProviders)
    .where(
      organizationScope(ctx.organizationId).where(
        aiProviders,
        eq(aiProviders.id, id),
        eq(aiProviders.ownerType, 'user'),
        eq(aiProviders.ownerId, ctx.userId),
      ),
    );
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

/**
 * Providers `ctx`'s user may call: their own, their organization's, and the organization's rows
 * of provider sources (present only while the source is available there; `resolveProvider`
 * checks again).
 */
export function usableProviders(ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> }) {
  return and(
    eq(aiProviders.organizationId, ctx.organizationId),
    or(
      and(eq(aiProviders.ownerType, 'user'), eq(aiProviders.ownerId, ctx.userId)),
      and(eq(aiProviders.ownerType, 'organization'), eq(aiProviders.ownerId, ctx.organizationId)),
      and(eq(aiProviders.ownerType, 'source'), eq(aiProviders.ownerId, ctx.organizationId)),
    ),
  );
}

/**
 * A provider the caller may call (their own, or the organization's), for running and testing.
 * Never for changing it: owners use `ownProvider`, organization providers `organizationProvider`.
 * The key stays in the server either way; no read returns it.
 */
export async function usableProvider(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  id: Id<'aip'>,
): Promise<ProviderRow | undefined> {
  const [row] = await db
    .select()
    .from(aiProviders)
    .where(
      organizationScope(ctx).where(aiProviders, and(eq(aiProviders.id, id), usableProviders(ctx))),
    );
  return row;
}

/** The organization's provider row (changing it needs an owner or admin; callers check). */
export async function organizationProvider(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId },
  id: Id<'aip'>,
  lock = false,
): Promise<ProviderRow | undefined> {
  const query = db
    .select()
    .from(aiProviders)
    .where(
      organizationScope(ctx.organizationId).where(
        aiProviders,
        eq(aiProviders.id, id),
        eq(aiProviders.ownerType, 'organization'),
        eq(aiProviders.ownerId, ctx.organizationId),
      ),
    );
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

export type ResolveFailure =
  | { code: 'provider_missing' }
  | { code: 'no_key' }
  | { code: 'key_unreadable' }
  | { code: 'blocked_base_url'; reason: BaseUrlRefusal };

/** The provider for a call, or why it cannot be used. */
export async function resolveProvider(
  deps: AiDeps,
  db: Executor,
  ctx: {
    organizationId: ScopeOrganizationId;
    userId: Id<'usr'>;
    deployment?: Deployment | undefined;
  },
  id: Id<'aip'>,
): Promise<
  | { ok: true; provider: ResolvedProvider; row: ProviderRow; source: ProviderSource | null }
  | ({ ok: false } & ResolveFailure)
> {
  const row = await usableProvider(db, ctx, id);
  if (!row) return { ok: false, code: 'provider_missing' };
  if (row.ownerType === 'source') {
    // The source's key, only while it is available to the workspace (otherwise as if deleted).
    const source = sourceOfRow(deps.options.providerSources ?? [], row);
    if (!source || !(await source.available(db, ctx.organizationId))) {
      return { ok: false, code: 'provider_missing' };
    }
    const endpoint = source.endpoint();
    return {
      ok: true,
      row,
      source,
      provider: {
        id: row.id,
        providerType: source.providerType,
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        ...(endpoint.fetch ? { fetch: endpoint.fetch } : {}),
      },
    };
  }
  let apiKey: string | null = null;
  if (row.secretId) {
    const cipher: SecretCipher | undefined = deps.options.cipher;
    if (!cipher) return { ok: false, code: 'key_unreadable' };
    try {
      const secret = await openSecret<ProviderKeySecret>(
        db,
        cipher,
        providerSecretRef(row, row.secretId),
      );
      if (!secret) return { ok: false, code: 'key_unreadable' };
      apiKey = secret.apiKey;
    } catch (error) {
      // The server's keys failing is an operator problem, not a key to re-enter.
      if (error instanceof KeyUnavailableError) throw keysUnavailable();
      return { ok: false, code: 'key_unreadable' };
    }
  } else if (row.providerType !== 'openai_compatible') {
    return { ok: false, code: 'no_key' };
  }
  let fetch: typeof globalThis.fetch | undefined;
  if (row.baseUrl) {
    const checked = await checkBaseUrl(row.baseUrl, basePolicy(deps, ctx.deployment));
    if (!checked.ok) return { ok: false, code: 'blocked_base_url', reason: checked.reason };
    if (checked.pinned) fetch = pinnedFetch(checked.url.hostname, checked.pinned);
  }
  return {
    ok: true,
    row,
    source: null,
    provider: {
      id: row.id,
      // People's and workspaces' own rows hold a catalog key (the table's check).
      providerType: row.providerType as ProviderType,
      baseUrl: row.baseUrl,
      apiKey,
      ...(fetch ? { fetch } : {}),
    },
  };
}

export function deploymentOf(deps: AiDeps, deployment: Deployment | undefined): Deployment {
  return deployment ?? deps.options.deployment ?? 'remote';
}

export function basePolicy(deps: AiDeps, deployment: Deployment | undefined) {
  return {
    deployment: deploymentOf(deps, deployment),
    allowPrivate: deps.options.allowPrivateBaseUrls ?? false,
    ...(deps.options.resolveHost ? { resolve: deps.options.resolveHost } : {}),
  };
}

/** Records a provider's health after a call or test; a no-op when unchanged. */
export async function setProviderStatus(
  tx: Transaction,
  row: Pick<ProviderRow, 'id' | 'organizationId'>,
  status: ProviderStatus,
  code: string | null,
): Promise<string | undefined> {
  const [updated] = await tx
    .update(aiProviders)
    .set({
      status,
      lastErrorCode: code,
      revision: sql`${aiProviders.revision} + 1`,
      updatedAt: new Date(),
    })
    .where(
      organizationScope(trustedScope(row.organizationId)).where(
        aiProviders,
        eq(aiProviders.id, row.id),
        sql`(${aiProviders.status} <> ${status} or ${aiProviders.lastErrorCode} is distinct from ${code})`,
      ),
    )
    .returning();
  if (!updated) return undefined;
  const [seq] = await appendChanges(tx, row.organizationId, [
    { ...providerUpsert(updated), actor: AI_SYSTEM_ACTOR },
  ]);
  return seq;
}
