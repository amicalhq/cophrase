// SPDX-License-Identifier: AGPL-3.0-only

// Custom skills: rows with a `slug` (the slash command), their own prompt and a whole config,
// private to their owner. Commands `ai.skill.create`, `ai.skill.update`, `ai.skill.delete`,
// `ai.skill.duplicate` (a copy of a built-in's effective prompt and config) and `ai.skill.confirm`
// (an imported skill's tools, context, output and surfaces for one revision); `ai.skill.import`
// lives with the `SKILL.md` serializer.
//
// Rules every write checks (`checkConfig`):
//
// - `labels` output belongs to the labeling pass; `json` only with an `outputSchema` unchanged
//   from the built-in a duplicate came from or from the imported file (no schema authoring);
// - every tool is registered, and a skill with tools answers `text` (it runs on the agent path);
// - "always allow" names only the skill's own tools and never a `send` tool (send always asks).
//
// At most `AI_LIMITS.customSkillsPerUser` custom skills per user (serialized per user by an
// advisory transaction lock). Imported skills: a change to tools, context, output (or its schema)
// or surfaces leaves the row unconfirmed (`confirmed_revision` stays behind); any other change
// (name, prompt, tier, "always allow", enabled) keeps the confirmation for the new revision.
import { organizationScope } from '@cophrase/db';
import {
  AI_COMMANDS,
  AI_ENTITIES,
  AI_LIMITS,
  ConfirmSkillPayload,
  CreateSkillPayload,
  DeleteSkillPayload,
  DuplicateSkillPayload,
  SkillConfig,
  UpdateSkillPayload,
  type AiSkill,
  type OutputSchemaNode,
} from '@cophrase/contracts';
import type { Executor, Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineCommand, ServerError, type CommandChange } from '@cophrase/server';
import { and, count, eq, isNotNull, ne, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { AiDeps } from '../contribution.ts';
import { toolRegistry } from '../policy/agent.ts';
import { aiSkills } from '../schema.ts';
import { loadSkill, skillUpsert, toAiSkill } from './overrides.ts';
import { builtInSkill, type ResolvedSkill } from './registry.ts';

export type SkillRow = typeof aiSkills.$inferSelect;

interface UserRef {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export const ownerOf = (ctx: UserRef) =>
  and(
    eq(aiSkills.organizationId, ctx.organizationId),
    eq(aiSkills.ownerType, 'user'),
    eq(aiSkills.ownerId, ctx.userId),
  );

/** The caller's custom skill with this slug. */
export async function customRowBySlug(
  db: Executor,
  ctx: UserRef,
  slug: string,
): Promise<SkillRow | undefined> {
  const [row] = await db
    .select()
    .from(aiSkills)
    .where(organizationScope(ctx).where(aiSkills, and(ownerOf(ctx), eq(aiSkills.slug, slug))));
  return row;
}

/** The caller's custom skill row (never a built-in override). */
export async function customRowById(
  db: Executor,
  ctx: UserRef,
  id: Id<'skl'>,
  lock = false,
): Promise<SkillRow | undefined> {
  const query = db
    .select()
    .from(aiSkills)
    .where(
      organizationScope(ctx).where(
        aiSkills,
        and(ownerOf(ctx), eq(aiSkills.id, id), isNotNull(aiSkills.slug)),
      ),
    );
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/** Whether an imported row's current revision is the one the user confirmed. */
export function rowConfirmed(row: Pick<SkillRow, 'origin' | 'confirmedRevision' | 'revision'>) {
  return row.origin !== 'imported' || row.confirmedRevision === row.revision;
}

/** A custom row as it runs; undefined for an override row or a row whose config does not parse. */
export function resolveCustomRow(row: SkillRow): ResolvedSkill | undefined {
  if (!row.slug || row.prompt === null || row.origin === 'override') return undefined;
  const config = SkillConfig.safeParse(row.config);
  if (!config.success) return undefined;
  return {
    key: row.slug,
    name: row.name,
    description: row.description,
    prompt: row.prompt,
    config: config.data,
    enabled: row.enabled,
    revision: row.revision,
    origin: row.origin,
    id: row.id,
    trusted: row.origin !== 'imported',
    confirmed: rowConfirmed(row),
  };
}

/** The caller's custom skill by id, as it runs (a renamed slug still finds it). */
export async function loadCustomSkillById(
  db: Executor,
  ctx: UserRef,
  id: Id<'skl'>,
): Promise<ResolvedSkill | undefined> {
  const row = await customRowById(db, ctx, id);
  return row ? resolveCustomRow(row) : undefined;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/** Two output schemas are the same schema (key order aside). */
export function sameSchema(a: OutputSchemaNode | undefined, b: OutputSchemaNode | undefined) {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
}

/**
 * Refuses a config a custom skill may not have (see the header). `schemas`: the output schemas a
 * `json` skill may keep (its current one, its built-in's).
 */
export function checkConfig(
  deps: AiDeps,
  config: SkillConfig,
  schemas: readonly (OutputSchemaNode | undefined)[],
): void {
  if (config.output === 'labels') {
    throw new ServerError('bad_request', 'Label output runs only in the labeling pass', {
      code: 'output_not_allowed',
    });
  }
  if (config.output === 'json' && !schemas.some((s) => s && sameSchema(s, config.outputSchema))) {
    throw new ServerError('bad_request', 'A json skill keeps the schema it came with', {
      code: 'output_schema_not_allowed',
    });
  }
  const registry = toolRegistry(deps);
  const tools = config.tools === 'none' ? [] : config.tools;
  for (const key of tools) {
    if (!registry.has(key)) {
      throw new ServerError('bad_request', 'No such tool', { code: 'unknown_tool', toolKey: key });
    }
  }
  if (tools.length > 0 && config.output !== 'text') {
    throw new ServerError('bad_request', 'A skill with tools answers in text', {
      code: 'tools_need_text_output',
    });
  }
  for (const key of Object.keys(config.toolApprovals)) {
    if (!tools.includes(key)) {
      throw new ServerError('bad_request', 'Always allow names one of the skill’s tools', {
        code: 'approval_without_tool',
        toolKey: key,
      });
    }
    if (registry.get(key)?.effect === 'send') {
      throw new ServerError('bad_request', 'This tool always asks', {
        code: 'tool_always_asks',
        toolKey: key,
      });
    }
  }
}

/** The fields whose change an imported skill's user must confirm again. */
export function needsConfirmation(before: Partial<SkillConfig>, after: Partial<SkillConfig>) {
  const pick = (c: Partial<SkillConfig>) => ({
    tools: c.tools ?? null,
    context: c.context ?? null,
    output: c.output ?? null,
    outputSchema: c.outputSchema ?? null,
    surfaces: c.surfaces ?? null,
  });
  return JSON.stringify(canonical(pick(before))) !== JSON.stringify(canonical(pick(after)));
}

export async function lockOwner(tx: Transaction, ctx: UserRef): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`ai.skills:${ctx.organizationId}:${ctx.userId}`}, 0))`,
  );
}

/**
 * Takes the owner's lock, then refuses an id that exists or a count past the per-user limit
 * (create, duplicate and import share it).
 */
export async function checkSkillRoom(tx: Transaction, ctx: UserRef, id: Id<'skl'>): Promise<void> {
  await lockOwner(tx, ctx);
  const [taken] = await tx
    .select({ id: aiSkills.id })
    .from(aiSkills)
    .where(organizationScope(ctx.organizationId).where(aiSkills, eq(aiSkills.id, id)));
  if (taken) throw new ServerError('conflict', 'A skill with this id exists');
  const [row] = await tx
    .select({ n: count() })
    .from(aiSkills)
    .where(organizationScope(ctx).where(aiSkills, and(ownerOf(ctx), isNotNull(aiSkills.slug))));
  if (Number(row?.n ?? 0) >= AI_LIMITS.customSkillsPerUser) {
    throw new ServerError('conflict', 'You have the most custom skills allowed', {
      code: 'custom_skill_limit',
      limit: AI_LIMITS.customSkillsPerUser,
    });
  }
}

/** Refuses a new custom skill past the per-user limit or with a slug the owner already uses. */
async function checkNewSkill(
  tx: Transaction,
  ctx: UserRef,
  input: { id: Id<'skl'>; slug: string },
): Promise<void> {
  await checkSkillRoom(tx, ctx, input.id);
  await checkSlugFree(tx, ctx, input.slug, null);
}

export async function checkSlugFree(
  tx: Executor,
  ctx: UserRef,
  slug: string,
  except: Id<'skl'> | null,
): Promise<void> {
  const [clash] = await tx
    .select({ id: aiSkills.id })
    .from(aiSkills)
    .where(
      organizationScope(ctx).where(
        aiSkills,
        and(ownerOf(ctx), eq(aiSkills.slug, slug), except ? ne(aiSkills.id, except) : undefined),
      ),
    );
  if (clash)
    throw new ServerError('conflict', 'You have a skill with this command', {
      code: 'slug_taken',
      slug,
    });
}

function deleted(row: SkillRow): CommandChange {
  return {
    scopeType: 'user',
    scopeId: row.ownerId,
    entity: AI_ENTITIES.aiSkill,
    entityId: row.id,
    op: 'delete',
    revision: row.revision + 1,
  };
}

/**
 * Adds "always allow `toolKey`" to the caller's custom skill inside a command's transaction (an
 * imported skill keeps its confirmation: approvals are the user's own). The tool must be one of
 * the skill's; the policy decides what the list may lift.
 */
export async function allowToolInCustomSkill(
  tx: Executor,
  ctx: UserRef & { recordChange: (change: CommandChange) => void },
  skillId: Id<'skl'>,
  toolKey: string,
  now: Date,
): Promise<AiSkill> {
  const current = await customRowById(tx, ctx, skillId, true);
  if (!current) throw new ServerError('not_found', 'No such skill');
  const tools = current.config.tools;
  if (!Array.isArray(tools) || !tools.includes(toolKey)) {
    throw new ServerError('bad_request', 'This tool is not one of the skill’s tools');
  }
  const confirmed = rowConfirmed(current);
  const [row] = await tx
    .update(aiSkills)
    .set({
      config: {
        ...current.config,
        toolApprovals: { ...current.config.toolApprovals, [toolKey]: 'always' as const },
      },
      revision: current.revision + 1,
      ...(current.origin === 'imported' && confirmed
        ? { confirmedRevision: current.revision + 1 }
        : {}),
      updatedAt: now,
    })
    .where(organizationScope(ctx).where(aiSkills, eq(aiSkills.id, current.id)))
    .returning();
  ctx.recordChange(skillUpsert(row!));
  return toAiSkill(row!);
}

export function customSkillCommands(deps: AiDeps) {
  const now = () => new Date(deps.now());

  const create = defineCommand({
    type: AI_COMMANDS.createSkill,
    apiScope: 'person',
    payload: CreateSkillPayload,
    async handle(ctx, payload: z.output<typeof CreateSkillPayload>, tx): Promise<AiSkill> {
      // Written from scratch: no schema to keep, so no `json`.
      checkConfig(deps, payload.config, []);
      await checkNewSkill(tx, ctx, payload);
      const at = now();
      const [row] = await tx
        .insert(aiSkills)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            ownerType: 'user',
            ownerId: ctx.userId,
            key: null,
            slug: payload.slug,
            origin: 'own',
            name: payload.name,
            description: payload.description,
            prompt: payload.prompt,
            config: payload.config,
            enabled: payload.enabled,
            revision: 1,
            createdAt: at,
            updatedAt: at,
          }),
        )
        .returning();
      ctx.recordChange(skillUpsert(row!));
      return toAiSkill(row!);
    },
  });

  const update = defineCommand({
    type: AI_COMMANDS.updateSkill,
    apiScope: 'person',
    payload: UpdateSkillPayload,
    async handle(ctx, payload: z.output<typeof UpdateSkillPayload>, tx): Promise<AiSkill> {
      const current = await customRowById(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such skill');
      if (payload.expectedRevision !== current.revision) {
        throw new ServerError('revision_mismatch', 'The skill was changed elsewhere', {
          id: current.id,
          expectedRevision: payload.expectedRevision,
          currentRevision: current.revision,
          current: toAiSkill(current),
        });
      }
      if (payload.config) {
        const basedOn = current.basedOn ? builtInSkill(current.basedOn) : undefined;
        checkConfig(deps, payload.config, [
          current.config.outputSchema,
          basedOn?.config.outputSchema,
        ]);
      }
      if (payload.slug !== undefined && payload.slug !== current.slug) {
        // Under the owner's lock, so a racing create or rename gets `slug_taken`, not the index.
        await lockOwner(tx, ctx);
        await checkSlugFree(tx, ctx, payload.slug, current.id);
      }
      const revision = current.revision + 1;
      // An imported skill stays confirmed unless what the user confirmed changed.
      const keepsConfirmation =
        current.origin === 'imported' &&
        rowConfirmed(current) &&
        !(payload.config && needsConfirmation(current.config, payload.config));
      const [row] = await tx
        .update(aiSkills)
        .set({
          ...(payload.slug !== undefined ? { slug: payload.slug } : {}),
          ...(payload.name !== undefined ? { name: payload.name } : {}),
          ...(payload.description !== undefined ? { description: payload.description } : {}),
          ...(payload.prompt !== undefined ? { prompt: payload.prompt } : {}),
          ...(payload.config !== undefined ? { config: payload.config } : {}),
          ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
          ...(keepsConfirmation ? { confirmedRevision: revision } : {}),
          revision,
          updatedAt: now(),
        })
        .where(organizationScope(ctx).where(aiSkills, eq(aiSkills.id, current.id)))
        .returning();
      ctx.recordChange(skillUpsert(row!));
      return toAiSkill(row!);
    },
  });

  const remove = defineCommand({
    type: AI_COMMANDS.deleteSkill,
    apiScope: 'settings',
    payload: DeleteSkillPayload,
    async handle(ctx, payload, tx): Promise<{ id: Id<'skl'> }> {
      const current = await customRowById(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such skill');
      await tx
        .delete(aiSkills)
        .where(organizationScope(ctx).where(aiSkills, eq(aiSkills.id, current.id)));
      ctx.recordChange(deleted(current));
      return { id: current.id };
    },
  });

  const duplicate = defineCommand({
    type: AI_COMMANDS.duplicateSkill,
    apiScope: 'person',
    payload: DuplicateSkillPayload,
    async handle(ctx, payload: z.output<typeof DuplicateSkillPayload>, tx): Promise<AiSkill> {
      // The built-in as it runs for the caller: its prompt and config with their tier and
      // "always allow".
      const skill = builtInSkill(payload.builtInKey)
        ? await loadSkill(tx, ctx, payload.builtInKey)
        : undefined;
      if (!skill) throw new ServerError('not_found', 'No such skill');
      checkConfig(deps, skill.config, [skill.config.outputSchema]);
      await checkNewSkill(tx, ctx, payload);
      const at = now();
      const [row] = await tx
        .insert(aiSkills)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            ownerType: 'user',
            ownerId: ctx.userId,
            key: null,
            slug: payload.slug,
            origin: 'duplicate',
            basedOn: payload.builtInKey,
            name: skill.name,
            description: skill.description,
            prompt: skill.prompt,
            config: skill.config,
            enabled: true,
            revision: 1,
            createdAt: at,
            updatedAt: at,
          }),
        )
        .returning();
      ctx.recordChange(skillUpsert(row!));
      return toAiSkill(row!);
    },
  });

  const confirm = defineCommand({
    type: AI_COMMANDS.confirmSkill,
    apiScope: 'person',
    payload: ConfirmSkillPayload,
    async handle(ctx, payload, tx): Promise<AiSkill> {
      const current = await customRowById(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such skill');
      if (current.origin !== 'imported') {
        throw new ServerError('bad_request', 'Only an imported skill needs confirming', {
          code: 'not_imported',
        });
      }
      if (payload.revision !== current.revision) {
        throw new ServerError('revision_mismatch', 'The skill was changed since', {
          id: current.id,
          expectedRevision: payload.revision,
          currentRevision: current.revision,
          current: toAiSkill(current),
        });
      }
      // Defense in depth: the stored config is one a custom skill may have, and a first
      // confirmation never carries approvals (a file's approvals are never trusted).
      const config = SkillConfig.safeParse(current.config);
      if (!config.success) {
        throw new ServerError('bad_request', 'This skill’s config is not valid', {
          code: 'invalid_config',
        });
      }
      checkConfig(deps, config.data, [config.data.outputSchema]);
      if (current.confirmedRevision === null && Object.keys(config.data.toolApprovals).length > 0) {
        throw new ServerError('bad_request', 'An imported skill starts without approvals', {
          code: 'imported_approvals',
        });
      }
      const revision = current.revision + 1;
      const [row] = await tx
        .update(aiSkills)
        .set({ enabled: true, confirmedRevision: revision, revision, updatedAt: now() })
        .where(organizationScope(ctx).where(aiSkills, eq(aiSkills.id, current.id)))
        .returning();
      ctx.recordChange(skillUpsert(row!));
      return toAiSkill(row!);
    },
  });

  return [create, update, remove, duplicate, confirm];
}
