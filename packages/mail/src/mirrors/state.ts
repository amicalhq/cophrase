// SPDX-License-Identifier: AGPL-3.0-only

// What the rest of mail reads about label mirrors: the mirror's provider label name, the
// per-mailbox summaries shown on an app label (`Label.mirrors`), and the mirror targets a triage
// run stages provider writes for.
import type { LabelMirror } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { labelMirrors, labels } from '../schema.ts';

/** `error_code` of a pending mirror whose `labels.create` was sent (see job.ts). */
export const CREATE_STARTED_CODE = 'create_started';

/** The parent of every mirror label in Gmail. */
export const MIRROR_PARENT = 'AI';

/** The Gmail label an app label is mirrored to: `AI/<label name>`. */
export function mirrorLabelName(appLabelName: string): string {
  return `${MIRROR_PARENT}/${appLabelName}`;
}

/** Mirror statuses (`label_mirrors.status`). */
export type MirrorStatus = LabelMirror['status'];

/**
 * Per app label: its mirrors (mailbox, status, safe error code), for labels with
 * `sync_to_provider` on. Labels without it map to nothing (`Label.mirrors` is empty).
 */
export async function loadMirrorSummaries(
  db: Executor,
  labelIds: readonly Id<'lbl'>[],
): Promise<Map<Id<'lbl'>, LabelMirror[]>> {
  const result = new Map<Id<'lbl'>, LabelMirror[]>();
  if (labelIds.length === 0) return result;
  const rows = await db
    .select({
      labelId: labelMirrors.labelId,
      mailboxId: labelMirrors.mailboxId,
      status: labelMirrors.status,
      errorCode: labelMirrors.errorCode,
    })
    .from(labelMirrors)
    .innerJoin(labels, eq(labels.id, labelMirrors.labelId))
    .where(
      and(inArray(labelMirrors.labelId, [...new Set(labelIds)]), eq(labels.syncToProvider, true)),
    )
    .orderBy(asc(labelMirrors.labelId), asc(labelMirrors.mailboxId));
  for (const row of rows) {
    const list = result.get(row.labelId) ?? [];
    list.push({
      mailboxId: row.mailboxId,
      status: row.status as MirrorStatus,
      // `create_started` is the job's own bookkeeping, not an error; a pending mirror may say
      // why it waits (`no_write_access`).
      errorCode:
        row.errorCode === CREATE_STARTED_CODE || row.status === 'active' ? null : row.errorCode,
    });
    result.set(row.labelId, list);
  }
  return result;
}

/** A provider label that some mirror writes to, and whether that mirror writes now. */
export interface MirrorTarget {
  appLabelId: Id<'lbl'>;
  mailboxId: Id<'mbx'>;
  providerLabelId: Id<'lbl'>;
  /** The app label has `sync_to_provider` on and the mirror is `active`. */
  active: boolean;
}

/** Every mirror with a provider label on `mailboxIds`, active or not. */
export async function loadMirrorTargets(
  db: Executor,
  mailboxIds: readonly Id<'mbx'>[],
): Promise<MirrorTarget[]> {
  if (mailboxIds.length === 0) return [];
  const rows = await db
    .select({
      appLabelId: labelMirrors.labelId,
      mailboxId: labelMirrors.mailboxId,
      providerLabelId: labelMirrors.providerLabelId,
      status: labelMirrors.status,
      syncToProvider: labels.syncToProvider,
    })
    .from(labelMirrors)
    .innerJoin(labels, eq(labels.id, labelMirrors.labelId))
    .where(
      and(
        inArray(labelMirrors.mailboxId, [...mailboxIds]),
        isNotNull(labelMirrors.providerLabelId),
      ),
    );
  return rows.map((row) => ({
    appLabelId: row.appLabelId,
    mailboxId: row.mailboxId,
    providerLabelId: row.providerLabelId!,
    active: row.syncToProvider && row.status === 'active',
  }));
}
