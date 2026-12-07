// SPDX-License-Identifier: AGPL-3.0-only

// Webhook subscriptions (`ai.webhook_subscriptions`, entity `webhook_subscription`, scope `user`):
// one of the user's endpoints subscribed to pipeline event types (`WEBHOOK_EVENT_TYPES`), with an
// explicit content opt-in for mail events. One subscription per endpoint, at most
// `MAX_WEBHOOK_SUBSCRIPTIONS` per user; deleting the endpoint deletes its subscription. Commands
// `ai.webhook_subscription.create`, `.update` and `.delete`; deliveries are queued by `events.ts`
// and sent by the webhook step's delivery job (`delivery.ts`), which records each attempt in the
// subscription's `last_delivery`. Models cannot reach any of this.
//
// Lock order on every path: the endpoint row, then the subscription row, then the organization's
// change log (the command runner appends the recorded changes after the handler; the delivery
// job appends its changes last). `revision` is the feed revision and moves with delivery
// records; `settings_revision` moves only with the user's edits and is what an update checks.
import {
  AI_COMMANDS,
  AI_ENTITIES,
  CreateWebhookSubscriptionPayload,
  DeleteWebhookSubscriptionPayload,
  MAX_WEBHOOK_SUBSCRIPTIONS,
  UpdateWebhookSubscriptionPayload,
  WebhookSubscription,
  type WebhookLastDelivery,
} from '@cophrase/contracts';
import {
  jobs,
  type Executor,
  type NewChange,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineCommand, defineEntity, ServerError, type SnapshotPage } from '@cophrase/server';
import { asc, count, eq, gt, sql } from 'drizzle-orm';
import { AI_WEBHOOK_JOB } from '../ids.ts';
import { webhookSubscriptions } from '../schema.ts';
import { ownEndpoint } from './repository.ts';

export type WebhookSubscriptionRow = typeof webhookSubscriptions.$inferSelect;

type Owner = { organizationId: ScopeOrganizationId; userId: Id<'usr'> };

export function toWebhookSubscription(row: WebhookSubscriptionRow): WebhookSubscription {
  return {
    id: row.id,
    endpointId: row.endpointId,
    eventTypes: row.eventTypes,
    includeContent: row.includeContent,
    lastDelivery: row.lastDelivery ?? null,
    createdAt: row.createdAt.toISOString(),
    revision: row.revision,
    settingsRevision: row.settingsRevision,
  };
}

export function subscriptionUpsert(row: WebhookSubscriptionRow): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.webhookSubscription,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toWebhookSubscription(row),
  };
}

export function subscriptionDelete(
  row: Pick<WebhookSubscriptionRow, 'id' | 'userId' | 'revision'>,
): Omit<NewChange, 'actor'> {
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: AI_ENTITIES.webhookSubscription,
    entityId: row.id,
    op: 'delete',
    revision: row.revision + 1,
  };
}

