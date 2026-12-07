// SPDX-License-Identifier: AGPL-3.0-only

// `mail.label.update` and label mirrors: turning `syncToProvider` on, off, and renaming a
// mirrored label. All inside the command's transaction; provider calls happen in the mirror job
// (`mail.label_mirror:<mailboxId>`, src/mirrors/job.ts).
//
// - On: one `label_mirrors` row per Gmail mailbox of the label's owner that may carry the label
//   (`mayCarryAppLabel`); folder providers (Graph, IMAP) get none. A new row starts `pending`; an
//   existing one (turned on again) goes back to `pending` keeping its provider label, so the job
//   adopts the label it created before. Each mailbox's job is queued.
// - Off: the rows stay (they remember the provider label for a later "on"); the job removes the
//   mirror label from the mailbox's messages in batches. The provider label itself is left in
//   Gmail (decision: no label deletes; nothing in the adapter deletes labels).
// - Rename while on: rows with a provider label go back to `pending`, and the job renames the
//   provider label to `AI/<new name>`.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { ScopeOrganizationId, Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, ne, sql } from 'drizzle-orm';
import { mayCarryAppLabel } from '../labels/carry.ts';
import { labelMirrors, labels, mailboxes } from '../schema.ts';
import { ensureMailboxJobTx } from '../sync/schedule.ts';
import { LABEL_MIRROR_JOB } from './kinds.ts';

type LabelRow = typeof labels.$inferSelect;

/** A running job may already have read the mirrors: queue the next run beside it. */
const BESIDE_RUNNING = { besideRunning: true } as const;

/** Clears a mirror's error, but keeps the marker of a create whose answer may be lost. */
const KEEP_CREATE_STARTED = sql`case when ${labelMirrors.errorCode} = 'create_started' then ${labelMirrors.errorCode} else null end`;

/**
 * A newly linked mailbox gets a `pending` mirror of each of its owner's mirrored app labels it may
 * carry (Gmail only), in the link transaction; the scheduler starts the job once it syncs.
 */
export async function createMirrorsForMailbox(
  tx: Transaction,
  mailbox: {
    id: Id<'mbx'>;
    /** The workspace the mailbox is being linked in. */
    organizationId: ScopeOrganizationId;
    provider: string;
    ownerType: 'user' | 'organization';
    ownerUserId: string | null;
  },
): Promise<void> {
  if (mailbox.provider !== 'gmail' || mailbox.ownerType !== 'user' || !mailbox.ownerUserId) return;
  const rows = await tx
    .select({ id: labels.id, ownerType: labels.ownerType, ownerId: labels.ownerId })
    .from(labels)
    .where(
      organizationScope(mailbox.organizationId).where(
        labels,
        eq(labels.source, 'app'),
        eq(labels.syncToProvider, true),
        eq(labels.ownerType, 'user'),
        eq(labels.ownerId, mailbox.ownerUserId),
      ),
    );
  const carried = rows.filter((row) => mayCarryAppLabel(row, mailbox));
  if (carried.length === 0) return;
  await tx
    .insert(labelMirrors)
    .values(
      organizationScope(mailbox.organizationId).rows(
        carried.map((row) => ({
          labelId: row.id,
          mailboxId: mailbox.id,
          status: 'pending' as const,
        })),
      ),
    )
    .onConflictDoNothing();
}

/** The owner's mailboxes a mirror of `label` belongs on: Gmail, not being removed, may carry it. */
export async function mirrorMailboxes(
  tx: Transaction,
  label: Pick<LabelRow, 'organizationId' | 'ownerType' | 'ownerId'>,
): Promise<{ id: Id<'mbx'>; organizationId: Id<'org'> }[]> {
  if (label.ownerType !== 'user') return [];
  // The label's own workspace: a label update (the caller's command, scoped to their workspace)
  // or the label just read for it.
  const scope = organizationScope(trustedScope(label.organizationId));
  const rows = await tx
    .select({
      id: mailboxes.id,
      organizationId: mailboxes.organizationId,
      ownerType: mailboxes.ownerType,
      ownerUserId: mailboxes.ownerUserId,
    })
    .from(mailboxes)
    .where(
      scope.where(
        mailboxes,
        eq(mailboxes.provider, 'gmail'),
        ne(mailboxes.status, 'removing'),
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, label.ownerId as Id<'usr'>),
      ),
    );
  return rows
    .filter((row) => mayCarryAppLabel(label, row))
    .map((row) => ({ id: row.id, organizationId: row.organizationId }));
}

/**
 * Applies a label update's mirror side, after the label row was updated (`next`) from
 * `previous`, queueing the mirror job of every mailbox whose mirror has work.
 */
export async function applyMirrorChange(
  tx: Transaction,
  previous: LabelRow,
  next: LabelRow,
): Promise<void> {
  const turnedOn = next.syncToProvider && !previous.syncToProvider;
  const turnedOff = !next.syncToProvider && previous.syncToProvider;
  const renamed = next.syncToProvider && previous.syncToProvider && next.name !== previous.name;
  // The label the caller's command just updated, in its workspace.
  const scope = organizationScope(trustedScope(next.organizationId));
  if (turnedOn) {
    const boxes = await mirrorMailboxes(tx, next);
    if (boxes.length > 0) {
      await tx
        .insert(labelMirrors)
        .values(
          scope.rows(
            boxes.map((box) => ({
              labelId: next.id,
              mailboxId: box.id,
              status: 'pending' as const,
            })),
          ),
        )
        .onConflictDoUpdate({
          target: [labelMirrors.labelId, labelMirrors.mailboxId],
          set: { status: 'pending', errorCode: KEEP_CREATE_STARTED, updatedAt: sql`now()` },
        });
    }
    for (const box of boxes) await ensureMailboxJobTx(tx, LABEL_MIRROR_JOB, box, BESIDE_RUNNING);
    return;
  }
  if (turnedOff) {
    const rows = await tx
      .select({ mailboxId: labelMirrors.mailboxId })
      .from(labelMirrors)
      .where(scope.where(labelMirrors, eq(labelMirrors.labelId, next.id)));
    for (const row of rows) {
      await ensureMailboxJobTx(
        tx,
        LABEL_MIRROR_JOB,
        {
          id: row.mailboxId,
          organizationId: next.organizationId,
        },
        BESIDE_RUNNING,
      );
    }
    return;
  }
  if (renamed) {
    const rows = await tx
      .update(labelMirrors)
      .set({ status: 'pending', errorCode: KEEP_CREATE_STARTED, updatedAt: sql`now()` })
      // Every mirror: an `error` one (say `name_taken`) tries again under the new name.
      .where(scope.where(labelMirrors, eq(labelMirrors.labelId, next.id)))
      .returning({ mailboxId: labelMirrors.mailboxId });
    for (const row of rows) {
      await ensureMailboxJobTx(
        tx,
        LABEL_MIRROR_JOB,
        {
          id: row.mailboxId,
          organizationId: next.organizationId,
        },
        BESIDE_RUNNING,
      );
    }
  }
}
