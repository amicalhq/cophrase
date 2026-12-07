// SPDX-License-Identifier: AGPL-3.0-only

// Automation rows (`ai.rules`, entity `automation`, scope `user`): the public shape, feed
// changes, and reads scoped by organization and owner. Automations are owned by users.
import { AI_ENTITIES, Automation } from '@cophrase/contracts';
import {
  appendChanges,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  trustedScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineEntity, type SnapshotPage } from '@cophrase/server';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { rules } from '../schema.ts';

export type RuleRow = typeof rules.$inferSelect;

/**
 * The workspace an automation runs in: its own row's. Its job and runs act only there (the rule
 * was loaded by the workspace's scheduler or by a command scoped to the caller's workspace).
 */
export function ruleWorkspace(rule: Pick<RuleRow, 'organizationId'>): ScopeOrganizationId {
  return trustedScope(rule.organizationId);
}

interface Owner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export function toAutomation(row: RuleRow): Automation {
  return {
    id: row.id,
    name: row.name,
    position: row.position,
    enabled: row.enabled,
    trigger: row.trigger,
    conditions: row.conditions,
    steps: row.steps,
    mode: row.mode,
    presetKey: row.presetKey ?? null,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    lastSucceededRunStartedAt: row.lastSucceededRunStartedAt?.toISOString() ?? null,
    pausedReason: row.pausedReason ?? null,
    revision: row.revision,
  };
}

export function automationUpsert(row: RuleRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.ownerId,
    entity: AI_ENTITIES.automation,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toAutomation(row),
  };
}

export function automationDelete(row: RuleRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.ownerId,
    entity: AI_ENTITIES.automation,
    entityId: row.id,
    op: 'delete',
    revision: row.revision + 1,
  };
}

export const ownRuleWhere = (owner: Owner, id: Id<'rul'>) =>
  and(
    eq(rules.id, id),
    eq(rules.organizationId, owner.organizationId),
    eq(rules.ownerType, 'user'),
    eq(rules.ownerId, owner.userId),
  );

/** The caller's own automation (another user's reads as missing). */
export async function ownRule(
  db: Executor,
  owner: Owner,
  id: Id<'rul'>,
  lock = false,
): Promise<RuleRow | undefined> {
  const query = db.select().from(rules).where(ownRuleWhere(owner, id));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/** The user's enabled, unpaused automations for a mail trigger, in creation order. */
export async function mailRules(
  db: Executor,
  owner: Owner,
  trigger: 'mail.received' | 'mail.sent',
): Promise<RuleRow[]> {
  return db
    .select()
    .from(rules)
    .where(
      organizationScope(owner.organizationId).where(
        rules,
        eq(rules.ownerType, 'user'),
        eq(rules.ownerId, owner.userId),
        eq(rules.enabled, true),
        sql`${rules.pausedReason} is null`,
        sql`${rules.trigger} ->> 'kind' = ${trigger}`,
      ),
    )
    .orderBy(asc(rules.position), asc(rules.id));
}

/** Writes an automation's change outside a command (pipeline, scheduler) with `actor`. */
export async function appendAutomationChange(
  tx: Transaction,
  row: RuleRow,
  actor: string,
): Promise<string | undefined> {
  const [seq] = await appendChanges(tx, row.organizationId, [{ ...automationUpsert(row), actor }]);
  return seq;
}

export const automationEntity = defineEntity({
  name: AI_ENTITIES.automation,
  schema: Automation,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(rules)
      .where(
        organizationScope(ctx.organizationId).where(
          rules,
          eq(rules.ownerType, 'user'),
          eq(rules.ownerId, ctx.userId),
          cursor ? gt(rules.id, cursor as Id<'rul'>) : undefined,
        ),
      )
      .orderBy(asc(rules.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toAutomation(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});