/** The owner's subscription (organization and user scoped). */
export async function ownSubscription(
  db: Executor,
  owner: Owner,
  id: Id<'aws'>,
  lock = false,
): Promise<WebhookSubscriptionRow | undefined> {
  const query = db
    .select()
    .from(webhookSubscriptions)
    .where(
      organizationScope(owner.organizationId).where(
        webhookSubscriptions,
        eq(webhookSubscriptions.id, id),
        eq(webhookSubscriptions.userId, owner.userId),
      ),
    );
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

/**
 * Cancels the subscription's deliveries still waiting to be sent (their bodies may carry content
 * the user no longer wants sent): marked failed, body removed. One already being sent finishes.
 */
export async function cancelQueuedDeliveries(
  tx: Transaction,
  owner: Owner,
  subscriptionId: Id<'aws'>,
): Promise<number> {
  const cancelled = await tx
    .update(jobs)
    .set({
      status: 'failed',
      lastError: 'subscription_changed',
      payload: sql`${jobs.payload} - 'body'`,
      updatedAt: new Date(),
    })
    .where(
      organizationScope(owner.organizationId).where(
        jobs,
        eq(jobs.kind, AI_WEBHOOK_JOB),
        eq(jobs.status, 'queued'),
        sql`${jobs.payload} ->> 'subscriptionId' = ${subscriptionId}`,
        sql`${jobs.payload} ->> 'userId' = ${owner.userId}`,
      ),
    )
    .returning({ id: jobs.id });
  return cancelled.length;
}

/**
 * Deletes the subscriptions of an endpoint being deleted (the caller holds the endpoint's lock)
 * and cancels their queued deliveries; returns their feed deletes.
 */
export async function deleteEndpointSubscriptions(
  tx: Transaction,
  owner: Owner,
  endpointId: Id<'awh'>,
): Promise<Omit<NewChange, 'actor'>[]> {
  const removed = await tx
    .delete(webhookSubscriptions)
    .where(
      organizationScope(owner.organizationId).where(
        webhookSubscriptions,
        eq(webhookSubscriptions.endpointId, endpointId),
        eq(webhookSubscriptions.userId, owner.userId),
      ),
    )
    .returning();
  for (const row of removed) await cancelQueuedDeliveries(tx, owner, row.id);
  return removed.map(subscriptionDelete);
}

/**
 * Records a delivery attempt as the subscription's last delivery (the delivery job, after the
 * endpoint's own update); returns the feed change for the caller to append last. Moves the feed
 * revision only, never `settings_revision`. A deleted subscription records nothing.
 */
export async function recordLastDelivery(
  tx: Transaction,
  owner: Owner,
  id: Id<'aws'>,
  last: WebhookLastDelivery,
): Promise<Omit<NewChange, 'actor'> | null> {
  const [row] = await tx
    .update(webhookSubscriptions)
    .set({
      lastDelivery: last,
      revision: sql`${webhookSubscriptions.revision} + 1`,
      updatedAt: new Date(last.at),
    })
    .where(
      organizationScope(owner.organizationId).where(
        webhookSubscriptions,
        eq(webhookSubscriptions.id, id),
        eq(webhookSubscriptions.userId, owner.userId),
      ),
    )
    .returning();
  return row ? subscriptionUpsert(row) : null;
}

/** The `webhook_subscription` entity: the caller's own subscriptions. */
export const webhookSubscriptionEntity = defineEntity({
  name: AI_ENTITIES.webhookSubscription,
  schema: WebhookSubscription,
  async read(ctx, scope, cursor, limit, tx): Promise<SnapshotPage> {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return { rows: [], hasMore: false };
    const rows = await tx
      .select()
      .from(webhookSubscriptions)
      .where(
        organizationScope(ctx.organizationId).where(
          webhookSubscriptions,
          eq(webhookSubscriptions.userId, ctx.userId),
          cursor ? gt(webhookSubscriptions.id, cursor as Id<'aws'>) : undefined,
        ),
      )
      .orderBy(asc(webhookSubscriptions.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({
        entityId: row.id,
        revision: row.revision,
        data: toWebhookSubscription(row),
      })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

/** Serializes one user's creates (the limit's count and the insert). */
async function lockUserSubscriptions(tx: Transaction, owner: Owner): Promise<void> {
  const key = `ai.webhook_subscriptions:${owner.organizationId}:${owner.userId}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export function webhookSubscriptionCommands() {
  const create = defineCommand({
    type: AI_COMMANDS.createWebhookSubscription,
    apiScope: ['settings', 'read'],
    payload: CreateWebhookSubscriptionPayload,
    async handle(ctx, payload, tx): Promise<{ id: Id<'aws'>; revision: number }> {
      // Lock order: the endpoint, then the user's subscriptions.
      const endpoint = await ownEndpoint(tx, ctx, payload.endpointId, true);
      if (!endpoint) throw new ServerError('not_found', 'No such endpoint');
      await lockUserSubscriptions(tx, ctx);
      const [existing] = await tx
        .select({ id: webhookSubscriptions.id })
        .from(webhookSubscriptions)
        .where(
          organizationScope(ctx.organizationId).where(
            webhookSubscriptions,
            eq(webhookSubscriptions.endpointId, endpoint.id),
          ),
        );
      if (existing) {
        throw new ServerError('conflict', 'This endpoint already has a subscription', {
          code: 'subscription_exists',
          id: existing.id,
        });
      }
      const [{ n } = { n: 0 }] = await tx
        .select({ n: count() })
        .from(webhookSubscriptions)
        .where(
          organizationScope(ctx.organizationId).where(
            webhookSubscriptions,
            eq(webhookSubscriptions.userId, ctx.userId),
          ),
        );
      if (Number(n) >= MAX_WEBHOOK_SUBSCRIPTIONS) {
        throw new ServerError('conflict', 'You have the most webhook subscriptions allowed', {
          code: 'subscription_limit',
        });
      }
      // An id already used (by anyone) is a conflict from the primary key.
      const [row] = await tx
        .insert(webhookSubscriptions)
        .values(
          organizationScope(ctx.organizationId).values({
            id: payload.id,
            userId: ctx.userId,
            endpointId: endpoint.id,
            eventTypes: payload.eventTypes,
            includeContent: payload.includeContent,
            revision: 1,
            settingsRevision: 1,
          }),
        )
        .onConflictDoNothing({ target: webhookSubscriptions.id })
        .returning();
      if (!row) throw new ServerError('conflict', 'A subscription with this id exists');
      ctx.recordChange(subscriptionUpsert(row));
      return { id: row.id, revision: row.settingsRevision };
    },
  });

  const update = defineCommand({
    type: AI_COMMANDS.updateWebhookSubscription,
    apiScope: ['settings', 'read'],
    payload: UpdateWebhookSubscriptionPayload,
    supportsExpectedRevision: true,
    async handle(ctx, payload, tx): Promise<{ id: Id<'aws'>; revision: number }> {
      const found = await ownSubscription(tx, ctx, payload.id);
      if (!found) throw new ServerError('not_found', 'No such subscription');
      // Lock order: the endpoint, then the subscription (as a delivery's record takes them).
      await ownEndpoint(tx, ctx, found.endpointId, true);
      const current = await ownSubscription(tx, ctx, payload.id, true);
      if (!current) throw new ServerError('not_found', 'No such subscription');
      const expected = ctx.expectedRevision ?? payload.expectedRevision;
      if (expected !== undefined && expected !== current.settingsRevision) {
        throw new ServerError('conflict', 'The subscription changed', {
          revision: current.settingsRevision,
        });
      }
      const [row] = await tx
        .update(webhookSubscriptions)
        .set({
          ...(payload.eventTypes !== undefined ? { eventTypes: payload.eventTypes } : {}),
          ...(payload.includeContent !== undefined
            ? { includeContent: payload.includeContent }
            : {}),
          revision: sql`${webhookSubscriptions.revision} + 1`,
          settingsRevision: sql`${webhookSubscriptions.settingsRevision} + 1`,
          updatedAt: new Date(),
        })
        .where(
          organizationScope(ctx.organizationId).where(
            webhookSubscriptions,
            eq(webhookSubscriptions.id, current.id),
          ),
        )
        .returning();
      // Content turned off: deliveries queued with content do not go out.
      if (current.includeContent && payload.includeContent === false) {
        await cancelQueuedDeliveries(tx, ctx, current.id);
      }
      ctx.recordChange(subscriptionUpsert(row!));
      return { id: row!.id, revision: row!.settingsRevision };
    },
  });

  const remove = defineCommand({
    type: AI_COMMANDS.deleteWebhookSubscription,
    apiScope: 'settings',
    payload: DeleteWebhookSubscriptionPayload,
    async handle(ctx, payload, tx): Promise<{ id: Id<'aws'> }> {
      const current = await ownSubscription(tx, ctx, payload.id);
      if (!current) throw new ServerError('not_found', 'No such subscription');
      // Lock order: the endpoint, then the subscription.
      await ownEndpoint(tx, ctx, current.endpointId, true);
      const [removed] = await tx
        .delete(webhookSubscriptions)
        .where(
          organizationScope(ctx.organizationId).where(
            webhookSubscriptions,
            eq(webhookSubscriptions.id, current.id),
            eq(webhookSubscriptions.userId, ctx.userId),
          ),
        )
        .returning();
      if (!removed) throw new ServerError('not_found', 'No such subscription');
      await cancelQueuedDeliveries(tx, ctx, removed.id);
      ctx.recordChange(subscriptionDelete(removed));
      return { id: removed.id };
    },
  });

  return [create, update, remove];
}
