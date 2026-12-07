// SPDX-License-Identifier: AGPL-3.0-only

// Consent to send content to the AI provider. The acknowledgement is the `ai` setting's
// `dataSharingAcknowledgedAt` (per user and workspace, synced as `user_setting` like the rest of
// the setting): the runtime refuses every model call without it (`consent_required`), embedding
// calls included (runtime/embed.ts), so nothing is sent to a provider before the person agreed.
// Withdrawing it also pauses the person's semantic indexing (embeddings/commands.ts). AI settings record it with `settings.update`;
// `ai.consent.set` records only this field, for clients that ask at the first AI use
// and hold no copy of the rest of the setting. The `ai` capability's `consent` tells clients
// whether to ask and whom the consent names (`processors`).
//
// This folder's part of the `ai` module (see ../contribution.ts).
import {
  AI_COMMANDS,
  AiSettings,
  MODEL_TIERS,
  PROVIDER_VENDOR_NAMES,
  SETTINGS_ENTITIES,
  SetAiConsentPayload,
  type AiConsentResult,
  type AiConsentState,
  type ProviderType,
} from '@cophrase/contracts';
import {
  organizationScope,
  userSettings,
  type Executor,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineCommand, requirePersonCaller } from '@cophrase/server';
import { eq, inArray } from 'drizzle-orm';
import type { z } from 'zod';
import type { AiDeps, AiPart } from '../contribution.ts';
import { pauseForWithdrawnConsent } from '../embeddings/commands.ts';
import { sourceOfRow, type ProviderSource } from '../provider-sources.ts';
import { loadAiSettings, tierCandidates } from '../runtime/settings.ts';
import { aiProviders } from '../schema.ts';

/** Most processors a consent names. */
const MAX_PROCESSORS = 8;

/** The company behind a provider source (its vendor), as a consent names it. */
export function sourceProcessor(source: ProviderSource): string {
  return PROVIDER_VENDOR_NAMES[source.providerType] ?? source.displayName;
}

/**
 * Who receives the caller's content here: the companies behind the providers their tiers and
 * fallbacks name (a source's row named by the source's vendor), or the vendors of the sources
 * available to the workspace when no tier is set. Empty without a usable provider.
 */
export async function consentProcessors(
  deps: AiDeps,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  db: Executor,
  ai: AiSettings,
): Promise<string[]> {
  if (!deps.adapters) return [];
  const sources = deps.options.providerSources ?? [];
  const ids = [
    ...new Set(
      MODEL_TIERS.flatMap((tier) => tierCandidates(ai, tier)).map((ref) => ref.providerId),
    ),
  ];
  const names: string[] = [];
  if (ids.length > 0) {
    const rows = await db
      .select({
        id: aiProviders.id,
        organizationId: aiProviders.organizationId,
        ownerType: aiProviders.ownerType,
        providerType: aiProviders.providerType,
        displayName: aiProviders.displayName,
      })
      .from(aiProviders)
      .where(organizationScope(ctx).where(aiProviders, inArray(aiProviders.id, ids)));
    for (const row of rows) {
      if (row.ownerType === 'source') {
        const source = sourceOfRow(sources, row);
        if (source) names.push(sourceProcessor(source));
      } else {
        names.push(PROVIDER_VENDOR_NAMES[row.providerType as ProviderType] ?? row.displayName);
      }
    }
  } else {
    for (const source of sources) {
      if (await source.available(db, ctx.organizationId)) names.push(sourceProcessor(source));
    }
  }
  return [...new Set(names.map((name) => name.slice(0, 80)))].slice(0, MAX_PROCESSORS);
}

/**
 * The `ai` capability's `consent` for the caller in the request's workspace; undefined when no
 * model can be called here at all (no adapters), so there is nothing to agree to.
 */
export async function consentState(
  deps: AiDeps,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  db: Executor,
): Promise<AiConsentState | undefined> {
  if (!deps.adapters) return undefined;
  const settings = await loadAiSettings(db, ctx);
  return {
    acknowledgedAt: settings.ai.dataSharingAcknowledgedAt,
    processors: await consentProcessors(deps, ctx, db, settings.ai),
  };
}

/**
 * `ai.consent.set`: writes `dataSharingAcknowledgedAt` (now, or null) into the caller's `ai`
 * setting in the request's workspace, keeping the rest of it, as `settings.update` would (one
 * revision more, one `user_setting` change). Agreeing again keeps the first agreement's time.
 */
export function setConsentCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.setConsent,
    apiScope: 'person',
    payload: SetAiConsentPayload,
    async handle(ctx, payload: z.output<typeof SetAiConsentPayload>, tx): Promise<AiConsentResult> {
      // What leaves for the AI provider is a person's choice, never a token's.
      requirePersonCaller(ctx);
      const where = organizationScope(ctx).where(
        userSettings,
        eq(userSettings.userId, ctx.userId),
        eq(userSettings.key, 'ai'),
      );
      const [row] = await tx.select().from(userSettings).where(where).for('update');
      const parsed = AiSettings.safeParse(row?.value ?? {});
      const current = parsed.success ? parsed.data : AiSettings.parse({});
      const acknowledgedAt = payload.agreed
        ? (current.dataSharingAcknowledgedAt ?? new Date(deps.now()).toISOString())
        : null;
      // Withdrawn: semantic indexing stops now rather than at its next batch.
      if (!payload.agreed) await pauseForWithdrawnConsent(tx, ctx, new Date(deps.now()));
      if (row && current.dataSharingAcknowledgedAt === acknowledgedAt) return { acknowledgedAt };
      const value = { ...current, dataSharingAcknowledgedAt: acknowledgedAt };
      const [written] = row
        ? await tx
            .update(userSettings)
            .set({ value, revision: row.revision + 1, updatedAt: new Date(deps.now()) })
            .where(where)
            .returning()
        : await tx
            .insert(userSettings)
            .values(
              organizationScope(ctx).values({ userId: ctx.userId, key: 'ai', value, revision: 1 }),
            )
            .returning();
      ctx.recordChange({
        scopeType: 'user',
        scopeId: ctx.userId,
        entity: SETTINGS_ENTITIES.userSetting,
        entityId: 'ai',
        op: 'upsert',
        revision: written!.revision,
        data: { key: 'ai', userId: ctx.userId, value, revision: written!.revision },
      });
      return { acknowledgedAt };
    },
  });
}

export const consentPart: AiPart = (deps) => ({ commands: [setConsentCommand(deps)] });
