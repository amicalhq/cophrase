// SPDX-License-Identifier: AGPL-3.0-only

// One-time backfill of a user's `contact_addresses` from mail synced before contacts were
// recorded live: recipients of Sent mail ("sent to") and senders of inbound mail whose From was
// authenticated (never Spam, list mail or the user's own addresses).
//
// Once per user. The identity refresh (src/identities/job.ts) calls `backfillContactsOnce` on
// every run; a marker row in the user's own `contact_addresses` (`BACKFILL_MARKER`, which no
// reader treats as an address: it has no `@` and no counts) claims the work and records it done.
// The marker lives and dies with the counts: a rebuilt database loses both, so the backfill runs
// again after a restore. A claim older than an hour that never finished is taken over.
//
// Only mailboxes linked before live recording are scanned: `contactsSince` is the first time
// the identity scheduler ran in the organization (organization_settings `CONTACTS_SINCE_KEY`,
// set by `ensureContactsSince` at server start), and every mailbox created after it has had all
// its mail counted live.
//
// It is idempotent and safe beside live recording: counts and times merge with `greatest`,
// never by adding. Live recording counts each synced message once, so a live count is never
// below the true count of the synced mail the backfill sees, and the larger is right. Display
// names fill in only where none is stored.
//
// Each mailbox is read in pages on its `(mailbox_id, provider_message_id)` key with no
// transaction held; the rows are written in small transactions at the end.
import {
  organizationSettings,
  writeBatch,
  type Database,
  organizationScope,
  type ScopeOrganizationId,
} from '@cophrase/db';
import { eq, inArray, ne, sql } from 'drizzle-orm';
import { labels, mailboxes, sendAsAliases } from '../schema.ts';
import { rowsOf } from '../threads.ts';
import type { ContactOwner } from './record.ts';

/** The marker row's address: never a valid address (no `@`), so no reader matches it. */
export const BACKFILL_MARKER = '~contacts-backfill';
/** organization_settings key: when contacts started being recorded live (ISO time). */
export const CONTACTS_SINCE_KEY = 'mail.contacts_since';
/** A claim older than this that never finished is taken over. */
const CLAIM_TIMEOUT = '1 hour';

const MAX_ADDRESS = 320;
const MAX_NAME = 200;

interface Tally {
  sent: number;
  lastSent: Date | null;
  received: number;
  lastReceived: Date | null;
  name: string | null;
  nameAt: Date | null;
}

interface MessageRow {
  key: string;
  addresses: {
    from?: { name?: string; email: string } | null;
    to?: { name?: string; email: string }[];
    cc?: { name?: string; email: string }[];
    bcc?: { name?: string; email: string }[];
  };
  internalDate: Date | string;
  fromAuthenticated: boolean | null;
  list: boolean;
  sent: boolean;
  spam: boolean;
}

export interface BackfillOptions {
  /** Messages per read. Default 2000. */
  batchSize?: number;
  /** Rows per write transaction. Default 500. */
  writeSize?: number;
  signal?: AbortSignal;
}

export interface BackfillResult {
  mailboxes: number;
  messages: number;
  addresses: number;
}

/**
 * Records "contacts are recorded live from now" for every organization that has no such time
 * yet. One statement; the identity scheduler calls it on each round (the first round runs at
 * server start, before a mailbox can be linked in that run).
 */
export async function ensureContactsSince(db: Database): Promise<void> {
  await db.execute(sql`
    insert into public.organization_settings (organization_id, key, value)
    select o.id, ${CONTACTS_SINCE_KEY}, to_jsonb(now())
    from public.organizations o
    where not exists (select 1 from public.organization_settings s
      where s.organization_id = o.id and s.key = ${CONTACTS_SINCE_KEY})
    on conflict do nothing`);
}

/** When the organization's contacts started being recorded live (set now when missing). */
export async function contactsSince(
  db: Database,
  organizationId: ScopeOrganizationId,
): Promise<Date> {
  await db
    .insert(organizationSettings)
    .values(
      organizationScope(organizationId).values({
        key: CONTACTS_SINCE_KEY,
        value: new Date().toISOString(),
      }),
    )
    .onConflictDoNothing();
  const [row] = await db
    .select({ value: organizationSettings.value })
    .from(organizationSettings)
    .where(
      organizationScope(organizationId).where(
        organizationSettings,
        eq(organizationSettings.key, CONTACTS_SINCE_KEY),
      ),
    );
  const at = typeof row?.value === 'string' ? new Date(row.value) : new Date(NaN);
  return Number.isNaN(at.getTime()) ? new Date() : at;
}

