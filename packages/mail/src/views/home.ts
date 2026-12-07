// SPDX-License-Identifier: AGPL-3.0-only

// Views live in the person's home workspace and name mailboxes of any of their workspaces
// (`views.mailbox_ids`, no foreign key). This file holds the view writes that cross workspaces
// by design, so it is on the workspace scoping check's reviewed allow list:
//
// - `readableMailboxIds`: which mailboxes the person reads in any workspace they belong to
//   (a view's `mailboxIds` keeps only those).
// - `dropMailboxFromViews`: unlinking a mailbox removes it from every view that names it,
//   wherever the view lives (a per-mailbox Inbox preset goes with its mailbox).
// - `moveHomeData`: a home handed over takes the person's views and home-kept settings
//   (`HOME_SETTING_KEYS`) to their new home.
//
// Every change is recorded in the change log of the workspace it happens in: a moved row is a
// delete in its old workspace and an upsert in the new one. Mailbox lookups run as the person in
// each workspace they are a member of (`accessibleMailboxes`).
import { HOME_SETTING_KEYS, SETTINGS_ENTITIES, type UserSetting } from '@cophrase/contracts';
import { trustedScope, userSettings, type Transaction, members } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { accessibleMailboxes } from '../access.ts';
import { ChangeBuffer } from '../change-buffer.ts';
import { ENTITY, toView, type ViewRow } from '../mappers.ts';
import { views } from '../schema.ts';

/** Actor of the change-log entries these writes make. */
export const VIEWS_HOME_ACTOR = 'system:mail-views-home';

type Org = Id<'org'>;
type SettingRow = typeof userSettings.$inferSelect;

class Changes {
  private readonly buffers = new Map<Org, ChangeBuffer>();

  private buffer(organizationId: Org): ChangeBuffer {
    let buffer = this.buffers.get(organizationId);
    if (!buffer) {
      // The row's own workspace: each change is recorded where the row is (or was).
      buffer = new ChangeBuffer(trustedScope(organizationId), VIEWS_HOME_ACTOR);
      this.buffers.set(organizationId, buffer);
    }
    return buffer;
  }

  upsert(row: ViewRow): void {
    this.buffer(row.organizationId).push({
      scopeType: 'user',
      scopeId: row.userId,
      entity: ENTITY.view,
      entityId: row.id,
      op: 'upsert',
      revision: row.revision,
      data: toView(row),
    });
  }

  delete(row: ViewRow, revision: number): void {
    this.buffer(row.organizationId).push({
      scopeType: 'user',
      scopeId: row.userId,
      entity: ENTITY.view,
      entityId: row.id,
      op: 'delete',
      revision,
    });
  }

  upsertSetting(row: SettingRow): void {
    const data: UserSetting = {
      key: row.key as UserSetting['key'],
      userId: row.userId,
      value: row.value,
      revision: row.revision,
    };
    this.buffer(row.organizationId).push({
      scopeType: 'user',
      scopeId: row.userId,
      entity: SETTINGS_ENTITIES.userSetting,
      entityId: row.key,
      op: 'upsert',
      revision: row.revision,
      data,
    });
  }

  deleteSetting(row: SettingRow, revision: number): void {
    this.buffer(row.organizationId).push({
      scopeType: 'user',
      scopeId: row.userId,
      entity: SETTINGS_ENTITIES.userSetting,
      entityId: row.key,
      op: 'delete',
      revision,
    });
  }

  /** Appends every workspace's changes; returns the workspaces that got some. */
  async flush(tx: Transaction): Promise<Org[]> {
    const touched: Org[] = [];
    for (const [organizationId, buffer] of this.buffers) {
      if (buffer.size === 0) continue;
      await buffer.flush(tx);
      touched.push(organizationId);
    }
    return touched;
  }
}

