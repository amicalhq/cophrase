// SPDX-License-Identifier: AGPL-3.0-only

// What the ai module puts in a user's data archive: the
// user's providers (without keys), skills, automations, memories and writing style, briefs,
// pause state, embedding model choices and webhook endpoints (without secrets). Runs, usage,
// proposals, caches and embeddings stay behind; the embedding job indexes again.
//
// Provider keys are sent after an import as `ai.provider.transfer_key` commands. Webhook
// endpoints arrive disabled with a fresh signing secret nobody has seen: the user rotates it to
// read it and turns the endpoint back on, so a receiver never trusts a secret from an archive.
// Workspace-owned providers, skills and automations stay with the workspace and are listed;
// from a desktop (the single user's own workspace) they are exported and arrive as the user's own.
import {
  AI_LIMITS,
  Automation,
  AutomationTrigger,
  MAX_WEBHOOK_ENDPOINTS,
  MAX_WEBHOOK_SUBSCRIPTIONS,
  MEMORY_LIMITS,
  ARCHIVE_SECRET_COMMANDS,
  SkillConfig,
  TransferProviderKeyPayload,
  WebhookEventType,
  type ArchiveLine,
} from '@cophrase/contracts';
import { secrets, organizationScope } from '@cophrase/db';
import { z } from 'zod';
import { insertSecret, newSecretRef, seal, type SealedSecret } from '@cophrase/mail';
import {
  ServerError,
  defineCommand,
  requirePerson,
  tableLifecycle,
  type DataLifecycle,
  type ImportContext,
  type Owner,
  type TableSpec,
} from '@cophrase/server';
import { and, eq, inArray, or, sql, type Column, type SQL } from 'drizzle-orm';
import type { AiDeps, AiPart } from '../contribution.ts';
import {
  PROVIDER_SECRET_KIND,
  providerUpsert,
  type ProviderKeySecret,
} from '../providers/repository.ts';
import {
  aiBriefs,
  aiMemories,
  aiMemoryTombstones,
  aiProviders,
  aiSkills,
  aiState,
  embeddingModels,
  rules,
  webhookEndpoints,
  webhookSubscriptions,
} from '../schema.ts';
import {
  WEBHOOK_SIGNING_SECRET_KIND,
  generateSigningSecret,
  type WebhookSigningSecret,
} from '../webhooks/repository.ts';

function ownedBy(
  organizationColumn: Column,
  typeColumn: Column,
  idColumn: Column,
  owner: Owner,
): SQL {
  const own = and(eq(typeColumn, 'user'), eq(idColumn, owner.userId));
  // In an embedded export the workspace's rows are the user's too (they arrive as the user's own).
  return and(
    eq(organizationColumn, owner.organizationId),
    owner.direct ? or(own, eq(typeColumn, 'organization')) : own,
  )!;
}

/** A workspace-owned row of an embedded export becomes the user's own (`TableSpec.adopt`). */
function adoptOwner(
  row: Record<string, unknown>,
  source: { userId: string; organizationId: string },
) {
  if (row.ownerType === 'organization' && row.ownerId === source.organizationId) {
    row.ownerType = 'user';
    row.ownerId = source.userId;
  }
}

function ownedByWorkspace(organizationColumn: Column, typeColumn: Column, owner: Owner): SQL {
  return and(eq(organizationColumn, owner.organizationId), eq(typeColumn, 'organization'))!;
}

function ownRows(organizationColumn: Column, userColumn: Column, owner: Owner): SQL {
  return and(eq(organizationColumn, owner.organizationId), eq(userColumn, owner.userId))!;
}

const userProviderIds = (owner: Owner) =>
  sql`select ${aiProviders.id} from ${aiProviders} where ${ownedBy(aiProviders.organizationId, aiProviders.ownerType, aiProviders.ownerId, owner)}`;
const userRuleIds = (owner: Owner) =>
  sql`select ${rules.id} from ${rules} where ${ownedBy(rules.organizationId, rules.ownerType, rules.ownerId, owner)}`;

function cipherOf(deps: AiDeps) {
  const cipher = deps.options.cipher;
  if (!cipher) throw new ServerError('capability_unavailable', 'Secrets cannot be stored here');
  return cipher;
}

