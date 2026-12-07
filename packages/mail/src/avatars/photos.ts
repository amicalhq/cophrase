// SPDX-License-Identifier: AGPL-3.0-only

// The provider photo index of a mailbox (own account, contacts, other contacts, directory),
// refreshed daily: a full listing first, then changes only with the provider's sync cursor (a
// Google sync token, a Graph delta link). An expired cursor (`cursor_expired`) lists in full
// again; a throttling answer (`rate_limited`) backs that mailbox off. Entries whose photo is new,
// changed or gone make their map entries due at once, so a changed picture replaces the old one
// on the next run. A full listing is complete: an entry it does not return has no photo now; a
// changes listing names deleted contacts by id. The methods are called when the adapter has them.
import { organizationScope, writeBatch, type Executor, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ProviderError, type ContactPhotoEntry } from '@cophrase/mail-providers';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { avatarAddresses, avatarMailboxState, avatarPhotoIndex } from '../schema.ts';
import { recordAvatarKeys } from './ingest.ts';
import {
  THROTTLE_BACKOFF_MS,
  backOffMailbox,
  type AvatarDeps,
  type AvatarOwner,
  type MailboxRow,
} from './resolve.ts';
import { AVATAR_REFRESH, nextCheckDelay } from './schedule.ts';

/** Pages listed per mailbox in one run; a longer listing resumes on the next run. */
export const INDEX_PAGES_PER_RUN = 200;
const ADDRESS_MAX = 320;
/** The index row id of the account owner's own photo. */
const OWN_ENTRY = 'own_account';

export interface IndexRefreshResult {
  /** The listing finished (or nothing was due). */
  done: boolean;
  /** When this mailbox's index is due again. */
  nextAt: Date;
}

async function loadState(db: Executor, owner: AvatarOwner, mailboxId: Id<'mbx'>) {
  const [row] = await db
    .select()
    .from(avatarMailboxState)
    .where(
      organizationScope(owner.organizationId).where(
        avatarMailboxState,
        eq(avatarMailboxState.mailboxId, mailboxId),
      ),
    );
  return row ?? null;
}

async function saveState(
  db: Executor,
  owner: AvatarOwner,
  mailboxId: Id<'mbx'>,
  values: Partial<typeof avatarMailboxState.$inferInsert>,
): Promise<void> {
  await db
    .insert(avatarMailboxState)
    .values(organizationScope(owner.organizationId).values({ mailboxId, ...values }))
    .onConflictDoUpdate({
      target: avatarMailboxState.mailboxId,
      set: { ...values, updatedAt: sql`now()` },
    });
}

/** Map entries for these addresses are checked again now. */
async function markDue(tx: Transaction, owner: AvatarOwner, addresses: readonly string[]) {
  if (addresses.length === 0) return;
  for (let start = 0; start < addresses.length; start += 500) {
    await tx
      .update(avatarAddresses)
      .set({ nextCheckAt: sql`now()`, updatedAt: sql`now()` })
      .where(
        organizationScope(owner.organizationId).where(
          avatarAddresses,
          eq(avatarAddresses.userId, owner.userId),
          inArray(avatarAddresses.key, addresses.slice(start, start + 500)),
        ),
      );
  }
}

/** The index row id of an entry: the provider's id, else empty (matched by address). */
function entryKey(entry: Pick<ContactPhotoEntry, 'id'>): string {
  return entry.id ?? '';
}

/**
 * Applies one listing page. Rows are per mailbox, address and entry, so one person's entry never
 * touches another's photo for the same address (a contact and a directory entry, say):
 * - an entry with a photo upserts a row per address and drops its own rows for addresses it no
 *   longer lists;
 * - an entry without one (a removed photo, a deleted contact with no addresses) drops its own
 *   rows, by id, or by address for entries without an id.
 */