/** Claims the user's backfill; false when it is done or another run holds a fresh claim. */
async function claim(db: Database, owner: ContactOwner): Promise<boolean> {
  const result = await db.execute(sql`
    insert into mail.contact_addresses (organization_id, user_id, address, display_name)
    values (${owner.organizationId}, ${owner.userId}, ${BACKFILL_MARKER}, 'running')
    on conflict (organization_id, user_id, address) do update
      set display_name = 'running', updated_at = now()
      where mail.contact_addresses.display_name = 'running'
        and mail.contact_addresses.updated_at < now() - ${CLAIM_TIMEOUT}::interval
    returning address`);
  return rowsOf(result).length > 0;
}

async function settle(db: Database, owner: ContactOwner, done: boolean): Promise<void> {
  await db.execute(
    done
      ? sql`update mail.contact_addresses set display_name = 'done', updated_at = now()
          where organization_id = ${owner.organizationId} and user_id = ${owner.userId}
            and address = ${BACKFILL_MARKER}`
      : sql`delete from mail.contact_addresses
          where organization_id = ${owner.organizationId} and user_id = ${owner.userId}
            and address = ${BACKFILL_MARKER}`,
  );
}

/** Runs the user's backfill unless it ran already; null when there was nothing to do. */
export async function backfillContactsOnce(
  db: Database,
  owner: ContactOwner,
  options: BackfillOptions = {},
): Promise<BackfillResult | null> {
  if (!(await claim(db, owner))) return null;
  try {
    const result = await backfillContacts(
      db,
      owner,
      await contactsSince(db, owner.organizationId),
      options,
    );
    await settle(db, owner, true);
    return result;
  } catch (error) {
    // Released, so the next refresh tries again.
    await settle(db, owner, false);
    throw error;
  }
}