/** The workspaces the person is a member of. */
async function memberWorkspaces(tx: Transaction, userId: Id<'usr'>): Promise<Org[]> {
  const rows = await tx
    .select({ organizationId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  return [...new Set(rows.map((row) => row.organizationId as Org))];
}

/**
 * Which of `ids` the person can read, in any workspace they are a member of (a view's
 * `mailboxIds` keeps only those).
 */
export async function readableMailboxIds(
  tx: Transaction,
  userId: Id<'usr'>,
  ids: readonly Id<'mbx'>[],
): Promise<Set<Id<'mbx'>>> {
  const wanted = new Set<string>(ids);
  const readable = new Set<Id<'mbx'>>();
  if (wanted.size === 0) return readable;
  for (const organizationId of await memberWorkspaces(tx, userId)) {
    // Each of the person's own memberships, checked as a request in it would be.
    const ctx = { userId, organizationId: trustedScope(organizationId) };
    for (const mailbox of await accessibleMailboxes(ctx, tx, { right: 'read' })) {
      if (wanted.has(mailbox.id)) readable.add(mailbox.id);
    }
  }
  return readable;
}

/**
 * Removes an unlinked mailbox from every view that names it, in whichever workspace the view
 * lives; a per-mailbox Inbox preset of that mailbox is deleted. A view left with no mailbox
 * lists nothing (empty, not null: it never widens to every mailbox). Run in the transaction
 * that deletes the mailbox, before the row goes. Returns the workspaces whose change log got
 * entries (to signal clients).
 */
export async function dropMailboxFromViews(tx: Transaction, mailboxId: Id<'mbx'>): Promise<Org[]> {
  const rows = await tx
    .select()
    .from(views)
    .where(sql`${views.mailboxIds} @> array[${mailboxId}]::text[]`)
    .orderBy(asc(views.id))
    .for('update');
  if (rows.length === 0) return [];
  const changes = new Changes();
  for (const row of rows) {
    if (row.presetKey === 'mailbox_inbox') {
      await tx.delete(views).where(eq(views.id, row.id));
      changes.delete(row, row.revision + 1);
      continue;
    }
    const [updated] = await tx
      .update(views)
      .set({
        mailboxIds: (row.mailboxIds ?? []).filter((id) => id !== mailboxId),
        revision: row.revision + 1,
        updatedAt: sql`now()`,
      })
      .where(eq(views.id, row.id))
      .returning();
    changes.upsert(updated!);
  }
  return changes.flush(tx);
}

/**
 * A home handed over (`DataLifecycle.homeHandedOver`): the person's views and home-kept settings
 * go from the old home to the new one, as they are (same ids and values; the old home's rows of
 * theirs would be purged by their removal from it). A key the new home already holds keeps the
 * new home's value. Records each change where it happens; the new home's clients sync it from
 * scratch.
 */
export async function moveHomeData(
  tx: Transaction,
  change: { userId: Id<'usr'>; from: Org; to: Org },
): Promise<void> {
  const { userId, from, to } = change;
  if (from === to) return;
  const changes = new Changes();
  const movingViews = await tx
    .select()
    .from(views)
    .where(and(eq(views.userId, userId), eq(views.organizationId, from)))
    .orderBy(asc(views.id))
    .for('update');
  for (const row of movingViews) {
    const [updated] = await tx
      .update(views)
      .set({ organizationId: to, revision: row.revision + 1, updatedAt: sql`now()` })
      .where(eq(views.id, row.id))
      .returning();
    changes.delete(row, row.revision + 1);
    changes.upsert(updated!);
  }
  const movingSettings = await tx
    .select()
    .from(userSettings)
    .where(
      and(
        eq(userSettings.organizationId, from),
        eq(userSettings.userId, userId),
        inArray(userSettings.key, [...HOME_SETTING_KEYS]),
      ),
    )
    .orderBy(asc(userSettings.key))
    .for('update');
  for (const row of movingSettings) {
    const [inserted] = await tx
      .insert(userSettings)
      .values({
        organizationId: to,
        userId,
        key: row.key,
        value: row.value,
        revision: row.revision + 1,
      })
      .onConflictDoNothing()
      .returning();
    if (inserted) changes.upsertSetting(inserted);
    await tx
      .delete(userSettings)
      .where(
        and(
          eq(userSettings.organizationId, from),
          eq(userSettings.userId, userId),
          eq(userSettings.key, row.key),
        ),
      );
    changes.deleteSetting(row, row.revision + 1);
  }
  await changes.flush(tx);
}
