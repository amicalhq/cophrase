// SPDX-License-Identifier: AGPL-3.0-only

// `ai.provider.create`, `ai.provider.update` and `ai.provider.delete`. The key is a secret
// payload field: sealed in `prepare` (outside the transaction), stored in `public.secrets`, kept
// out of the idempotency digest and never returned. The base URL is checked in `prepare` against
// the server's base URL policy (and again before every call, since DNS can change).
//
// A provider row may also belong to the workspace (`owner_type = organization`, its key sealed
// for the workspace, not a person), created by a command a host adds with
// `providerCreateCommand`. Update and delete change such a row only for a person whose role may
// write workspace settings (`ORGANIZATION_SETTING_WRITE_ROLE`); anyone else is answered as for an
// unknown provider and never reaches its key.
import { organizationScope, idInUse } from '@cophrase/db';
import {
  AI_COMMANDS,
  AI_ENTITIES,
  CreateAiProviderPayload,
  ORGANIZATION_SETTING_WRITE_ROLE,
  roleAtLeast,
  DeleteAiProviderPayload,
  UpdateAiProviderPayload,
  type AiProvider,
  type Deployment,
} from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { deleteSecret, insertSecret, newSecretRef, seal, type SealedSecret } from '@cophrase/mail';
import {
  defineCommand,
  isPersonCaller,
  ServerError,
  type CommandDefinition,
  type RequestContext,
} from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { releaseProviderModels } from '../embeddings/commands.ts';
import { aiProviders } from '../schema.ts';
import { checkBaseUrl } from './base-url.ts';
import {
  basePolicy,
  organizationProvider,
  ownProvider,
  PROVIDER_SECRET_KIND,
  providerScope,
  providerUpsert,
  toAiProvider,
  type ProviderKeySecret,
} from './repository.ts';

async function checkedBaseUrl(deps: AiDeps, ctx: RequestContext, raw: string): Promise<string> {
  const checked = await checkBaseUrl(raw, basePolicy(deps, ctx.deployment));
  if (!checked.ok) {
    throw new ServerError('bad_request', 'This base URL is not allowed on this server', {
      reason: checked.reason,
    });
  }
  return checked.url.toString().replace(/\/$/, '');
}

async function sealKey(
  deps: AiDeps,
  ctx: RequestContext,
  apiKey: string,
  owner: Id<'usr'> | Id<'org'> = ctx.userId,
): Promise<SealedSecret> {
  const cipher = deps.options.cipher;
  if (!cipher) {
    throw new ServerError('capability_unavailable', 'Keys cannot be stored on this server');
  }
  const ref = newSecretRef({
    organizationId: ctx.organizationId,
    owner,
    kind: PROVIDER_SECRET_KIND,
  });
  const value: ProviderKeySecret = { v: 1, apiKey };
  return seal(cipher, ref, value);
}

/**
 * True when the caller may change a provider the workspace owns: in person, with a role that may
 * write workspace settings (never a token caller, whatever its scopes).
 */
function administersOrganization(ctx: RequestContext): boolean {
  return isPersonCaller(ctx) && roleAtLeast(ctx.role, ORGANIZATION_SETTING_WRITE_ROLE);
}

/**
 * The provider `payload.id` names that the caller may change: their own, or one the workspace
 * owns when `administersOrganization`. Anyone else naming the workspace's provider is refused
 * like an unknown one, so their command never reaches its key.
 */
async function changeableProvider(tx: Transaction, ctx: RequestContext, id: Id<'aip'>) {
  const own = await ownProvider(tx, ctx, id, true);
  if (own) return own;
  if (!administersOrganization(ctx)) return undefined;
  return organizationProvider(tx, ctx, id, true);
}

/** The owner a provider's new key is sealed for, read before the transaction. */
async function keyOwner(
  deps: AiDeps,
  ctx: RequestContext,
  id: Id<'aip'>,
): Promise<Id<'usr'> | Id<'org'>> {
  const row = await organizationProvider(deps.database(), ctx, id);
  return row && administersOrganization(ctx) ? ctx.organizationId : ctx.userId;
}

interface Prepared {
  baseUrl?: string | null;
  sealed?: SealedSecret | null;
}

/** What `providerCreateCommand` builds. */
export interface ProviderCreateSpec {
  /** The command type. */
  type: string;
  /** Who the new row belongs to: the caller (`user`) or the caller's workspace (`organization`). */
  ownerType: 'user' | 'organization';
  /**
   * Checked in `prepare` (before the key is sealed) and again in `handle`; throws to refuse.
   * Absent: anyone the command's API scope admits.
   */
  authorize?: (ctx: RequestContext) => void;
  /** Where the command runs (`defineCommand`'s `deployments`). Absent: everywhere. */
  deployments?: readonly Deployment[];
}

/**
 * A command that creates a provider row from `CreateAiProviderPayload`, with the base URL check
 * and the key sealed for its owner. `ai.provider.create` is one; a host adds others through an
 * `AiPart` (for example one creating rows its workspace owns).
 */
