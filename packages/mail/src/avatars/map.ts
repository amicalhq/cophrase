// SPDX-License-Identifier: AGPL-3.0-only

// The per-user avatar map as clients see it: the `avatar` feed entity (scope `user`, entity id =
// key), its snapshot reader, and the visibility rule. An entry is in the feed when it is found
// and the privacy switch for its source is on (`accountPhotos` for own-account and provider
// photos, `gravatar`, `companyLogos`); switching one off removes its entries (feed deletes), and
// switching it back on brings them back. Clients never resolve anything: they read this map.
import { AVATAR_ENTITY, Avatar, type AvatarsPrivacy } from '@cophrase/contracts';
import {
  organizationScope,
  type Executor,
  type ScopeOrganizationId,
  type Transaction,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { defineEntity, type SnapshotPage } from '@cophrase/server';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { ChangeBuffer } from '../change-buffer.ts';
import { avatarAddresses, type AvatarEntrySource, type AvatarSwitch } from '../schema.ts';

export type AvatarRow = typeof avatarAddresses.$inferSelect;

/** Change-log actor for the avatar pipeline. */
export const AVATARS_ACTOR = 'system:mail-avatars';

/** The switch that governs each source. */
export const SWITCH_OF: Record<AvatarEntrySource, AvatarSwitch> = {
  own_account: 'account',
  contact: 'account',
  other_contact: 'account',
  directory: 'account',
  gravatar: 'gravatar',
  brand: 'brand',
};

/** The user's switches that are on, in a fixed order. */
export function switchesOf(avatars: AvatarsPrivacy): AvatarSwitch[] {
  const on: AvatarSwitch[] = [];
  if (avatars.accountPhotos) on.push('account');
  if (avatars.gravatar) on.push('gravatar');
  if (avatars.companyLogos) on.push('brand');
  return on;
}

/** Sources whose entries show under `switches`. */
export function visibleSources(switches: readonly AvatarSwitch[]): AvatarEntrySource[] {
  return (Object.keys(SWITCH_OF) as AvatarEntrySource[]).filter((source) =>
    switches.includes(SWITCH_OF[source]),
  );
}

export function isVisible(
  row: Pick<AvatarRow, 'status' | 'source'>,
  switches: readonly AvatarSwitch[],
): boolean {
  return row.status === 'found' && row.source !== null && switches.includes(SWITCH_OF[row.source]);
}

/** Image id of a private photo: the entry id and its bytes' hash, so a new picture is a new URL. */
export function personImageId(row: Pick<AvatarRow, 'id' | 'imageSha256'>): string {
  return `${row.id}.${(row.imageSha256 ?? '').slice(0, 16)}`;
}

const PERSON_IMAGE_ID = /^(ava_[0-9a-z]{26})\.([0-9a-f]{16})$/;

/** Parses a per-user image id; null when malformed. */
export function parsePersonImageId(value: string): { id: Id<'ava'>; hash: string } | null {
  const match = PERSON_IMAGE_ID.exec(value);
  return match ? { id: match[1] as Id<'ava'>, hash: match[2]! } : null;
}

/** The feed shape of a found entry. */
export function toAvatar(row: AvatarRow): Avatar {
  return {
    key: row.key,
    kind: row.kind!,
    image: row.kind === 'person' ? personImageId(row) : row.imageSha256!,
    revision: row.revision,
  };
}

/** Records the feed change for a row whose `visible` and revision were just written. */
export function pushAvatarChange(changes: ChangeBuffer, row: AvatarRow): void {
  changes.push(
    row.visible
      ? {
          scopeType: 'user',
          scopeId: row.userId,
          entity: AVATAR_ENTITY,
          entityId: row.key,
          op: 'upsert',
          revision: row.revision,
          data: toAvatar(row),
        }
      : {
          scopeType: 'user',
          scopeId: row.userId,
          entity: AVATAR_ENTITY,
          entityId: row.key,
          op: 'delete',
          revision: row.revision,
        },
  );
}

const VISIBILITY_BATCH = 500;

/**
 * Brings the user's feed in line with `switches`: entries whose visibility differs flip, get a
 * new revision and a feed change. Returns how many flipped (one batch; call until 0).
 */
export async function applyVisibility(
  tx: Transaction,
  changes: ChangeBuffer,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  switches: readonly AvatarSwitch[],
): Promise<number> {
  const sources = visibleSources(switches);
  const shown =
    sources.length > 0
      ? sql`(${avatarAddresses.status} = 'found' and ${avatarAddresses.source} in (${sql.join(
          sources.map((source) => sql`${source}`),
          sql`, `,
        )}))`
      : sql`false`;
  const flipping = await tx
    .select({ id: avatarAddresses.id })
    .from(avatarAddresses)
    .where(
      organizationScope(owner.organizationId).where(
        avatarAddresses,
        eq(avatarAddresses.userId, owner.userId),
        sql`${avatarAddresses.visible} is distinct from ${shown}`,
      ),
    )
    .orderBy(asc(avatarAddresses.id))
    .limit(VISIBILITY_BATCH)
    .for('update');
  if (flipping.length === 0) return 0;
  const updated = await tx
    .update(avatarAddresses)
    .set({
      visible: shown,
      revision: sql`${avatarAddresses.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(
      organizationScope(owner.organizationId).where(
        avatarAddresses,
        inArray(
          avatarAddresses.id,
          flipping.map((row) => row.id),
        ),
      ),
    )
    .returning();
  for (const row of updated) pushAvatarChange(changes, row);
  return updated.length;
}

const EMPTY: SnapshotPage = { rows: [], hasMore: false };

/** The caller's own map: entries in the feed now, paged by entry id. */
export const avatarEntity = defineEntity({
  name: AVATAR_ENTITY,
  schema: Avatar,
  async read(ctx, scope, cursor, limit, tx) {
    if (scope.type !== 'user' || scope.id !== ctx.userId) return EMPTY;
    const rows = await tx
      .select()
      .from(avatarAddresses)
      .where(
        organizationScope(ctx.organizationId).where(
          avatarAddresses,
          and(
            eq(avatarAddresses.userId, ctx.userId),
            eq(avatarAddresses.visible, true),
            cursor ? gt(avatarAddresses.id, cursor as Id<'ava'>) : undefined,
          ),
        ),
      )
      .orderBy(asc(avatarAddresses.id))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    return {
      rows: kept.map((row) => ({ entityId: row.key, revision: row.revision, data: toAvatar(row) })),
      ...(hasMore ? { cursor: kept.at(-1)!.id } : {}),
      hasMore,
    };
  },
});

/** One entry of the caller's map by key (any status), or null. */
export async function avatarRowByKey(
  db: Executor,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  key: string,
): Promise<AvatarRow | null> {
  const [row] = await db
    .select()
    .from(avatarAddresses)
    .where(
      organizationScope(owner.organizationId).where(
        avatarAddresses,
        eq(avatarAddresses.userId, owner.userId),
        eq(avatarAddresses.key, key),
      ),
    );
  return row ?? null;
}

/**
 * A mailbox is going (unlinked, purged): the private photos its provider gave are dropped from
 * its owner's map at once (feed deletes; the blobs are collected once unreferenced) and the
 * entries are checked again, so another source may answer.
 */
export async function clearMailboxAvatars(
  tx: Transaction,
  changes: ChangeBuffer,
  mailbox: { id: Id<'mbx'>; organizationId: ScopeOrganizationId },
): Promise<number> {
  const scope = organizationScope(mailbox.organizationId);
  const rows = await tx
    .select()
    .from(avatarAddresses)
    .where(scope.where(avatarAddresses, eq(avatarAddresses.photoMailboxId, mailbox.id)))
    .orderBy(asc(avatarAddresses.id))
    .for('update');
  for (const row of rows) {
    const [written] = await tx
      .update(avatarAddresses)
      .set({
        status: 'pending',
        kind: null,
        source: null,
        blobId: null,
        photoMailboxId: null,
        imageSha256: null,
        mimeType: null,
        providerVersion: null,
        visible: false,
        nextCheckAt: sql`now()`,
        revision: row.visible ? row.revision + 1 : row.revision,
        updatedAt: sql`now()`,
      })
      .where(scope.where(avatarAddresses, eq(avatarAddresses.id, row.id)))
      .returning();
    if (written && row.visible) pushAvatarChange(changes, written);
  }
  return rows.length;
}
