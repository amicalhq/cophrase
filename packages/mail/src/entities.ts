// SPDX-License-Identifier: AGPL-3.0-only

// Snapshot readers for the mail feed entities. The server has already checked that the
// requested scope is one of the caller's; each reader answers only its own scope type.
import { organizationScope } from '@cophrase/db';
import { hiddenLabelIds, hidePrivateAppLabels } from './labels/visibility.ts';
import { loadMirrorSummaries } from './mirrors/state.ts';
import {
  Draft,
  Label,
  Mailbox,
  MailboxPreference,
  SendAsAlias,
  SenderPreference,
  Signature,
  Template,
  ThreadState,
  ThreadSummary,
  View,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineEntity, type SnapshotPage } from '@cophrase/server';
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { accessibleMailboxes } from './access.ts';
import { avatarEntity } from './avatars/map.ts';
import {
  ENTITY,
  toDraft,
  toLabel,
  toMailbox,
  toMailboxPreference,
  toSendAsAlias,
  toSenderPreference,
  toSignature,
  toTemplate,
  toThreadState,
  toThreadSummary,
  toView,
  type DraftAttachmentRow,
  type DraftRow,
} from './mappers.ts';
import { mailboxSyncState } from './repository.ts';
import { presetViews } from './views/presets.ts';
import {
  draftAttachments,
  drafts,
  labels,
  mailboxes,
  mailboxPreferences,
  sendAsAliases,
  senderPreferences,
  signatures,
  templates,
  threadStates,
  threads,
  views,
} from './schema.ts';
import { rowsOf } from './threads.ts';
import { delegatedMailboxIds } from './access-hooks.ts';

const EMPTY: SnapshotPage = { rows: [], hasMore: false };

/** One snapshot page; a row whose `data` is undefined is left out (hidden from the caller). */
function page<T extends { id: string; revision: number }>(
  rows: T[],
  limit: number,
  data: (row: T) => unknown,
): SnapshotPage {
  const hasMore = rows.length > limit;
  const kept = hasMore ? rows.slice(0, limit) : rows;
  return {
    rows: kept.flatMap((row) => {
      const value = data(row);
      return value === undefined ? [] : [{ entityId: row.id, revision: row.revision, data: value }];
    }),
    ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
    hasMore,
  };
}

export const mailboxEntity = defineEntity({
  name: ENTITY.mailbox,
  schema: Mailbox,
  async read(ctx, scope, cursor, _limit, tx) {
    if (scope.type !== 'mailbox' || cursor) return EMPTY;
    const [row] = await tx
      .select()
      .from(mailboxes)
      .where(
        organizationScope(ctx.organizationId).where(
          mailboxes,
          eq(mailboxes.id, scope.id as Id<'mbx'>),
        ),
      );
    if (!row) return EMPTY;
    const state = await mailboxSyncState(tx, { id: row.id, organizationId: ctx.organizationId });
    return {
      rows: [{ entityId: row.id, revision: row.revision, data: toMailbox(row, state) }],
      hasMore: false,
    };
  },
});

export const labelEntity = defineEntity({
  name: ENTITY.label,
  schema: Label,
  async read(ctx, scope, cursor, limit, tx) {
    // Provider labels in their mailbox's scope; app labels in their owner's: a user's private
    // labels in `user:<id>` (only that user's own), the organization's shared ones in its scope.
    const own = scope.type === 'user' && scope.id === ctx.userId;
    const shared = scope.type === 'organization' && scope.id === ctx.organizationId;
    if (scope.type !== 'mailbox' && !own && !shared) return EMPTY;
    const rows = await tx
      .select()
      .from(labels)
      .where(
        organizationScope(ctx.organizationId).where(
          labels,
          scope.type === 'mailbox'
            ? eq(labels.mailboxId, scope.id as Id<'mbx'>)
            : and(
                eq(labels.source, 'app'),
                isNull(labels.mailboxId),
                eq(labels.ownerType, own ? 'user' : 'organization'),
                eq(labels.ownerId, own ? ctx.userId : ctx.organizationId),
              ),
          cursor ? gt(labels.id, cursor as Id<'lbl'>) : undefined,
        ),
      )
      .orderBy(asc(labels.id))
      .limit(limit + 1);
    const mirrors =
      scope.type === 'mailbox'
        ? new Map<Id<'lbl'>, Label['mirrors']>()
        : await loadMirrorSummaries(
            tx,
            rows.filter((row) => row.syncToProvider).map((row) => row.id),
          );
    // A delegated mailbox's mirrors of its owner's private labels stay the owner's.
    const hidden =
      scope.type === 'mailbox'
        ? await hiddenLabelIds(
            ctx,
            tx,
            rows.map((row) => row.id),
          )
        : new Set<Id<'lbl'>>();
    return page(rows, limit, (row) =>
      hidden.has(row.id) ? undefined : toLabel(row, mirrors.get(row.id)),
    );
  },
  async redact(ctx, data, db) {
    const rows = data as Label[];
    const hidden = await hiddenLabelIds(
      ctx,
      db,
      rows.map((row) => row.id),
    );
    return rows.map((row) => (hidden.has(row.id) ? undefined : row));
  },
});

