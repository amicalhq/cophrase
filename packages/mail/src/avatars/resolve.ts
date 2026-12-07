// SPDX-License-Identifier: AGPL-3.0-only

// Resolving one avatar map entry (the `mail.avatars` job, and the composer-chip route for
// person keys), and writing the outcome.
//
// An address key, under the switches that are on:
//   1. `accountPhotos`: the provider photo index of the user's mailboxes (own account first, then
//      contacts, directory, other contacts); the bytes come from the provider and are kept in the
//      workspace blob store as a blob owned by the user (never a workspace-readable cache blob),
//      referenced by the entry. Unchanged when the index
//      still has the version the entry was fetched at.
//   2. `gravatar`: the public lookup service, `gravatar:<sha256 of the address>` (kind `public`).
// A domain key (`companyLogos`): the From authenticated outside Spam (the newest such message,
// checked again here), not a consumer mail domain, then `domain:<org domain>` at the lookup
// service. A logo whose domain age is `unknown` (no RDAP) shows only when the user has written to
// the domain. Never resolved when a row is drawn or a message opened.
import { PublicAvatarKey, type PublicAvatarLookupResponse } from '@cophrase/contracts';
import {
  organizationScope,
  type Database,
  type Executor,
  type ScopeOrganizationId,
  type Transaction,
} from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ProviderError, type ContactPhotoBytes, type MailAdapter } from '@cophrase/mail-providers';
import type { BlobService, StagedBlob } from '@cophrase/server';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { ChangeBuffer } from '../change-buffer.ts';
import { rowsOf } from '../threads.ts';
import {
  avatarAddresses,
  avatarMailboxState,
  avatarPhotoIndex,
  contactAddresses,
  labels,
  mailboxes,
  messageLabels,
  messages,
  type AvatarEntrySource,
  type AvatarSwitch,
} from '../schema.ts';
import { checkRaster } from './public/image.ts';
import type { AvatarFetchLimiter } from './limiter.ts';
import { isVisible, pushAvatarChange, type AvatarRow } from './map.ts';
import { AVATAR_REFRESH, nextCheckDelay } from './schedule.ts';
import type { PublicAvatarLookup } from './source.ts';

export type AvatarPhotoAdapter = Pick<
  MailAdapter,
  'listContactPhotos' | 'getContactPhoto' | 'getOwnPhoto'
>;

export type MailboxRow = typeof mailboxes.$inferSelect;

/** The mailbox's provider adapter (the sync engine's, or a fake in tests). */
export type AvatarAdapterAccess = (
  db: Database,
  mailbox: MailboxRow,
) => Promise<AvatarPhotoAdapter>;

export interface AvatarDeps {
  db: Database;
  now: () => number;
  /** Absent: no provider photos. */
  adapters: AvatarAdapterAccess | null;
  /** Absent: no provider photos (nowhere to keep them). */
  blobs: BlobService | null;
  /** Absent: no Gravatar and no logos. */
  lookup: PublicAvatarLookup | null;
  limiter: AvatarFetchLimiter;
  /** Pass each user's `privacy.avatars.upstream` to public lookups (the desktop app only). */
  userUpstream?: boolean;
  /**
   * Mailboxes that answered `rate_limited` in this run (epoch ms until which they wait), so the
   * rest of a concurrent batch backs off at once too.
   */
  throttled?: Map<Id<'mbx'>, number>;
}

export interface AvatarOwner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  /**
   * The user's `privacy.avatars.upstream`, passed to every public lookup (`local`: "From this
   * computer"). Only the desktop app offers the choice, so servers see the default.
   */
  upstream?: 'service' | 'local';
}

/** Largest provider photo kept. */
export const AVATAR_PHOTO_MAX_BYTES = 256 * 1024;
const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Mailbox states whose photos are used. */
export const PHOTO_MAILBOX_STATES = ['syncing', 'ready', 'error'] as const;
/** Index sources in the order a picture is preferred. */
const SOURCE_RANK = ['own_account', 'contact', 'directory', 'other_contact'] as const;

