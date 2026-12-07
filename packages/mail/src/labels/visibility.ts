// SPDX-License-Identifier: AGPL-3.0-only

// Who sees an app label. Provider labels and organization-owned app labels are visible to every
// reader of the mail; a user-owned app label only to its owner. The write side keeps private
// labels on their owner's own mailboxes (src/triage/run.ts, privacy invariant), so another
// user who can read a thread never finds one in its shared summary; the read paths also hide
// them (thread lists, search, thread detail), so a label put there by any other path still does
// not leak.
import { organizationScope } from '@cophrase/db';
import type { ThreadSummary } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { RequestContext } from '@cophrase/server';
import type { Id } from '@cophrase/ids';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { labelMirrors, labels } from '../schema.ts';

/**
 * Of `ids`, the labels the caller must not see: other users' private app labels, and the provider
 * labels mirroring them (`AI/<name>` on a delegated mailbox).
 */
export async function hiddenLabelIds(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  db: Executor,
  ids: readonly Id<'lbl'>[],
): Promise<Set<Id<'lbl'>>> {
  if (ids.length === 0) return new Set();
  const unique = [...new Set(ids)];
  const othersPrivate = and(
    eq(labels.source, 'app'),
    eq(labels.ownerType, 'user'),
    ne(labels.ownerId, ctx.userId),
  );
  const direct = await db
    .select({ id: labels.id })
    .from(labels)
    .where(
      organizationScope(ctx.organizationId).where(
        labels,
        inArray(labels.id, unique),
        othersPrivate,
      ),
    );
  const mirrored = await db
    .select({ id: labelMirrors.providerLabelId })
    .from(labelMirrors)
    .innerJoin(
      labels,
      organizationScope(ctx.organizationId).where(labels, eq(labels.id, labelMirrors.labelId)),
    )
    .where(
      organizationScope(ctx.organizationId).where(
        labelMirrors,
        inArray(labelMirrors.providerLabelId, unique),
        othersPrivate,
      ),
    );
  return new Set([
    ...direct.map((row) => row.id),
    ...mirrored.flatMap((row) => (row.id ? [row.id] : [])),
  ]);
}

/** Removes labels hidden from the caller (`hiddenLabelIds`) from `summaries`' label ids. */
export async function hidePrivateAppLabels<T extends Pick<ThreadSummary, 'labelIds'>>(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  db: Executor,
  summaries: readonly T[],
): Promise<T[]> {
  const hidden = await hiddenLabelIds(
    ctx,
    db,
    summaries.flatMap((summary) => summary.labelIds),
  );
  if (hidden.size === 0) return [...summaries];
  return summaries.map((summary) => ({
    ...summary,
    labelIds: summary.labelIds.filter((id) => !hidden.has(id)),
  }));
}