export const threadEntity = defineEntity({
  name: ENTITY.thread,
  schema: ThreadSummary,
  async read(ctx, scope, cursor, limit, tx) {
    // A mailbox's threads, or the one thread granted to the caller.
    if (scope.type !== 'mailbox' && scope.type !== 'thread') return EMPTY;
    const rows = await tx
      .select()
      .from(threads)
      .where(
        organizationScope(ctx.organizationId).where(
          threads,
          scope.type === 'mailbox'
            ? eq(threads.mailboxId, scope.id as Id<'mbx'>)
            : eq(threads.id, scope.id as Id<'thr'>),
          cursor ? gt(threads.id, cursor as Id<'thr'>) : undefined,
        ),
      )
      .orderBy(asc(threads.id))
      .limit(limit + 1);
    // Another user's private app labels never reach this caller (src/labels/visibility.ts).
    const visible = await hidePrivateAppLabels(ctx, tx, rows.map(toThreadSummary));
    const byId = new Map(visible.map((summary) => [summary.id, summary]));
    return page(rows, limit, (row) => byId.get(row.id));
  },
  async redact(ctx, data, db) {
    return hidePrivateAppLabels(ctx, db, data as ThreadSummary[]);
  },
  // A thread is in a window when its list position is: its last message, or a later wake-up
  // (`sortAt`, never earlier than `lastMessageAt`).
  inWindow: (data, since) =>
    (data as ThreadSummary[]).map((thread) => Date.parse(thread.sortAt) >= since.getTime()),
});

/** One row per readable mailbox; defaults (revision 0) where the user never set any. */
export const mailboxPreferenceEntity = defineEntity({
  name: ENTITY.mailboxPreference,
  schema: MailboxPreference,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return EMPTY;
    const readable = (await accessibleMailboxes(ctx, tx, { includeRemoving: true, right: 'read' }))
      .map((mailbox) => mailbox.id)
      .filter((id) => !cursor || id > cursor);
    const ids = readable.slice(0, limit + 1);
    const stored =
      ids.length === 0
        ? []
        : await tx
            .select()
            .from(mailboxPreferences)
            .where(
              organizationScope(ctx).where(
                mailboxPreferences,
                and(
                  eq(mailboxPreferences.userId, ctx.userId),
                  inArray(mailboxPreferences.mailboxId, ids),
                ),
              ),
            );
    const byMailbox = new Map(stored.map((row) => [row.mailboxId, row]));
    return page(
      ids.map((id) => ({ id, revision: byMailbox.get(id)?.revision ?? 0 })),
      limit,
      (row) => toMailboxPreference(row.id, ctx.userId, byMailbox.get(row.id)),
    );
  },
});

/** The caller's thread states (snooze, done, screening, hold); entity id is the thread id. */
export const threadStateEntity = defineEntity({
  name: ENTITY.threadState,
  schema: ThreadState,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return EMPTY;
    const rows = await tx
      .select()
      .from(threadStates)
      .where(
        organizationScope(ctx.organizationId).where(
          threadStates,
          eq(threadStates.userId, ctx.userId),
          cursor ? gt(threadStates.threadId, cursor as Id<'thr'>) : undefined,
        ),
      )
      .orderBy(asc(threadStates.threadId))
      .limit(limit + 1);
    return page(
      rows.map((row) => ({ ...row, id: row.threadId })),
      limit,
      toThreadState,
    );
  },
});

/**
 * The caller's views, built-in presets included: presets the user never changed have no row
 * and are served from their derived ids (revision 0), merged in id order.
 */