/** Backfills from the user's mailboxes created before `since`. Idempotent; see the header. */
export async function backfillContacts(
  db: Database,
  owner: ContactOwner,
  since: Date,
  options: BackfillOptions = {},
): Promise<BackfillResult> {
  const batchSize = options.batchSize ?? 2000;
  const writeSize = options.writeSize ?? 500;
  const owned = await db
    .select({ id: mailboxes.id, address: mailboxes.address, createdAt: mailboxes.createdAt })
    .from(mailboxes)
    .where(
      organizationScope(owner.organizationId).where(
        mailboxes,
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, owner.userId),
        ne(mailboxes.status, 'removing'),
      ),
    );
  const scanned = owned.filter((mailbox) => mailbox.createdAt < since);
  const ownedIds = owned.map((mailbox) => mailbox.id);
  const aliases =
    ownedIds.length === 0
      ? []
      : await db
          .select({ address: sendAsAliases.address })
          .from(sendAsAliases)
          .where(
            organizationScope(owner.organizationId).where(
              sendAsAliases,
              inArray(sendAsAliases.mailboxId, ownedIds),
            ),
          );
  const self = new Set(
    [...owned, ...aliases].map((row) => row.address.trim().toLowerCase()).filter(Boolean),
  );

  const tallies = new Map<string, Tally>();
  const tally = (address: string): Tally | null => {
    const key = address.trim().toLowerCase();
    if (!key.includes('@') || key.length > MAX_ADDRESS || self.has(key)) return null;
    let entry = tallies.get(key);
    if (!entry) {
      entry = {
        sent: 0,
        lastSent: null,
        received: 0,
        lastReceived: null,
        name: null,
        nameAt: null,
      };
      tallies.set(key, entry);
    }
    return entry;
  };
  const noteName = (entry: Tally, name: string | undefined, at: Date) => {
    const clean = name?.trim().slice(0, MAX_NAME);
    if (clean && (!entry.nameAt || at >= entry.nameAt)) {
      entry.name = clean;
      entry.nameAt = at;
    }
  };
  const idList = (ids: readonly string[]) =>
    ids.length === 0
      ? sql`array[]::text[]`
      : sql`array[${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )}]::text[]`;

  let seen = 0;
  for (const mailbox of scanned) {
    const folders = await db
      .select({ id: labels.id, systemId: labels.systemId })
      .from(labels)
      .where(
        organizationScope(owner.organizationId).where(
          labels,
          eq(labels.mailboxId, mailbox.id),
          inArray(labels.systemId, ['sent', 'spam']),
        ),
      );
    const sentLabels = idList(folders.filter((f) => f.systemId === 'sent').map((f) => f.id));
    const spamLabels = idList(folders.filter((f) => f.systemId === 'spam').map((f) => f.id));
    let cursor: string | null = null;
    for (;;) {
      options.signal?.throwIfAborted();
      const result: unknown = await db.execute(sql`
        select m.provider_message_id as "key", m.addresses, m.internal_date as "internalDate",
          m.from_authenticated as "fromAuthenticated",
          (m.list_id is not null or m.unsubscribe is not null) as "list",
          exists (select 1 from mail.message_labels ml
            where ml.message_id = m.id and ml.label_id = any(${sentLabels})) as "sent",
          exists (select 1 from mail.message_labels ml
            where ml.message_id = m.id and ml.label_id = any(${spamLabels})) as "spam"
        from mail.messages m
        where m.organization_id = ${owner.organizationId} and m.mailbox_id = ${mailbox.id}
          and m.draft = false and m.deleted_at is null
          ${cursor === null ? sql`` : sql`and m.provider_message_id > ${cursor}`}
        order by m.provider_message_id
        limit ${batchSize}`);
      const rows = rowsOf<MessageRow>(result);
      for (const row of rows) {
        const at = new Date(row.internalDate);
        const { from, to = [], cc = [], bcc = [] } = row.addresses ?? {};
        if (row.sent) {
          for (const recipient of [...to, ...cc, ...bcc]) {
            const entry = tally(recipient.email);
            if (!entry) continue;
            entry.sent += 1;
            if (!entry.lastSent || at > entry.lastSent) entry.lastSent = at;
            noteName(entry, recipient.name, at);
          }
        } else if (from && row.fromAuthenticated === true && !row.spam && !row.list) {
          const entry = tally(from.email);
          if (!entry) continue;
          entry.received += 1;
          if (!entry.lastReceived || at > entry.lastReceived) entry.lastReceived = at;
          noteName(entry, from.name, at);
        }
      }
      seen += rows.length;
      if (rows.length < batchSize) break;
      cursor = rows.at(-1)!.key;
    }
  }

  const entries = [...tallies.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  for (let i = 0; i < entries.length; i += writeSize) {
    options.signal?.throwIfAborted();
    const chunk = entries.slice(i, i + writeSize);
    await writeBatch(
      db,
      (tx) =>
        tx.execute(sql`
          insert into mail.contact_addresses (organization_id, user_id, address, display_name,
            sent_count, last_sent_at, received_count, last_received_at)
          values ${sql.join(
            chunk.map(
              ([address, t]) =>
                sql`(${owner.organizationId}, ${owner.userId}, ${address}, ${t.name}, ${t.sent},
                  ${t.lastSent?.toISOString() ?? null}::timestamptz, ${t.received},
                  ${t.lastReceived?.toISOString() ?? null}::timestamptz)`,
            ),
            sql`, `,
          )}
          on conflict (organization_id, user_id, address) do update set
            sent_count = greatest(mail.contact_addresses.sent_count, excluded.sent_count),
            last_sent_at = greatest(mail.contact_addresses.last_sent_at, excluded.last_sent_at),
            received_count = greatest(mail.contact_addresses.received_count,
              excluded.received_count),
            last_received_at = greatest(mail.contact_addresses.last_received_at,
              excluded.last_received_at),
            display_name = coalesce(mail.contact_addresses.display_name, excluded.display_name),
            updated_at = now()`),
      { label: 'mail.contacts.backfill' },
    );
  }
  return { mailboxes: scanned.length, messages: seen, addresses: entries.length };
}