export function providerCreateCommand(deps: AiDeps, spec: ProviderCreateSpec): CommandDefinition {
  const { ownerType } = spec;
  return defineCommand({
    type: spec.type,
    payload: CreateAiProviderPayload,
    // Never a token: a provider's base URL decides where mail text goes.
    apiScope: 'person',
    secretPayloadFields: ['apiKey'],
    ...(spec.deployments ? { deployments: spec.deployments } : {}),
    async prepare(ctx, payload): Promise<Prepared> {
      spec.authorize?.(ctx);
      const owner = ownerType === 'organization' ? ctx.organizationId : ctx.userId;
      return {
        ...(payload.baseUrl ? { baseUrl: await checkedBaseUrl(deps, ctx, payload.baseUrl) } : {}),
        ...(payload.apiKey ? { sealed: await sealKey(deps, ctx, payload.apiKey, owner) } : {}),
      };
    },
    async handle(ctx, payload, tx, prepared): Promise<AiProvider> {
      spec.authorize?.(ctx);
      const taken = await idInUse(tx, aiProviders, payload.id);
      if (taken) throw new ServerError('conflict', 'A provider with this id exists');
      const secretId = prepared.sealed ? await insertSecret(tx, prepared.sealed) : null;
      const [row] = await tx
        .insert(aiProviders)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            ownerType,
            ownerId: ownerType === 'organization' ? ctx.organizationId : ctx.userId,
            providerType: payload.providerType,
            displayName: payload.displayName,
            baseUrl: prepared.baseUrl ?? null,
            secretId,
            revision: 1,
          }),
        )
        .returning();
      ctx.recordChange(providerUpsert(row!));
      return toAiProvider(row!);
    },
  });
}

export function providerCommands(deps: AiDeps) {
  const create = providerCreateCommand(deps, {
    type: AI_COMMANDS.createProvider,
    ownerType: 'user',
  });

  const update = defineCommand({
    type: AI_COMMANDS.updateProvider,
    apiScope: 'person',
    payload: UpdateAiProviderPayload,
    secretPayloadFields: ['apiKey'],
    async prepare(ctx, payload): Promise<Prepared> {
      return {
        ...(payload.baseUrl !== undefined
          ? { baseUrl: payload.baseUrl ? await checkedBaseUrl(deps, ctx, payload.baseUrl) : null }
          : {}),
        ...(payload.apiKey !== undefined
          ? {
              sealed: payload.apiKey
                ? await sealKey(deps, ctx, payload.apiKey, await keyOwner(deps, ctx, payload.id))
                : null,
            }
          : {}),
      };
    },
    async handle(ctx, payload, tx, prepared): Promise<AiProvider> {
      const current = await changeableProvider(tx, ctx, payload.id);
      if (!current) throw new ServerError('not_found', 'No such provider');
      // A key sealed for another owner than the row's would not open (the owner changed between
      // prepare and now): refuse rather than store it.
      if (prepared.sealed && prepared.sealed.ref.owner !== current.ownerId) {
        throw new ServerError('conflict', 'Try again', { reason: 'owner_changed' });
      }
      const baseUrl = prepared.baseUrl === undefined ? current.baseUrl : prepared.baseUrl;
      if (current.providerType === 'openai_compatible' && !baseUrl) {
        throw new ServerError('bad_request', 'An OpenAI-compatible provider needs a base URL');
      }
      // A stored key never follows the provider to another endpoint: whoever controls the new
      // URL would receive it with the next call. A new base URL comes with a new key (or the key
      // removed).
      if (baseUrl !== current.baseUrl && current.secretId && payload.apiKey === undefined) {
        throw new ServerError('bad_request', 'Enter the API key again to change the base URL', {
          reason: 'key_required',
        });
      }
      let secretId = current.secretId;
      if (prepared.sealed !== undefined) {
        secretId = prepared.sealed ? await insertSecret(tx, prepared.sealed) : null;
      }
      const [row] = await tx
        .update(aiProviders)
        .set({
          ...(payload.displayName !== undefined ? { displayName: payload.displayName } : {}),
          baseUrl,
          secretId,
          // New settings get a fresh verdict from the next call or test.
          ...(prepared.sealed !== undefined || prepared.baseUrl !== undefined
            ? { status: 'ok' as const, lastErrorCode: null }
            : {}),
          revision: sql`${aiProviders.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          organizationScope(ctx.organizationId).where(aiProviders, eq(aiProviders.id, current.id)),
        )
        .returning();
      if (current.secretId && current.secretId !== secretId) {
        await deleteSecret(tx, ctx.organizationId, current.secretId);
      }
      ctx.recordChange(providerUpsert(row!));
      return toAiProvider(row!);
    },
  });

  const remove = defineCommand({
    type: AI_COMMANDS.deleteProvider,
    apiScope: 'settings',
    payload: DeleteAiProviderPayload,
    async handle(ctx, payload, tx: Transaction): Promise<{ id: Id<'aip'> }> {
      const current = await changeableProvider(tx, ctx, payload.id);
      if (!current) throw new ServerError('not_found', 'No such provider');
      await releaseProviderModels(tx, ctx, current.id);
      await tx
        .delete(aiProviders)
        .where(
          organizationScope(ctx.organizationId).where(aiProviders, eq(aiProviders.id, current.id)),
        );
      if (current.secretId) await deleteSecret(tx, ctx.organizationId, current.secretId);
      ctx.recordChange({
        ...providerScope(current),
        entity: AI_ENTITIES.aiProvider,
        entityId: current.id,
        op: 'delete',
        revision: current.revision + 1,
      });
      return { id: current.id };
    },
  });

  return [create, update, remove];
}