export const viewEntity = defineEntity({
  name: ENTITY.view,
  schema: View,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return EMPTY;
    const rows = await tx
      .select()
      .from(views)
      .where(
        organizationScope(ctx.organizationId).where(
          views,
          eq(views.userId, ctx.userId),
          cursor ? gt(views.id, cursor as Id<'vw'>) : undefined,
        ),
      )
      .orderBy(asc(views.id))
      .limit(limit + 1);
    const presets = presetViews(ctx.userId);
    const storedPresets = new Set(
      (
        await tx
          .select({ id: views.id })
          .from(views)
          .where(
            organizationScope(ctx).where(
              views,
              and(
                eq(views.userId, ctx.userId),
                inArray(
                  views.id,
                  presets.map((view) => view.id),
                ),
              ),
            ),
          )
      ).map((row) => row.id),
    );
    const virtual = presets.filter(
      (view) => !storedPresets.has(view.id) && (!cursor || view.id > cursor),
    );
    const merged = [...rows.map(toView), ...virtual].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    return page(merged, limit, (view) => view);
  },
});

/** The caller's sender preferences (screener, VIP, remote images). */
export const senderPreferenceEntity = defineEntity({
  name: ENTITY.senderPreference,
  schema: SenderPreference,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return EMPTY;
    const rows = await tx
      .select()
      .from(senderPreferences)
      .where(
        organizationScope(ctx.organizationId).where(
          senderPreferences,
          eq(senderPreferences.userId, ctx.userId),
          cursor ? gt(senderPreferences.id, cursor as Id<'spr'>) : undefined,
        ),
      )
      .orderBy(asc(senderPreferences.id))
      .limit(limit + 1);
    return page(rows, limit, toSenderPreference);
  },
});

// ---------------------------------------------------------------------------------------------
// Compose.

/**
 * Draft rows as `draft` feed rows: their attachments in order and the local thread each
 * parent resolves to now (by provider identity; null while the parent is not synced).
 * Commands that change drafts record changes with these shapes too.
 */
export async function draftFeedRows(
  db: Executor,
  organizationId: ScopeOrganizationId,
  rows: readonly DraftRow[],
): Promise<Draft[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const attachments = await db
    .select()
    .from(draftAttachments)
    .where(
      organizationScope(organizationId).where(
        draftAttachments,
        inArray(draftAttachments.draftId, ids),
      ),
    );
  const byDraft = new Map<Id<'drf'>, DraftAttachmentRow[]>();
  for (const attachment of attachments) {
    const list = byDraft.get(attachment.draftId) ?? [];
    list.push(attachment);
    byDraft.set(attachment.draftId, list);
  }
  const parents = rows.filter((row) => row.parentMailboxId && row.parentProviderMessageId);
  const threadOf = new Map<string, Id<'thr'>>();
  if (parents.length > 0) {
    const result = await db.execute(sql`
      select m.mailbox_id as "mailboxId", m.provider_message_id as "providerMessageId",
        m.thread_id as "threadId"
      from mail.messages m
      where m.organization_id = ${organizationId} and m.thread_id is not null
        and (m.mailbox_id, m.provider_message_id) in (${sql.join(
          parents.map((row) => sql`(${row.parentMailboxId}, ${row.parentProviderMessageId})`),
          sql`, `,
        )})`);
    for (const row of rowsOf<{ mailboxId: string; providerMessageId: string; threadId: Id<'thr'> }>(
      result,
    )) {
      threadOf.set(`${row.mailboxId}\u0000${row.providerMessageId}`, row.threadId);
    }
  }
  return rows.map((row) =>
    toDraft(
      row,
      byDraft.get(row.id) ?? [],
      threadOf.get(`${row.parentMailboxId}\u0000${row.parentProviderMessageId}`) ?? null,
    ),
  );
}

