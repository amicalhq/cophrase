// SPDX-License-Identifier: AGPL-3.0-only

// `mail.sender_preference.set` and `.delete` (scope `user`). A screener decision also applies to
// the sender's threads already stored (a thread belongs to the sender who wrote its first
// inbound message): allow clears their Screener marks (they return to Inbox); block marks them
// `blocked` and archives them through write-back. Later arrivals follow the decision at ingest.
import { organizationScope } from '@cophrase/db';
import {
  DeleteSenderPreferencePayload,
  MAIL_COMMANDS,
  SetSenderPreferencePayload,
} from '@cophrase/contracts';
import type { Transaction, ScopeOrganizationId } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ServerError, defineCommand, type CommandContext } from '@cophrase/server';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { canAuthenticate, decisionApplies, trustFor } from '../auth-results.ts';
import { ChangeBuffer } from '../change-buffer.ts';
import { ENTITY, toSenderPreference } from '../mappers.ts';
import { mailboxes, senderPreferences } from '../schema.ts';
import { rowsOf } from '../threads.ts';
import { archiveThreadsTx } from './block.ts';
import { firstInboundSenders } from './ingest.ts';
import { senderDecisions } from './resolve.ts';
import { setScreenMarks } from './screen.ts';

/** Stored threads a decision is applied to per command; later ones follow at ingest. */
const MAX_APPLIED_THREADS = 500;

/** The user's threads whose first inbound sender matches, with that sender. */
async function threadsOfSender(
  tx: Transaction,
  owner: { userId: Id<'usr'>; organizationId: ScopeOrganizationId },
  match: { type: 'address' | 'domain'; value: string },
) {
  const own = await tx
    .select({
      id: mailboxes.id,
      address: mailboxes.address,
      provider: mailboxes.provider,
      providerConfig: mailboxes.providerConfig,
    })
    .from(mailboxes)
    .where(
      organizationScope(owner.organizationId).where(
        mailboxes,
        eq(mailboxes.ownerUserId, owner.userId),
        isNotNull(mailboxes.ownerUserId),
      ),
    );
  const out: { threadId: Id<'thr'>; mailboxId: Id<'mbx'>; sender: string; trusted: boolean }[] = [];
  for (const mailbox of own) {
    const from = sql`lower(m.addresses->'from'->>'email')`;
    const result = await tx.execute(sql`
      select distinct m.thread_id as "threadId" from mail.messages m
      where m.organization_id = ${owner.organizationId} and m.mailbox_id = ${mailbox.id}
        and m.deleted_at is null and m.thread_id is not null
        and ${match.type === 'address' ? sql`${from} = ${match.value}` : sql`split_part(${from}, '@', 2) = ${match.value}`}
      limit ${MAX_APPLIED_THREADS}`);
    const ids = rowsOf<{ threadId: Id<'thr'> }>(result).map((row) => row.threadId);
    const trust = trustFor(mailbox);
    const first = await firstInboundSenders(
      tx,
      owner.organizationId,
      ids,
      mailbox.address.toLowerCase(),
      { canAuthenticate: canAuthenticate(trust) },
    );
    for (const [threadId, head] of first) {
      // Only threads the sender authentically started follow the decision (src/auth-results.ts).
      const trusted = decisionApplies(head.authenticated, trust);
      out.push({ threadId, mailboxId: mailbox.id, sender: head.sender, trusted });
    }
  }
  return out;
}