async function applyPage(
  tx: Transaction,
  owner: AvatarOwner,
  mailboxId: Id<'mbx'>,
  entries: readonly ContactPhotoEntry[],
  generation: number,
): Promise<void> {
  const scope = organizationScope(owner.organizationId);
  const upserts = new Map<
    string,
    {
      address: string;
      entryId: string;
      source: ContactPhotoEntry['source'];
      ref: string;
      version: string;
    }
  >();
  /** Entry id → the addresses it lists now (entries with a photo and an id). */
  const listed = new Map<string, Set<string>>();
  const removedIds = new Set<string>();
  const removedAddresses = new Set<string>();
  for (const entry of entries) {
    const id = entryKey(entry);
    const addresses = entry.addresses
      .map((raw) => raw.trim().toLowerCase())
      .filter((address) => address.includes('@') && address.length <= ADDRESS_MAX);
    if (!entry.photo) {
      if (id) removedIds.add(id);
      else for (const address of addresses) removedAddresses.add(address);
      continue;
    }
    if (id) listed.set(id, new Set(addresses));
    for (const address of addresses) {
      upserts.set(`${address}\u0000${id}`, {
        address,
        entryId: id,
        source: entry.source,
        ...entry.photo,
      });
    }
  }
  const changed: string[] = [];
  const own = sql`${avatarPhotoIndex.source} <> 'own_account'`;
  if (removedIds.size > 0) {
    const gone = await tx
      .delete(avatarPhotoIndex)
      .where(
        scope.where(
          avatarPhotoIndex,
          eq(avatarPhotoIndex.mailboxId, mailboxId),
          inArray(avatarPhotoIndex.entryId, [...removedIds]),
          own,
        ),
      )
      .returning({ address: avatarPhotoIndex.address });
    changed.push(...gone.map((row) => row.address));
  }
  if (removedAddresses.size > 0) {
    const gone = await tx
      .delete(avatarPhotoIndex)
      .where(
        scope.where(
          avatarPhotoIndex,
          eq(avatarPhotoIndex.mailboxId, mailboxId),
          eq(avatarPhotoIndex.entryId, ''),
          inArray(avatarPhotoIndex.address, [...removedAddresses]),
          own,
        ),
      )
      .returning({ address: avatarPhotoIndex.address });
    changed.push(...gone.map((row) => row.address));
  }
  if (listed.size > 0) {
    // An entry's rows for addresses it no longer lists (an address change).
    const rows = await tx
      .select({ address: avatarPhotoIndex.address, entryId: avatarPhotoIndex.entryId })
      .from(avatarPhotoIndex)
      .where(
        scope.where(
          avatarPhotoIndex,
          eq(avatarPhotoIndex.mailboxId, mailboxId),
          inArray(avatarPhotoIndex.entryId, [...listed.keys()]),
          own,
        ),
      );
    const stale = rows.filter((row) => !listed.get(row.entryId)?.has(row.address));
    for (const row of stale) {
      await tx
        .delete(avatarPhotoIndex)
        .where(
          scope.where(
            avatarPhotoIndex,
            eq(avatarPhotoIndex.mailboxId, mailboxId),
            eq(avatarPhotoIndex.address, row.address),
            eq(avatarPhotoIndex.entryId, row.entryId),
          ),
        );
      changed.push(row.address);
    }
  }
  if (upserts.size > 0) {
    const values = [...upserts.values()];
    const existing = await tx
      .select({
        address: avatarPhotoIndex.address,
        entryId: avatarPhotoIndex.entryId,
        version: avatarPhotoIndex.version,
      })
      .from(avatarPhotoIndex)
      .where(
        scope.where(
          avatarPhotoIndex,
          eq(avatarPhotoIndex.mailboxId, mailboxId),
          inArray(avatarPhotoIndex.address, [...new Set(values.map((value) => value.address))]),
        ),
      );
    const versions = new Map(
      existing.map((row) => [`${row.address}\u0000${row.entryId}`, row.version]),
    );
    for (const [key, value] of upserts) {
      if (versions.get(key) !== value.version) changed.push(value.address);
    }
    await tx
      .insert(avatarPhotoIndex)
      .values(
        values.map((value) =>
          scope.values({
            mailboxId,
            userId: owner.userId,
            address: value.address,
            entryId: value.entryId,
            source: value.source,
            ref: value.ref,
            version: value.version,
            generation,
          }),
        ),
      )
      .onConflictDoUpdate({
        target: [avatarPhotoIndex.mailboxId, avatarPhotoIndex.address, avatarPhotoIndex.entryId],
        set: {
          source: sql`excluded.source`,
          ref: sql`excluded.ref`,
          version: sql`excluded.version`,
          generation: sql`excluded.generation`,
          updatedAt: sql`now()`,
        },
      });
  }
  await markDue(tx, owner, [...new Set(changed)]);
}