/** The caller's drafts (every state; discarded ones are gone from the feed). */
export const draftEntity = defineEntity({
  name: ENTITY.draft,
  schema: Draft,
  async read(ctx, scope, cursor, limit, tx) {
    // The caller's own drafts in their `user` scope; a delegated mailbox's reply drafts in that
    // mailbox's scope, which only its readers get.
    const own = scope.type === 'user' && scope.id === ctx.userId;
    const delegated =
      scope.type === 'mailbox' &&
      (await delegatedMailboxIds(tx, ctx.organizationId, [scope.id as Id<'mbx'>])).has(
        scope.id as Id<'mbx'>,
      );
    // A thread granted out of a mailbox: its reply drafts.
    const [grantedThread] =
      scope.type === 'thread'
        ? await tx
            .select({ mailboxId: threads.mailboxId, providerThreadId: threads.providerThreadId })
            .from(threads)
            .where(
              organizationScope(ctx.organizationId).where(
                threads,
                eq(threads.id, scope.id as Id<'thr'>),
              ),
            )
        : [];
    if (!own && !delegated && !grantedThread) return EMPTY;
    const rows = await tx
      .select()
      .from(drafts)
      .where(
        organizationScope(ctx.organizationId).where(
          drafts,
          own
            ? eq(drafts.userId, ctx.userId)
            : grantedThread
              ? and(
                  eq(drafts.mailboxId, grantedThread.mailboxId),
                  eq(drafts.parentProviderThreadId, grantedThread.providerThreadId),
                  // Replies only, as a thread grant covers.
                  inArray(drafts.kind, ['reply', 'reply_all']),
                )
              : and(
                  eq(drafts.mailboxId, scope.id as Id<'mbx'>),
                  isNotNull(drafts.parentProviderThreadId),
                ),
          isNull(drafts.discardedAt),
          cursor ? gt(drafts.id, cursor as Id<'drf'>) : undefined,
        ),
      )
      .orderBy(asc(drafts.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    const feed = await draftFeedRows(tx, ctx.organizationId, kept);
    return {
      rows: feed.map((draft) => ({ entityId: draft.id, revision: draft.revision, data: draft })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

/** The caller's signatures (their own and those imported from their aliases). */
export const signatureEntity = defineEntity({
  name: ENTITY.signature,
  schema: Signature,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return EMPTY;
    const rows = await tx
      .select()
      .from(signatures)
      .where(
        organizationScope(ctx.organizationId).where(
          signatures,
          eq(signatures.userId, ctx.userId),
          cursor ? gt(signatures.id, cursor as Id<'sig'>) : undefined,
        ),
      )
      .orderBy(asc(signatures.id))
      .limit(limit + 1);
    return page(rows, limit, toSignature);
  },
});

/**
 * Templates: scope `user` serves the caller's private templates; scope `organization` the
 * templates shared with the workspace (anyone's). A visibility change moves a template between
 * the two scopes (a delete in one, an upsert in the other).
 */
export const templateEntity = defineEntity({
  name: ENTITY.template,
  schema: Template,
  async read(ctx, scope, cursor, limit, tx) {
    const own = scope.type === 'user' && scope.id === ctx.userId;
    const shared = scope.type === 'organization' && scope.id === ctx.organizationId;
    if (!own && !shared) return EMPTY;
    const rows = await tx
      .select()
      .from(templates)
      .where(
        organizationScope(ctx.organizationId).where(
          templates,
          own
            ? and(eq(templates.userId, ctx.userId), ne(templates.visibility, 'organization'))
            : eq(templates.visibility, 'organization'),
          cursor ? gt(templates.id, cursor as Id<'tpl'>) : undefined,
        ),
      )
      .orderBy(asc(templates.id))
      .limit(limit + 1);
    return page(rows, limit, toTemplate);
  },
});

/** A mailbox's send-as identities (scope `mailbox`; access is checked by the server). */
export const sendAsAliasEntity = defineEntity({
  name: ENTITY.sendAsAlias,
  schema: SendAsAlias,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'mailbox') return EMPTY;
    const rows = await tx
      .select()
      .from(sendAsAliases)
      .where(
        organizationScope(ctx.organizationId).where(
          sendAsAliases,
          eq(sendAsAliases.mailboxId, scope.id as Id<'mbx'>),
          cursor ? gt(sendAsAliases.id, cursor as Id<'sas'>) : undefined,
        ),
      )
      .orderBy(asc(sendAsAliases.id))
      .limit(limit + 1);
    return page(rows, limit, toSendAsAlias);
  },
});

export const mailEntities = [
  mailboxEntity,
  mailboxPreferenceEntity,
  labelEntity,
  threadEntity,
  threadStateEntity,
  viewEntity,
  senderPreferenceEntity,
  draftEntity,
  signatureEntity,
  templateEntity,
  sendAsAliasEntity,
  avatarEntity,
] as const;