async function applyScreener(
  ctx: CommandContext,
  tx: Transaction,
  match: { type: 'address' | 'domain'; value: string },
) {
  const threads = await threadsOfSender(tx, ctx, match);
  if (threads.length === 0) return;
  // The decision now in effect for each thread's sender (an address row may override a domain).
  const decisions = await senderDecisions(
    tx,
    ctx,
    threads.map((thread) => thread.sender),
  );
  const changes = new ChangeBuffer(ctx.organizationId, ctx.actor);
  const blocked = threads.filter((t) => t.trusted && decisions.get(t.sender)?.screener === 'block');
  const allowed = threads.filter((t) => t.trusted && decisions.get(t.sender)?.screener === 'allow');
  // Archive first: it locks messages, threads, then thread states (the reconciler's order).
  if (blocked.length > 0) {
    await archiveThreadsTx(
      tx,
      ctx,
      blocked.map((t) => t.threadId),
      changes,
      new Date(),
    );
  }
  const key = { userId: ctx.userId, organizationId: ctx.organizationId };
  await setScreenMarks(tx, changes, key, [
    ...blocked.map((t) => ({
      threadId: t.threadId,
      mailboxId: t.mailboxId,
      screen: 'blocked' as const,
    })),
    ...allowed.map((t) => ({ threadId: t.threadId, mailboxId: t.mailboxId, screen: null })),
  ]);
  changes.drainTo((change) => ctx.recordChange(change));
}

export const setSenderPreference = defineCommand({
  type: MAIL_COMMANDS.setSenderPreference,
  apiScope: ['settings', 'triage'],
  payload: SetSenderPreferencePayload,
  async handle(ctx, payload, tx) {
    const { match } = payload;
    const [current] = await tx
      .select()
      .from(senderPreferences)
      .where(
        organizationScope(ctx.organizationId).where(
          senderPreferences,
          eq(senderPreferences.userId, ctx.userId),
          eq(senderPreferences.matchType, match.type),
          eq(senderPreferences.matchValue, match.value),
        ),
      )
      .for('update');
    const next = {
      screener: payload.screener !== undefined ? payload.screener : (current?.screener ?? null),
      priority: payload.priority !== undefined ? payload.priority : (current?.priority ?? null),
      remoteImages:
        payload.remoteImages !== undefined ? payload.remoteImages : (current?.remoteImages ?? null),
    };
    const unchanged =
      current &&
      current.screener === next.screener &&
      current.priority === next.priority &&
      current.remoteImages === next.remoteImages;
    if (unchanged) return toSenderPreference(current);
    if (
      !current &&
      next.screener === null &&
      next.priority === null &&
      next.remoteImages === null
    ) {
      return null;
    }
    const revision = (current?.revision ?? 0) + 1;
    const [row] = await tx
      .insert(senderPreferences)
      .values(
        organizationScope(ctx.organizationId).values({
          id: current?.id ?? newId('spr'),
          userId: ctx.userId,
          matchType: match.type,
          matchValue: match.value,
          ...next,
          revision,
        }),
      )
      .onConflictDoUpdate({
        target: [
          senderPreferences.organizationId,
          senderPreferences.userId,
          senderPreferences.matchType,
          senderPreferences.matchValue,
        ],
        set: { ...next, revision, updatedAt: sql`now()` },
      })
      .returning();
    const preference = toSenderPreference(row!);
    ctx.recordChange({
      scopeType: 'user',
      scopeId: ctx.userId,
      entity: ENTITY.senderPreference,
      entityId: row!.id,
      op: 'upsert',
      revision,
      data: preference,
    });
    if (payload.screener !== undefined && payload.screener !== (current?.screener ?? null)) {
      await applyScreener(ctx, tx, match);
    }
    return preference;
  },
});

export const deleteSenderPreference = defineCommand({
  type: MAIL_COMMANDS.deleteSenderPreference,
  apiScope: 'settings',
  payload: DeleteSenderPreferencePayload,
  async handle(ctx, payload, tx) {
    const [row] = await tx
      .delete(senderPreferences)
      .where(
        organizationScope(ctx).where(
          senderPreferences,
          and(
            eq(senderPreferences.id, payload.id),
            eq(senderPreferences.organizationId, ctx.organizationId),
            eq(senderPreferences.organizationId, ctx.organizationId),
            eq(senderPreferences.userId, ctx.userId),
          ),
        ),
      )
      .returning();
    if (!row) throw new ServerError('not_found', 'Sender preference not found');
    ctx.recordChange({
      scopeType: 'user',
      scopeId: ctx.userId,
      entity: ENTITY.senderPreference,
      entityId: row.id,
      op: 'delete',
      revision: row.revision + 1,
    });
    return { id: row.id };
  },
});

export const senderCommands = [setSenderPreference, deleteSenderPreference] as const;