export function aiTables(deps: AiDeps): readonly TableSpec[] {
  return [
    {
      entity: 'ai_provider',
      table: aiProviders,
      rows: (owner) =>
        ownedBy(aiProviders.organizationId, aiProviders.ownerType, aiProviders.ownerId, owner),
      excluded: {
        reason: 'organization',
        rows: (owner) => ownedByWorkspace(aiProviders.organizationId, aiProviders.ownerType, owner),
      },
      owner: { type: 'ownerType', id: 'ownerId' },
      adopt: adoptOwner,
      omit: ['secretId'],
      extra: (row) => ({ hasKey: row.secretId !== null }),
      arrive(row, data) {
        // Waits for its key (`ai.provider.transfer_key`); keyless local servers work as before.
        if (data.hasKey === true) {
          row.status = 'auth_failed';
          row.lastErrorCode = 'key_not_transferred';
        }
      },
      occupies: true,
    },
    {
      entity: 'ai_skill',
      table: aiSkills,
      rows: (owner) =>
        ownedBy(aiSkills.organizationId, aiSkills.ownerType, aiSkills.ownerId, owner),
      excluded: {
        reason: 'organization',
        rows: (owner) => ownedByWorkspace(aiSkills.organizationId, aiSkills.ownerType, owner),
      },
      owner: { type: 'ownerType', id: 'ownerId' },
      adopt: adoptOwner,
      schemas: { config: SkillConfig.partial() },
      limits: [{ max: AI_LIMITS.customSkillsPerUser, where: sql`${aiSkills.key} is null` }],
      occupies: true,
    },
    {
      entity: 'ai_rule',
      table: rules,
      rows: (owner) => ownedBy(rules.organizationId, rules.ownerType, rules.ownerId, owner),
      excluded: {
        reason: 'organization',
        rows: (owner) => ownedByWorkspace(rules.organizationId, rules.ownerType, owner),
      },
      owner: { type: 'ownerType', id: 'ownerId' },
      adopt: adoptOwner,
      schemas: {
        trigger: AutomationTrigger,
        conditions: Automation.shape.conditions,
        steps: Automation.shape.steps,
      },
      limits: [
        {
          max: AI_LIMITS.scheduledAutomationsPerUser,
          where: sql`${rules.trigger}->>'kind' = 'schedule'`,
        },
      ],
      occupies: true,
    },
    {
      entity: 'ai_memory',
      table: aiMemories,
      rows: (owner) => ownRows(aiMemories.organizationId, aiMemories.userId, owner),
      userColumns: ['userId'],
      limits: [
        {
          max: MEMORY_LIMITS.acceptedMemories,
          where: sql`${aiMemories.kind} = 'memory' and ${aiMemories.state} = 'accepted'`,
        },
      ],
      occupies: true,
    },
    {
      entity: 'ai_memory_tombstone',
      table: aiMemoryTombstones,
      rows: (owner) => ownRows(aiMemoryTombstones.organizationId, aiMemoryTombstones.userId, owner),
      userColumns: ['userId'],
    },
    {
      entity: 'ai_state',
      table: aiState,
      rows: (owner) => ownRows(aiState.organizationId, aiState.userId, owner),
      userColumns: ['userId'],
    },
    {
      entity: 'ai_brief',
      table: aiBriefs,
      rows: (owner) =>
        and(
          ownRows(aiBriefs.organizationId, aiBriefs.userId, owner),
          sql`(${aiBriefs.ruleId} is null or ${aiBriefs.ruleId} in (${userRuleIds(owner)}))`,
        )!,
      userColumns: ['userId'],
    },
    {
      entity: 'embedding_model',
      table: embeddingModels,
      rows: (owner) =>
        and(
          ownRows(embeddingModels.organizationId, embeddingModels.userId, owner),
          sql`(${embeddingModels.providerId} is null or ${embeddingModels.providerId} in (${userProviderIds(owner)}))`,
        )!,
      userColumns: ['userId'],
      arrive(row) {
        // Embeddings don't move: a model in use indexes again on the target.
        if (row.state === 'ready' || row.state === 'indexing') row.state = 'indexing';
        row.indexedThrough = null;
      },
    },
    {
      entity: 'webhook_endpoint',
      table: webhookEndpoints,
      rows: (owner) => ownRows(webhookEndpoints.organizationId, webhookEndpoints.userId, owner),
      userColumns: ['userId'],
      omit: ['signingSecretId', 'authSecretId'],
      limits: [{ max: MAX_WEBHOOK_ENDPOINTS }],
      // A rollback takes the fresh secrets with the endpoints.
      async afterRemove(tx, ctx, removed) {
        const ids = removed.flatMap((row) =>
          [row.signingSecretId, row.authSecretId].filter(
            (id): id is string => typeof id === 'string',
          ),
        );
        if (ids.length === 0) return;
        await tx
          .delete(secrets)
          .where(
            organizationScope(ctx.organizationId).where(
              secrets,
              inArray(secrets.id, ids as `sec_${string}`[]),
            ),
          );
      },
      arrive(row) {
        row.status = 'disabled';
        row.lastErrorCode = 'secret_reset';
        row.consecutiveFailures = 0;
      },
      // A fresh signing secret per endpoint, sealed outside the batch's transaction.
      async prepare(ctx: ImportContext, lines: readonly ArchiveLine[]) {
        const cipher = cipherOf(deps);
        const sealed = new Map<string, SealedSecret>();
        for (const line of lines) {
          const ref = newSecretRef({
            organizationId: ctx.organizationId,
            owner: ctx.userId,
            kind: WEBHOOK_SIGNING_SECRET_KIND,
          });
          const value: WebhookSigningSecret = { v: 1, secret: generateSigningSecret() };
          sealed.set(line.id, await seal(cipher, ref, value));
        }
        return sealed;
      },
      async beforeInsert(tx, _ctx, rows, prepared) {
        const sealed = prepared as Map<string, SealedSecret>;
        for (const row of rows) {
          const secret = sealed.get(row.id as string);
          if (!secret) throw new Error('A webhook endpoint has no prepared secret');
          row.signingSecretId = await insertSecret(tx, secret);
        }
      },
    },
    {
      // Which events each endpoint receives; no secrets (those are the endpoint's).
      entity: 'webhook_subscription',
      table: webhookSubscriptions,
      rows: (owner) =>
        ownRows(webhookSubscriptions.organizationId, webhookSubscriptions.userId, owner),
      userColumns: ['userId'],
      references: {
        endpointId: (owner) =>
          sql`select ${webhookEndpoints.id} from ${webhookEndpoints} where ${ownRows(webhookEndpoints.organizationId, webhookEndpoints.userId, owner)}`,
      },
      // The delivery history belongs to the source's attempts.
      omit: ['lastDelivery'],
      schemas: { eventTypes: z.array(WebhookEventType) },
      limits: [{ max: MAX_WEBHOOK_SUBSCRIPTIONS }],
    },
  ];
}