/** The mailbox owner's own photo, kept as the index's `own_account` entry. */
async function refreshOwnPhoto(
  deps: AvatarDeps,
  owner: AvatarOwner,
  mailbox: MailboxRow,
  generation: number,
): Promise<void> {
  const adapter = await deps.adapters!(deps.db, mailbox);
  if (!adapter.getOwnPhoto) return;
  const own = await deps.limiter.run(`mailbox:${mailbox.id}`, () => adapter.getOwnPhoto!());
  const address = mailbox.address.trim().toLowerCase();
  await writeBatch(
    deps.db,
    async (tx) => {
      const scope = organizationScope(owner.organizationId);
      if (own) {
        const [prev] = await tx
          .select({ version: avatarPhotoIndex.version, source: avatarPhotoIndex.source })
          .from(avatarPhotoIndex)
          .where(
            scope.where(
              avatarPhotoIndex,
              eq(avatarPhotoIndex.mailboxId, mailbox.id),
              eq(avatarPhotoIndex.address, address),
              eq(avatarPhotoIndex.entryId, OWN_ENTRY),
            ),
          );
        await tx
          .insert(avatarPhotoIndex)
          .values(
            scope.values({
              mailboxId: mailbox.id,
              userId: owner.userId,
              address,
              entryId: OWN_ENTRY,
              source: 'own_account',
              ref: own.ref,
              version: own.version,
              generation,
            }),
          )
          .onConflictDoUpdate({
            target: [
              avatarPhotoIndex.mailboxId,
              avatarPhotoIndex.address,
              avatarPhotoIndex.entryId,
            ],
            set: {
              source: 'own_account',
              ref: own.ref,
              version: own.version,
              generation,
              updatedAt: sql`now()`,
            },
          });
        // The user's own address is in the map even before any sent mail synced.
        await recordAvatarKeys(tx, owner, [{ key: address, at: new Date(deps.now()) }]);
        if (prev?.version !== own.version || prev.source !== 'own_account') {
          await markDue(tx, owner, [address]);
        }
      } else {
        const gone = await tx
          .delete(avatarPhotoIndex)
          .where(
            scope.where(
              avatarPhotoIndex,
              eq(avatarPhotoIndex.mailboxId, mailbox.id),
              eq(avatarPhotoIndex.address, address),
              eq(avatarPhotoIndex.source, 'own_account'),
            ),
          )
          .returning({ address: avatarPhotoIndex.address });
        await markDue(
          tx,
          owner,
          gone.map((row) => row.address),
        );
      }
    },
    { label: 'mail.avatars.own_photo' },
  );
}

/**
 * Refreshes one mailbox's index when due. A listing resumes from its stored page cursor (after a
 * throttle, or when longer than one run), so a throttled page is asked again, not the whole
 * listing. Never throws for provider errors.
 */
