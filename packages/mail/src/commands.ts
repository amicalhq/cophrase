// SPDX-License-Identifier: AGPL-3.0-only

// Mail commands owned by the core module. Linking, removal and resync are the sync engine's.
import { organizationScope } from '@cophrase/db';
import { MAIL_COMMANDS, UpdateMailboxPreferencePayload } from '@cophrase/contracts';
import { ServerError, defineCommand } from '@cophrase/server';
import { and, eq, sql } from 'drizzle-orm';
import { accessibleMailboxes } from './access.ts';
import { DEFAULT_PREFERENCE, ENTITY, toMailboxPreference } from './mappers.ts';
import { mailboxPreferences, sendAsAliases } from './schema.ts';
import { createViewCommands, viewCommands, type ViewsNotify } from './views/commands.ts';

/** Sets the caller's preferences for one mailbox (scope `user`); omitted fields keep their value. */
export const updateMailboxPreference = defineCommand({
  type: MAIL_COMMANDS.updatePreference,
  apiScope: 'settings',
  payload: UpdateMailboxPreferencePayload,
  async handle(ctx, payload, tx) {
    const readable = await accessibleMailboxes(ctx, tx, { includeRemoving: true, right: 'read' });
    if (!readable.some((mailbox) => mailbox.id === payload.mailboxId)) {
      throw new ServerError('not_found', 'Mailbox not found', { mailboxId: payload.mailboxId });
    }
    const [current] = await tx
      .select()
      .from(mailboxPreferences)
      .where(
        organizationScope(ctx).where(
          mailboxPreferences,
          and(
            eq(mailboxPreferences.userId, ctx.userId),
            eq(mailboxPreferences.mailboxId, payload.mailboxId),
          ),
        ),
      )
      .for('update');
    if (payload.defaultSendAsAliasId) {
      const [alias] = await tx
        .select({ id: sendAsAliases.id })
        .from(sendAsAliases)
        .where(
          organizationScope(ctx.organizationId).where(
            sendAsAliases,
            eq(sendAsAliases.mailboxId, payload.mailboxId),
            eq(sendAsAliases.id, payload.defaultSendAsAliasId),
          ),
        )
        // Held until commit, so a concurrent removal cannot leave a dangling default.
        .for('share');
      if (!alias) {
        throw new ServerError('not_found', 'Alias not found', {
          aliasId: payload.defaultSendAsAliasId,
        });
      }
    }
    const next = {
      displayName:
        payload.displayName !== undefined
          ? payload.displayName
          : (current?.displayName ?? DEFAULT_PREFERENCE.displayName),
      color:
        payload.color !== undefined
          ? (payload.color?.toLowerCase() ?? null)
          : (current?.color ?? DEFAULT_PREFERENCE.color),
      sortOrder: payload.sortOrder ?? current?.sortOrder ?? DEFAULT_PREFERENCE.sortOrder,
      includeInUnified:
        payload.includeInUnified ??
        current?.includeInUnified ??
        DEFAULT_PREFERENCE.includeInUnified,
      defaultSendAsAliasId:
        payload.defaultSendAsAliasId !== undefined
          ? payload.defaultSendAsAliasId
          : (current?.defaultSendAsAliasId ?? DEFAULT_PREFERENCE.defaultSendAsAliasId),
    };
    const unchanged =
      current &&
      current.displayName === next.displayName &&
      current.color === next.color &&
      current.sortOrder === next.sortOrder &&
      current.includeInUnified === next.includeInUnified &&
      current.defaultSendAsAliasId === next.defaultSendAsAliasId;
    if (unchanged) return toMailboxPreference(payload.mailboxId, ctx.userId, current);
    const revision = (current?.revision ?? 0) + 1;
    const [row] = await tx
      .insert(mailboxPreferences)
      .values(
        organizationScope(ctx.organizationId).values({
          userId: ctx.userId,
          mailboxId: payload.mailboxId,
          ...next,
          revision,
        }),
      )
      .onConflictDoUpdate({
        target: [mailboxPreferences.userId, mailboxPreferences.mailboxId],
        set: { ...next, revision, updatedAt: sql`now()` },
      })
      .returning();
    const preference = toMailboxPreference(payload.mailboxId, ctx.userId, row);
    ctx.recordChange({
      scopeType: 'user',
      scopeId: ctx.userId,
      entity: ENTITY.mailboxPreference,
      entityId: payload.mailboxId,
      op: 'upsert',
      revision,
      data: preference,
    });
    return preference;
  },
});

export const mailCommands = [updateMailboxPreference, ...viewCommands] as const;

/** The commands with view writes into another workspace's feed signalled through `notify`. */
export function createMailCommands(notify: () => ViewsNotify | undefined) {
  return [updateMailboxPreference, ...createViewCommands(notify)] as const;
}
