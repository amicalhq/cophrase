// SPDX-License-Identifier: AGPL-3.0-only

// What removing a send-as alias or a signature does to rows that point at it. Drafts reference
// both with `on delete set null`, and `mailbox_preferences.default_send_as_alias_id` has no
// foreign key, so a removal first detaches them here: clients see a new revision of every row it
// touches instead of a silently changed one.
//
// A draft that is queued or sending is never detached: its From or signature would change after
// the user pressed Send. Callers refuse the removal (commands) or keep the row (the identity
// refresh keeps a vanished provider alias as unverified until no such draft points at it).
import { organizationScope } from '@cophrase/db';
import type { NewChange, Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { inArray, sql } from 'drizzle-orm';
import { draftFeedRows } from '../entities.ts';
import { ENTITY, toMailboxPreference, toSendAsAlias } from '../mappers.ts';
import { drafts, mailboxPreferences, sendAsAliases } from '../schema.ts';

/** Records one change (a command's `recordChange`, or a job's `ChangeBuffer.push`). */
export type RecordChange = (change: Omit<NewChange, 'actor' | 'commandId'>) => void;

/** Draft states whose From and signature are fixed: the send is under way or due. */
const SENDING_STATES = ['queued', 'sending'] as const;

type Column = 'alias' | 'signature';

const columnOf = (column: Column) => (column === 'alias' ? drafts.aliasId : drafts.signatureId);

/** `column in (ids)` for either reference column. */
const usesAny = (column: Column, ids: readonly string[]) =>
  sql`${columnOf(column)} in (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`;

/** Ids among `ids` that a queued or sending draft of the organization still uses. */
export async function idsInSendingDrafts<T extends Id<'sas'> | Id<'sig'>>(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  column: Column,
  ids: readonly T[],
): Promise<Set<T>> {
  if (ids.length === 0) return new Set();
  const target = columnOf(column);
  const rows = await tx
    .selectDistinct({ id: target })
    .from(drafts)
    .where(
      organizationScope(organizationId).where(
        drafts,
        usesAny(column, ids),
        inArray(drafts.state, [...SENDING_STATES]),
      ),
    );
  return new Set(rows.map((row) => row.id as T));
}

/**
 * Clears `ids` from every draft that uses them (callers checked none is queued or sending) and
 * records the drafts' new revisions. Discarded drafts are cleared without a change (they left
 * the feed).
 */
export async function detachDrafts(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  column: Column,
  ids: readonly (Id<'sas'> | Id<'sig'>)[],
  record: RecordChange,
): Promise<void> {
  if (ids.length === 0) return;
  const updated = await tx
    .update(drafts)
    .set({
      ...(column === 'alias' ? { aliasId: null } : { signatureId: null }),
      revision: sql`${drafts.revision} + 1`,
      // The sender or signature changed, so a pushed draft pushes again. A draft whose provider
      // content has not loaded stays that way: it has no text of ours to push over the provider's.
      pushedRevision: sql`case when ${drafts.providerDraftId} is not null
        and ${drafts.pushedAt} is null and ${drafts.pushedRevision} = ${drafts.revision}
        then ${drafts.revision} + 1 else ${drafts.pushedRevision} end`,
      updatedAt: sql`now()`,
    })
    .where(organizationScope(organizationId).where(drafts, usesAny(column, ids)))
    .returning();
  const visible = updated.filter((row) => row.discardedAt === null);
  for (const draft of await draftFeedRows(tx, organizationId, visible)) {
    record({
      scopeType: 'user',
      scopeId: draft.userId,
      entity: ENTITY.draft,
      entityId: draft.id,
      op: 'upsert',
      revision: draft.revision,
      data: draft,
    });
  }
}

/** Clears removed signatures as any alias's default and records the aliases' new revisions. */
export async function clearDefaultSignature(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  signatureIds: readonly Id<'sig'>[],
  record: RecordChange,
): Promise<void> {
  if (signatureIds.length === 0) return;
  const updated = await tx
    .update(sendAsAliases)
    .set({
      defaultSignatureId: null,
      revision: sql`${sendAsAliases.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      organizationScope(organizationId).where(
        sendAsAliases,
        inArray(sendAsAliases.defaultSignatureId, [...signatureIds]),
      ),
    )
    .returning();
  for (const row of updated) {
    record({
      scopeType: 'mailbox',
      scopeId: row.mailboxId,
      entity: ENTITY.sendAsAlias,
      entityId: row.id,
      op: 'upsert',
      revision: row.revision,
      data: toSendAsAlias(row),
    });
  }
}

/** Clears removed aliases as any user's mailbox default and records the new preferences. */
export async function clearDefaultAlias(
  tx: Transaction,
  organizationId: ScopeOrganizationId,
  aliasIds: readonly Id<'sas'>[],
  record: RecordChange,
): Promise<void> {
  if (aliasIds.length === 0) return;
  const updated = await tx
    .update(mailboxPreferences)
    .set({
      defaultSendAsAliasId: null,
      revision: sql`${mailboxPreferences.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      organizationScope(organizationId).where(
        mailboxPreferences,
        inArray(mailboxPreferences.defaultSendAsAliasId, [...aliasIds]),
      ),
    )
    .returning();
  for (const row of updated) {
    record({
      scopeType: 'user',
      scopeId: row.userId,
      entity: ENTITY.mailboxPreference,
      entityId: row.mailboxId,
      op: 'upsert',
      revision: row.revision,
      data: toMailboxPreference(row.mailboxId, row.userId, row),
    });
  }
}