export function aiArchiveLifecycle(deps: AiDeps): DataLifecycle {
  return tableLifecycle(aiTables(deps));
}

/**
 * `ai.provider.transfer_key`: an imported provider's key, sent once over the
 * authenticated connection and sealed here. Only for the caller's own provider that has no key yet.
 */
function transferKeyCommand(deps: AiDeps) {
  return defineCommand({
    type: ARCHIVE_SECRET_COMMANDS.transferProviderKey,
    // A secret for imported data: a person only, never a token.
    apiScope: 'person',
    payload: TransferProviderKeyPayload,
    secretPayloadFields: ['apiKey'],
    async prepare(ctx, payload) {
      requirePerson(ctx);
      const ref = newSecretRef({
        organizationId: ctx.organizationId,
        owner: ctx.userId,
        kind: PROVIDER_SECRET_KIND,
      });
      const value: ProviderKeySecret = { v: 1, apiKey: payload.apiKey };
      return seal(cipherOf(deps), ref, value);
    },
    async handle(ctx, payload, tx, sealed) {
      const [provider] = await tx
        .select()
        .from(aiProviders)
        .where(
          organizationScope(ctx).where(
            aiProviders,
            and(
              eq(aiProviders.id, payload.providerId),
              ownedBy(aiProviders.organizationId, aiProviders.ownerType, aiProviders.ownerId, ctx),
            ),
          ),
        )
        .for('update');
      if (!provider) throw new ServerError('not_found', 'No such provider');
      // Only a provider that arrived by import and still waits for its key.
      if (provider.secretId !== null || provider.lastErrorCode !== 'key_not_transferred') {
        throw new ServerError('conflict', 'This provider is not waiting for a key');
      }
      const secretId = await insertSecret(tx, sealed);
      const [row] = await tx
        .update(aiProviders)
        .set({
          secretId,
          status: 'ok',
          lastErrorCode: null,
          revision: sql`${aiProviders.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(organizationScope(ctx).where(aiProviders, eq(aiProviders.id, provider.id)))
        .returning();
      ctx.recordChange(providerUpsert(row!));
      return { providerId: provider.id };
    },
  });
}

/** The archive's part of the ai module: the key transfer command. */
export const lifecyclePart: AiPart = (deps) => ({ commands: [transferKeyCommand(deps)] });