export async function refreshPhotoIndex(
  deps: AvatarDeps,
  owner: AvatarOwner,
  mailbox: MailboxRow,
  signal?: AbortSignal,
): Promise<IndexRefreshResult> {
  const now = deps.now();
  const state = await loadState(deps.db, owner, mailbox.id);
  const backoff = state?.backoffUntil?.getTime() ?? 0;
  const due = Math.max(state?.nextIndexAt.getTime() ?? 0, backoff);
  if (state && due > now) return { done: true, nextAt: new Date(due) };
  if (!deps.adapters) return { done: true, nextAt: new Date(now + AVATAR_REFRESH.indexMs) };

  const fail = async (error: unknown): Promise<IndexRefreshResult> => {
    if (error instanceof ProviderError && error.code === 'rate_limited') {
      const until = new Date(deps.now() + (error.retryAfterMs ?? THROTTLE_BACKOFF_MS));
      await backOffMailbox(deps.db, owner, mailbox.id, until);
      return { done: true, nextAt: until };
    }
    const failures = (state?.failures ?? 0) + 1;
    const nextAt = new Date(
      deps.now() + nextCheckDelay({ status: 'error', failures: failures - 1 }),
    );
    await saveState(deps.db, owner, mailbox.id, { failures, nextIndexAt: nextAt });
    return { done: true, nextAt };
  };

  let adapter: Awaited<ReturnType<NonNullable<AvatarDeps['adapters']>>>;
  try {
    adapter = await deps.adapters(deps.db, mailbox);
  } catch (error) {
    return fail(error);
  }
  // A changes listing continues from the sync cursor; a full one (no sync cursor) from the start.
  let syncCursor = state?.syncCursor ?? null;
  let pageCursor = state?.pageCursor ?? syncCursor;
  // A new full listing starts a new generation; a resumed one keeps its own.
  let generation = (state?.generation ?? 0) + (syncCursor === null && !state?.pageCursor ? 1 : 0);

  if (!state?.pageCursor) {
    try {
      await refreshOwnPhoto(deps, owner, mailbox, generation);
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'rate_limited') return fail(error);
      // The own photo is best effort; the contact listing still runs.
    }
  }

  // Called whenever the adapter has the method (without the contacts grant the provider
  // answers with an empty or refused listing).
  const list = adapter.listContactPhotos?.bind(adapter);
  if (!list) {
    const nextAt = new Date(deps.now() + AVATAR_REFRESH.indexMs);
    await saveState(deps.db, owner, mailbox.id, {
      failures: 0,
      nextIndexAt: nextAt,
      backoffUntil: null,
      generation,
    });
    return { done: true, nextAt };
  }

  let restarted = false;
  for (let page = 0; page < INDEX_PAGES_PER_RUN; page += 1) {
    signal?.throwIfAborted();
    const asked = pageCursor;
    let result;
    try {
      result = await deps.limiter.run(`mailbox:${mailbox.id}`, () => list(asked));
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'cursor_expired' && !restarted) {
        // List in full again: a new generation, so entries the full listing misses go.
        restarted = true;
        syncCursor = null;
        pageCursor = null;
        generation += 1;
        await saveState(deps.db, owner, mailbox.id, {
          syncCursor: null,
          pageCursor: null,
          generation,
        });
        page -= 1;
        continue;
      }
      return fail(error);
    }
    const full = syncCursor === null;
    const last = result.nextCursor === null;
    const listed = result;
    await writeBatch(
      deps.db,
      async (tx) => {
        await applyPage(tx, owner, mailbox.id, listed.entries, generation);
        if (last && full) {
          // A full listing is complete: what it did not return has no photo now.
          const gone = await tx
            .delete(avatarPhotoIndex)
            .where(
              organizationScope(owner.organizationId).where(
                avatarPhotoIndex,
                and(
                  eq(avatarPhotoIndex.mailboxId, mailbox.id),
                  lt(avatarPhotoIndex.generation, generation),
                  sql`${avatarPhotoIndex.source} <> 'own_account'`,
                ),
              ),
            )
            .returning({ address: avatarPhotoIndex.address });
          await markDue(
            tx,
            owner,
            gone.map((row) => row.address),
          );
        }
        await saveState(tx, owner, mailbox.id, {
          generation,
          syncCursor: last ? listed.syncCursor : syncCursor,
          pageCursor: last ? null : listed.nextCursor,
          failures: 0,
          backoffUntil: null,
          ...(last ? { nextIndexAt: new Date(deps.now() + AVATAR_REFRESH.indexMs) } : {}),
        });
      },
      { label: 'mail.avatars.index' },
    );
    if (last) return { done: true, nextAt: new Date(deps.now() + AVATAR_REFRESH.indexMs) };
    pageCursor = listed.nextCursor;
  }
  // Longer than one run takes (a huge directory): the next run resumes from the page cursor.
  const nextAt = new Date(deps.now());
  await saveState(deps.db, owner, mailbox.id, { nextIndexAt: nextAt });
  return { done: false, nextAt };
}
