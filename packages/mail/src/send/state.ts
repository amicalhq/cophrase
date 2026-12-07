// SPDX-License-Identifier: AGPL-3.0-only

// Draft rows as the send pipeline reads and writes them: the feed change every state change
// records, and the send job's scheduling.
import { trustedScope } from '@cophrase/db';
import type { Draft } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { CommandChange } from '@cophrase/server';
import type { ChangeBuffer } from '../change-buffer.ts';
import { draftFeedRows } from '../entities.ts';
import { ENTITY } from '../mappers.ts';
import type { DraftRow } from '../quote/load.ts';
import { ensureMailboxJobTx, SEND_JOB } from '../sync/schedule.ts';

/** Change-log actor for the send job's writes. */
import { draftMirrors } from '../drafts/rows.ts';

export const SEND_ACTOR = 'system:mail-send';

/** The draft's feed change (an upsert of its `draft` row). */
export async function draftChange(tx: Transaction, row: DraftRow): Promise<CommandChange> {
  const [data] = await draftFeedRows(tx, trustedScope(row.organizationId), [row]);
  return {
    scopeType: 'user',
    scopeId: row.userId,
    entity: ENTITY.draft,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: data satisfies Draft | undefined,
  };
}

/** Records the draft's change in a job's own change buffer. */
export async function pushDraft(tx: Transaction, changes: ChangeBuffer, row: DraftRow) {
  const change = await draftChange(tx, row);
  changes.push(change);
  for (const copy of await draftMirrors(tx, row, change)) changes.push(copy);
}

/** Makes sure the mailbox's send job runs no later than `runAt`. */
export function ensureSendJobTx(
  tx: Transaction,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  runAt: Date,
  options: { exceptJobId?: Id<'job'> } = {},
): Promise<void> {
  return ensureMailboxJobTx(tx, SEND_JOB, mailbox, { runAt, besideRunning: true, ...options });
}