export type Resolution =
  | {
      status: 'found';
      kind: 'person';
      source: AvatarEntrySource;
      version: string;
      photo: ContactPhotoBytes;
      /** The mailbox whose provider gave the photo. */
      mailboxId: Id<'mbx'>;
    }
  | {
      status: 'found';
      kind: 'public' | 'brand';
      source: 'gravatar' | 'brand';
      sha256: string;
      mimeType: string;
    }
  /** The provider photo is the one already kept. */
  | { status: 'unchanged'; source: AvatarEntrySource; version: string }
  /**
   * `unauthenticated`: a domain with no live authenticated message outside Spam; new
   * authenticated mail from it makes the entry due again.
   */
  | { status: 'none'; reason?: 'unauthenticated' }
  | { status: 'error'; code: string; retryAfterMs?: number }
  | { status: 'pending'; retryAfterMs: number }
  /** No switch for this kind of key is on: left as it is. */
  | { status: 'skipped' };

/** The switches the server can act on (a lookup service, provider access). */
export function effectiveSwitches(
  deps: Pick<AvatarDeps, 'adapters' | 'blobs' | 'lookup'>,
  switches: readonly AvatarSwitch[],
): AvatarSwitch[] {
  return switches.filter((s) =>
    s === 'account' ? deps.adapters !== null && deps.blobs !== null : deps.lookup !== null,
  );
}

/** The switches that apply to a key: addresses take account photos and Gravatar, domains logos. */
export function switchesForKey(key: string, switches: readonly AvatarSwitch[]): AvatarSwitch[] {
  const isDomain = !key.includes('@');
  return switches.filter((s) => (isDomain ? s === 'brand' : s !== 'brand'));
}

export function gravatarKey(address: string): PublicAvatarKey {
  return `gravatar:${createHash('sha256').update(address.trim().toLowerCase()).digest('hex')}`;
}

