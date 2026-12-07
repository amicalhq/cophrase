// SPDX-License-Identifier: AGPL-3.0-only

// The pipeline's resume hook (runs in the transaction that ends an AI pause: Resume, or a
// ceiling pause expiring at local midnight): the user's waiting events written more than 3 days
// ago are marked `skipped` (their count is returned, offered as "Label N skipped emails", a
// confirmed backfill), and a drain is queued for every one of the user's mailboxes that still has
// pending events, and the organization's scheduler for deferred slots.
import {
  domainEvents,
  type Transaction,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ensureMailboxJobTx } from '@cophrase/mail';
import { mailboxes } from '@cophrase/mail/schema';
import { and, eq, inArray, lt, min, sql } from 'drizzle-orm';
import type { AiDeps } from '../contribution.ts';
import { AI_PIPELINE_JOB } from '../ids.ts';
import type { ResumeHook } from '../runtime/paused.ts';
import { rules } from '../schema.ts';
import { ensureSchedulerTx } from '../scheduler/job.ts';
import { EVENT_MAX_AGE_MS, mailboxKey } from './events.ts';

export function pipelineResumeHook(deps: AiDeps): ResumeHook {
  return async (tx: Transaction, ctx) => {
    const now = new Date(deps.now());
    const owned = await tx
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(
        organizationScope(ctx.organizationId).where(
          mailboxes,
          eq(mailboxes.ownerType, 'user'),
          eq(mailboxes.ownerUserId, ctx.userId),
        ),
      );
    if (owned.length > 0) {
      const keys = owned.map((mailbox) => mailboxKey(mailbox.id));
      const skipped = await tx
        .update(domainEvents)
        .set({ state: 'skipped', updatedAt: now })
        .where(
          organizationScope(ctx).where(
            domainEvents,
            and(
              inArray(domainEvents.key, keys),
              eq(domainEvents.state, 'pending'),
              lt(domainEvents.createdAt, new Date(now.getTime() - EVENT_MAX_AGE_MS)),
            ),
          ),
        )
        .returning({ id: domainEvents.id });
      const waiting = await tx
        .selectDistinct({ key: domainEvents.key })
        .from(domainEvents)
        .where(
          organizationScope(ctx).where(
            domainEvents,
            and(inArray(domainEvents.key, keys), eq(domainEvents.state, 'pending')),
          ),
        );
      for (const { key } of waiting) {
        // Beside a running drain too: one that is stopping because AI was paused would leave
        // the events without a successor.
        await ensureMailboxJobTx(
          tx,
          AI_PIPELINE_JOB,
          { id: key.slice('mailbox:'.length) as Id<'mbx'>, organizationId: ctx.organizationId },
          { besideRunning: true },
        );
      }
      await scheduleDeferred(tx, ctx, now);
      return { skipped: skipped.length };
    }
    await scheduleDeferred(tx, ctx, now);
    return { skipped: 0 };
  };
}

/** Brings the scheduler forward for the user's due scheduled automations (deferred slots). */
async function scheduleDeferred(
  tx: Transaction,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  now: Date,
): Promise<void> {
  const [due] = await tx
    .select({ at: min(rules.nextRunAt) })
    .from(rules)
    .where(
      organizationScope(ctx.organizationId).where(
        rules,
        eq(rules.ownerType, 'user'),
        eq(rules.ownerId, ctx.userId),
        eq(rules.enabled, true),
        sql`${rules.pausedReason} is null`,
        sql`${rules.nextRunAt} <= ${now.toISOString()}::timestamptz`,
      ),
    );
  if (due?.at) await ensureSchedulerTx(tx, ctx.organizationId, now);
}
