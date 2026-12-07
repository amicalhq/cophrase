// SPDX-License-Identifier: AGPL-3.0-only

// Per-user overrides of built-in skills: `ai.skill.set_override` (upsert of the caller's row),
// skill resolution (`loadSkill`: a built-in with its override, else the caller's custom skill by
// slug) and the `ai_skill` entity (the caller's rows, overrides and custom skills, scope `user`).
import { organizationScope } from '@cophrase/db';
import {
  AI_COMMANDS,
  AI_ENTITIES,
  AiSkill,
  SetSkillOverridePayload,
  type SkillConfig,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import {
  defineCommand,
  defineEntity,
  ServerError,
  type CommandChange,
  type SnapshotPage,
} from '@cophrase/server';
import { asc, eq, gt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { aiSkills } from '../schema.ts';
import { customRowBySlug, resolveCustomRow } from './custom.ts';
import { builtInSkill, resolveSkill, type ResolvedSkill } from './registry.ts';

type SkillRow = typeof aiSkills.$inferSelect;

interface UserRef {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export function toAiSkill(row: SkillRow): AiSkill {
  return {
    id: row.id,
    key: row.key,
    slug: row.slug,
    origin: row.origin,
    basedOn: row.basedOn,
    name: row.name,
    description: row.description,
    prompt: row.prompt,
    config: row.config,
    enabled: row.enabled,
    confirmed: row.origin !== 'imported' || row.confirmedRevision === row.revision,
    revision: row.revision,
  };
}

export function skillUpsert(row: SkillRow): CommandChange {
  return {
    scopeType: 'user',
    scopeId: row.ownerId,
    entity: AI_ENTITIES.aiSkill,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toAiSkill(row),
  };
}

async function overrideRow(
  db: Executor,
  ctx: UserRef,
  key: string,
  lock = false,
): Promise<SkillRow | undefined> {
  const query = db
    .select()
    .from(aiSkills)
    .where(
      organizationScope(ctx.organizationId).where(
        aiSkills,
        eq(aiSkills.ownerType, 'user'),
        eq(aiSkills.ownerId, ctx.userId),
        eq(aiSkills.key, key),
      ),
    );
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/**
 * A skill as it runs for the user: a built-in with their override applied (built-ins resolve
 * first), else the caller's own custom skill with this slug; undefined for neither.
 */
export async function loadSkill(
  db: Executor,
  ctx: UserRef,
  key: string,
): Promise<ResolvedSkill | undefined> {
  const skill = builtInSkill(key);
  if (!skill) {
    const custom = await customRowBySlug(db, ctx, key);
    return custom ? resolveCustomRow(custom) : undefined;
  }
  const row = await overrideRow(db, ctx, key);
  return resolveSkill(
    skill,
    row ? { enabled: row.enabled, config: row.config, revision: row.revision } : null,
  );
}

/**
 * Adds "always allow `toolKey`" to the caller's override of one built-in (creating the row),
 * inside a command's transaction, recording the `ai_skill` change. The policy decides what the
 * list may lift (never `send` or an untrusted floor); callers check the tool first.
 */
export async function allowToolInSkill(
  tx: Executor,
  ctx: UserRef & { recordChange: (change: CommandChange) => void },
  skillKey: string,
  toolKey: string,
  now: Date,
): Promise<AiSkill> {
  const skill = builtInSkill(skillKey);
  if (!skill) throw new ServerError('not_found', 'No such skill');
  await tx
    .insert(aiSkills)
    .values(
      organizationScope(ctx.organizationId).values({
        id: newId('skl'),
        ownerType: 'user',
        ownerId: ctx.userId,
        key: skill.key,
        name: skill.name,
        description: skill.description,
        prompt: null,
        config: {},
        enabled: true,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      }),
    )
    .onConflictDoNothing();
  const current = (await overrideRow(tx, ctx, skill.key, true))!;
  const [row] = await tx
    .update(aiSkills)
    .set({
      config: {
        ...current.config,
        toolApprovals: { ...current.config.toolApprovals, [toolKey]: 'always' as const },
      },
      revision: sql`${aiSkills.revision} + 1`,
      updatedAt: now,
    })
    .where(organizationScope(ctx).where(aiSkills, eq(aiSkills.id, current.id)))
    .returning();
  ctx.recordChange(skillUpsert(row!));
  return toAiSkill(row!);
}

export function setSkillOverrideCommand(deps: AiDeps) {
  return defineCommand({
    type: AI_COMMANDS.setSkillOverride,
    apiScope: 'person',
    payload: SetSkillOverridePayload,
    async handle(ctx, payload: z.output<typeof SetSkillOverridePayload>, tx): Promise<AiSkill> {
      const skill = builtInSkill(payload.skillKey);
      if (!skill) throw new ServerError('not_found', 'No such skill');
      const now = new Date(deps.now());
      const changes: Partial<SkillConfig> = {
        ...(payload.tier ? { tier: payload.tier } : {}),
        ...(payload.toolApprovals ? { toolApprovals: payload.toolApprovals } : {}),
      };
      // Only `tier` and `toolApprovals` are stored; the row never carries prompt or context.
      await tx
        .insert(aiSkills)
        .values(
          organizationScope(ctx.organizationId).values({
            id: newId('skl'),
            ownerType: 'user',
            ownerId: ctx.userId,
            key: skill.key,
            name: skill.name,
            description: skill.description,
            prompt: null,
            config: {},
            enabled: true,
            revision: 0,
            createdAt: now,
            updatedAt: now,
          }),
        )
        .onConflictDoNothing();
      const current = (await overrideRow(tx, ctx, skill.key, true))!;
      const [row] = await tx
        .update(aiSkills)
        .set({
          config: { ...current.config, ...changes },
          ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
          revision: sql`${aiSkills.revision} + 1`,
          updatedAt: now,
        })
        .where(organizationScope(ctx).where(aiSkills, eq(aiSkills.id, current.id)))
        .returning();
      ctx.recordChange(skillUpsert(row!));
      return toAiSkill(row!);
    },
  });
}

/** The caller's own rows: built-in overrides and custom skills (private to their owner). */
export const aiSkillEntity = defineEntity({
  name: AI_ENTITIES.aiSkill,
  schema: AiSkill,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(aiSkills)
      .where(
        organizationScope(ctx.organizationId).where(
          aiSkills,
          eq(aiSkills.ownerType, 'user'),
          eq(aiSkills.ownerId, ctx.userId),
          cursor ? gt(aiSkills.id, cursor as Id<'skl'>) : undefined,
        ),
      )
      .orderBy(asc(aiSkills.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({ entityId: row.id, revision: row.revision, data: toAiSkill(row) })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});