function lookupFailure(error: unknown): Resolution {
  if (error instanceof ProviderError) {
    return {
      status: 'error',
      code: error.code,
      ...(error.retryAfterMs !== null ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }
  return { status: 'error', code: 'lookup_failed' };
}

function fromLookup(
  answer: PublicAvatarLookupResponse,
  kind: 'public' | 'brand',
): Resolution | 'found_unknown_age' {
  if (answer.status === 'none') return { status: 'none' };
  if (answer.status === 'pending') {
    return { status: 'pending', retryAfterMs: answer.retryAfterSeconds * 1000 };
  }
  if (kind === 'brand' && answer.domainAge === 'unknown') return 'found_unknown_age';
  return {
    status: 'found',
    kind,
    source: kind === 'brand' ? 'brand' : 'gravatar',
    sha256: answer.image,
    mimeType: answer.mimeType,
  };
}

/** The best index entry for the address across the user's usable mailboxes. */
async function indexEntry(db: Executor, owner: AvatarOwner, address: string) {
  const rows = await db
    .select({
      mailboxId: avatarPhotoIndex.mailboxId,
      entryId: avatarPhotoIndex.entryId,
      source: avatarPhotoIndex.source,
      ref: avatarPhotoIndex.ref,
      version: avatarPhotoIndex.version,
      backoffUntil: avatarMailboxState.backoffUntil,
    })
    .from(avatarPhotoIndex)
    .innerJoin(
      mailboxes,
      organizationScope(owner.organizationId).where(
        mailboxes,
        eq(mailboxes.id, avatarPhotoIndex.mailboxId),
        inArray(mailboxes.status, [...PHOTO_MAILBOX_STATES]),
      ),
    )
    .leftJoin(
      avatarMailboxState,
      organizationScope(owner.organizationId).where(
        avatarMailboxState,
        eq(avatarMailboxState.mailboxId, avatarPhotoIndex.mailboxId),
      ),
    )
    .where(
      organizationScope(owner.organizationId).where(
        avatarPhotoIndex,
        eq(avatarPhotoIndex.userId, owner.userId),
        eq(avatarPhotoIndex.address, address),
      ),
    );
  rows.sort(
    (a, b) =>
      SOURCE_RANK.indexOf(a.source) - SOURCE_RANK.indexOf(b.source) ||
      (a.mailboxId < b.mailboxId ? -1 : 1),
  );
  return rows[0] ?? null;
}

async function loadMailbox(db: Executor, owner: AvatarOwner, mailboxId: Id<'mbx'>) {
  const [row] = await db
    .select()
    .from(mailboxes)
    .where(organizationScope(owner.organizationId).where(mailboxes, eq(mailboxes.id, mailboxId)));
  return row ?? null;
}

async function dropIndexEntry(
  db: Executor,
  owner: AvatarOwner,
  entry: { mailboxId: Id<'mbx'>; entryId: string },
  address: string,
): Promise<void> {
  await db
    .delete(avatarPhotoIndex)
    .where(
      organizationScope(owner.organizationId).where(
        avatarPhotoIndex,
        eq(avatarPhotoIndex.mailboxId, entry.mailboxId),
        eq(avatarPhotoIndex.address, address),
        eq(avatarPhotoIndex.entryId, entry.entryId),
      ),
    );
}

/** Marks a provider as throttling: its photo calls wait until `until`. */
export async function backOffMailbox(
  db: Executor,
  owner: Pick<AvatarOwner, 'organizationId'>,
  mailboxId: Id<'mbx'>,
  until: Date,
): Promise<void> {
  await db
    .insert(avatarMailboxState)
    .values(organizationScope(owner.organizationId).values({ mailboxId, backoffUntil: until }))
    .onConflictDoUpdate({
      target: avatarMailboxState.mailboxId,
      set: { backoffUntil: until, updatedAt: sql`now()` },
    });
}

/** Fallback back-off when a throttling answer names no time. */
export const THROTTLE_BACKOFF_MS = 15 * 60_000;

async function resolvePerson(
  deps: AvatarDeps,
  owner: AvatarOwner,
  row: Pick<AvatarRow, 'key' | 'status' | 'source' | 'providerVersion'>,
  switches: readonly AvatarSwitch[],
): Promise<Resolution> {
  if (switches.includes('account') && deps.adapters && deps.blobs) {
    const entry = await indexEntry(deps.db, owner, row.key);
    if (entry) {
      const now = deps.now();
      // A directory photo's removal never shows in a changes listing: its 30-day check fetches
      // it again (unchanged bytes write nothing). Others re-download only on a new version.
      if (
        row.status === 'found' &&
        row.source === entry.source &&
        row.providerVersion === entry.version &&
        entry.source !== 'directory'
      ) {
        return { status: 'unchanged', source: entry.source, version: entry.version };
      }
      const until = Math.max(
        entry.backoffUntil?.getTime() ?? 0,
        deps.throttled?.get(entry.mailboxId) ?? 0,
      );
      if (until > now) return { status: 'pending', retryAfterMs: until - now };
      const mailbox = await loadMailbox(deps.db, owner, entry.mailboxId);
      if (mailbox) {
        try {
          const adapter = await deps.adapters(deps.db, mailbox);
          const photo = adapter.getContactPhoto
            ? await deps.limiter.run(`mailbox:${mailbox.id}`, () => {
                // A throttle another fetch of this batch met while this one waited for its slot.
                const wait = (deps.throttled?.get(mailbox.id) ?? 0) - deps.now();
                if (wait > 0) throw new ProviderError('rate_limited', 'Backing off', wait);
                return adapter.getContactPhoto!({ ref: entry.ref, version: entry.version });
              })
            : null;
          // The public image checks: a static PNG, JPEG, GIF or WebP, 32 to 1024 px, 256 KB.
          if (photo && RASTER.has(photo.mimeType) && checkRaster(photo.bytes).ok) {
            return {
              status: 'found',
              kind: 'person',
              source: entry.source,
              version: entry.version,
              photo,
              mailboxId: mailbox.id,
            };
          }
          // Gone at the provider: the index entry goes too (a listing brings it back).
          if (!photo) await dropIndexEntry(deps.db, owner, entry, row.key);
        } catch (error) {
          if (error instanceof ProviderError && error.code === 'rate_limited') {
            const wait = error.retryAfterMs ?? THROTTLE_BACKOFF_MS;
            deps.throttled?.set(mailbox.id, now + wait);
            await backOffMailbox(deps.db, owner, mailbox.id, new Date(now + wait));
            return { status: 'pending', retryAfterMs: wait };
          }
          if (!(error instanceof ProviderError && error.code === 'not_found')) {
            return lookupFailure(error);
          }
          await dropIndexEntry(deps.db, owner, entry, row.key);
        }
      }
    }
  }
  if (switches.includes('gravatar') && deps.lookup) {
    const lookup = deps.lookup;
    try {
      const answer = await deps.limiter.run('public', () =>
        lookup.lookup(gravatarKey(row.key), { upstream: owner.upstream ?? 'service' }),
      );
      const resolved = fromLookup(answer, 'public');
      return resolved === 'found_unknown_age' ? { status: 'none' } : resolved;
    } catch (error) {
      return lookupFailure(error);
    }
  }
  return { status: 'none' };
}

/** The message still has an authenticated From and is not in Spam. */
async function authenticatedOutsideSpam(
  db: Executor,
  owner: AvatarOwner,
  messageId: Id<'msg'>,
): Promise<boolean> {
  const scope = organizationScope(owner.organizationId);
  const [message] = await db
    .select({ authenticated: messages.fromAuthenticated })
    .from(messages)
    .where(scope.where(messages, eq(messages.id, messageId), sql`${messages.deletedAt} is null`));
  if (message?.authenticated !== true) return false;
  const [spam] = await db
    .select({ one: sql`1` })
    .from(messageLabels)
    .innerJoin(labels, scope.where(labels, eq(labels.id, messageLabels.labelId)))
    .where(
      and(
        eq(messageLabels.messageId, messageId),
        eq(labels.systemId, 'spam'),
        ne(messageLabels.providerState, 'pending_remove'),
      ),
    )
    .limit(1);
  return !spam;
}

/**
 * The newest live message of the user's from the exact domain whose From authenticated, outside
 * Spam, or null. Read only when the remembered one no longer qualifies.
 */
async function latestAuthenticated(
  db: Executor,
  owner: AvatarOwner,
  domain: string,
): Promise<Id<'msg'> | null> {
  const result = await db.execute(sql`
    select m.id from mail.messages m
    where m.organization_id = ${owner.organizationId}
      and m.mailbox_id in (select b.id from mail.mailboxes b
        where b.organization_id = ${owner.organizationId} and b.owner_type = 'user'
          and b.owner_user_id = ${owner.userId})
      and m.deleted_at is null and m.from_authenticated is true
      and lower(split_part(m.addresses -> 'from' ->> 'email', '@', 2)) = ${domain}
      and not exists (select 1 from mail.message_labels ml join mail.labels l on l.id = ml.label_id
        where ml.message_id = m.id and l.system_id = 'spam' and ml.provider_state <> 'pending_remove')
    order by m.internal_date desc limit 1`);
  return rowsOf<{ id: Id<'msg'> }>(result)[0]?.id ?? null;
}

/**
 * The user has written to an address at the exact From domain, its organizational domain or a
 * subdomain of that (`contact_addresses.sent_count > 0`): stands in for a domain age the registry
 * does not give (`domainAge: 'unknown'`).
 */
async function wroteTo(
  db: Executor,
  owner: AvatarOwner,
  domain: string,
  orgDomain: string,
): Promise<boolean> {
  const [row] = await db
    .select({ one: sql`1` })
    .from(contactAddresses)
    .where(
      organizationScope(owner.organizationId).where(
        contactAddresses,
        eq(contactAddresses.userId, owner.userId),
        sql`${contactAddresses.sentCount} > 0`,
        sql`(${contactAddresses.address} like ${`%@${domain}`} or ${contactAddresses.address} like ${`%@${orgDomain}`} or ${contactAddresses.address} like ${`%.${orgDomain}`})`,
      ),
    )
    .limit(1);
  return !!row;
}

async function resolveBrand(
  deps: AvatarDeps,
  owner: AvatarOwner,
  row: Pick<AvatarRow, 'id' | 'key' | 'authMessageId'>,
): Promise<Resolution> {
  const lookup = deps.lookup!;
  if (lookup.isConsumerMailDomain(row.key)) return { status: 'none' };
  const orgDomain = lookup.organizationalDomain(row.key);
  if (!orgDomain || lookup.isConsumerMailDomain(orgDomain)) return { status: 'none' };
  const remembered =
    row.authMessageId !== null &&
    (await authenticatedOutsideSpam(deps.db, owner, row.authMessageId));
  if (!remembered) {
    // That message was deleted or moved to Spam: any other live authenticated one will do.
    const other = await latestAuthenticated(deps.db, owner, row.key);
    if (!other) return { status: 'none', reason: 'unauthenticated' };
    await deps.db
      .update(avatarAddresses)
      .set({ authMessageId: other })
      .where(
        organizationScope(owner.organizationId).where(
          avatarAddresses,
          eq(avatarAddresses.id, row.id),
          eq(avatarAddresses.userId, owner.userId),
        ),
      );
  }
  const key = PublicAvatarKey.safeParse(`domain:${orgDomain}`);
  if (!key.success) return { status: 'none' };
  let answer: PublicAvatarLookupResponse;
  try {
    answer = await deps.limiter.run('public', () =>
      lookup.lookup(key.data, { upstream: owner.upstream ?? 'service' }),
    );
  } catch (error) {
    return lookupFailure(error);
  }
  const resolved = fromLookup(answer, 'brand');
  if (resolved !== 'found_unknown_age') return resolved;
  if (!(await wroteTo(deps.db, owner, row.key, orgDomain))) return { status: 'none' };
  return answer.status === 'found'
    ? {
        status: 'found',
        kind: 'brand',
        source: 'brand',
        sha256: answer.image,
        mimeType: answer.mimeType,
      }
    : { status: 'none' };
}

/** Resolves one entry under the user's effective switches (no write). */
export function resolveEntry(
  deps: AvatarDeps,
  owner: AvatarOwner,
  row: AvatarRow,
  switches: readonly AvatarSwitch[],
): Promise<Resolution> {
  const applicable = switchesForKey(row.key, switches);
  if (applicable.length === 0) return Promise.resolve({ status: 'skipped' });
  return row.key.includes('@')
    ? resolvePerson(deps, owner, row, applicable)
    : resolveBrand(deps, owner, row);
}

/** Streams a provider photo to the blob store's staging area (outside any transaction). */
export async function stagePhoto(
  blobs: BlobService,
  owner: AvatarOwner,
  photo: ContactPhotoBytes,
): Promise<StagedBlob | null> {
  try {
    const staged = await blobs.stage(owner.organizationId, photo.bytes, {
      declaredType: photo.mimeType,
      maxBytes: AVATAR_PHOTO_MAX_BYTES,
    });
    if (!staged.inlineImage || !RASTER.has(staged.mimeType)) {
      await blobs.discard(staged).catch(() => {});
      return null;
    }
    return staged;
  } catch {
    return null;
  }
}

/**
 * Writes `resolution` to the entry (locked again in `tx`), recording a feed change when what
 * the client sees changes: a new picture, or the entry joining or leaving the feed. A picture is
 * replaced only when its bytes change. `staged` is the staged photo of a person resolution.
 */
export async function writeResolution(
  tx: Transaction,
  changes: ChangeBuffer,
  deps: Pick<AvatarDeps, 'blobs' | 'now'>,
  owner: AvatarOwner,
  entryId: Id<'ava'>,
  resolution: Resolution,
  options: {
    staged?: StagedBlob | null;
    /** The user's effective switches (visibility). */
    switches: readonly AvatarSwitch[];
  },
): Promise<AvatarRow | null> {
  const scope = organizationScope(owner.organizationId);
  const [prev] = await tx
    .select()
    .from(avatarAddresses)
    .where(
      scope.where(
        avatarAddresses,
        eq(avatarAddresses.id, entryId),
        eq(avatarAddresses.userId, owner.userId),
      ),
    )
    .for('update');
  if (!prev) return null;
  const now = new Date(deps.now());
  const checkedSwitches = switchesForKey(prev.key, options.switches);
  const at = (delay: number) => new Date(now.getTime() + delay);

  type Next = Partial<typeof avatarAddresses.$inferInsert>;
  let next: Next;
  switch (resolution.status) {
    case 'skipped':
      // Nothing may be looked up for this key now; a switch turned on makes it due again.
      next = { nextCheckAt: at(AVATAR_REFRESH.indexMs) };
      break;
    case 'found': {
      let sha256: string;
      let blobId: Id<'blb'> | null = null;
      let mimeType: string;
      if (resolution.kind === 'person') {
        const staged = options.staged;
        if (!staged || !deps.blobs) {
          next = errorNext(prev, { status: 'error', code: 'photo_unreadable' }, at);
          break;
        }
        // Owned by the user, not a cache blob: cache blobs are readable by the whole workspace
        // (`BlobService.readable`), an owned one only by its creator. Kept while an entry
        // references it (`mailBlobReferences`), collected after.
        const blob = await deps.blobs.commit(tx, staged, {
          as: { kind: 'owned' },
          createdBy: owner.userId,
        });
        sha256 = blob.sha256;
        blobId = blob.id;
        mimeType = blob.mimeType;
      } else {
        sha256 = resolution.sha256;
        mimeType = resolution.mimeType;
      }
      next = {
        status: 'found',
        kind: resolution.kind,
        source: resolution.source,
        blobId,
        photoMailboxId: resolution.kind === 'person' ? resolution.mailboxId : null,
        imageSha256: sha256,
        mimeType,
        providerVersion: resolution.kind === 'person' ? resolution.version : null,
        failures: 0,
        misses: 0,
        nextCheckAt: at(nextCheckDelay({ status: 'found' })),
      };
      break;
    }
    case 'unchanged':
      next = {
        failures: 0,
        misses: 0,
        nextCheckAt: at(nextCheckDelay({ status: 'found' })),
      };
      break;
    case 'none': {
      // `misses` counts the `none` answers since the last picture; an error or pending answer
      // in between does not reset it.
      const misses = prev.misses + 1;
      next = {
        status: 'none',
        kind: null,
        source: null,
        blobId: null,
        photoMailboxId: null,
        imageSha256: null,
        mimeType: null,
        providerVersion: null,
        failures: 0,
        misses,
        ...(resolution.reason === 'unauthenticated' ? { authMessageId: null } : {}),
        nextCheckAt: at(nextCheckDelay({ status: 'none', failures: misses - 1 })),
      };
      break;
    }
    case 'error':
      next = errorNext(prev, resolution, at);
      break;
    case 'pending':
      next = {
        ...(prev.status === 'found' ? {} : { status: 'pending' as const }),
        nextCheckAt: at(nextCheckDelay(resolution)),
      };
      break;
  }

  const merged: AvatarRow = { ...prev, ...next };
  const visible = isVisible(merged, options.switches);
  const imageChanged =
    merged.kind !== prev.kind ||
    merged.imageSha256 !== prev.imageSha256 ||
    merged.status !== prev.status;
  const feedChange = visible !== prev.visible || (visible && imageChanged);
  const [written] = await tx
    .update(avatarAddresses)
    .set({
      ...next,
      visible,
      ...(resolution.status !== 'skipped'
        ? { checkedAt: now, checkedSwitches: checkedSwitches }
        : {}),
      revision: feedChange ? prev.revision + 1 : prev.revision,
      updatedAt: sql`now()`,
    })
    .where(scope.where(avatarAddresses, eq(avatarAddresses.id, prev.id)))
    .returning();
  if (written && feedChange) pushAvatarChange(changes, written);
  return written ?? null;
}

function errorNext(
  prev: AvatarRow,
  resolution: { status: 'error'; code: string; retryAfterMs?: number },
  at: (delay: number) => Date,
): Partial<typeof avatarAddresses.$inferInsert> {
  // A found picture stays through transient errors; the check is retried with back-off.
  // `failures` counts errors since the last answer (pending answers in between keep it).
  const failures = prev.failures + 1;
  return {
    ...(prev.status === 'found' ? {} : { status: 'error' as const }),
    failures,
    nextCheckAt: at(
      nextCheckDelay({
        status: 'error',
        failures: failures - 1,
        ...(resolution.retryAfterMs !== undefined ? { retryAfterMs: resolution.retryAfterMs } : {}),
      }),
    ),
  };
}

/** Entry ids of the caller's map by key (a quick existence test for routes). */
export async function entryIdsByKey(
  db: Executor,
  owner: AvatarOwner,
  keys: readonly string[],
): Promise<Map<string, Id<'ava'>>> {
  if (keys.length === 0) return new Map();
  const rows = await db
    .select({ id: avatarAddresses.id, key: avatarAddresses.key })
    .from(avatarAddresses)
    .where(
      organizationScope(owner.organizationId).where(
        avatarAddresses,
        and(eq(avatarAddresses.userId, owner.userId), inArray(avatarAddresses.key, [...keys])),
      ),
    );
  return new Map(rows.map((row) => [row.key, row.id]));
}
