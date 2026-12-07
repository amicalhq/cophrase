// SPDX-License-Identifier: AGPL-3.0-only

// Address-level contact stats (`mail.contact_addresses`, per organization, user and lowercased
// address): what autocomplete ranks on and what the screener treats as "known".
//
// - `recordSent`: the user sent to these addresses (synced Sent mail, or a send that just
//   succeeded). Raises `sent_count` and `last_sent_at`.
// - `recordReceived`: authenticated inbound mail from these addresses. Raises `received_count`
//   and `last_received_at`. Callers pass only senders whose From was authenticated: display
//   names and counts must not be steerable by forged mail.
//
// Both keep the latest display name seen (sender-controlled: escape it wherever it is shown or
// substituted) and never touch `hidden_at`.
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';

export interface ContactOwner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

export interface ContactRecord {
  address: string;
  /** Display name from the header, when present. */
  name?: string | null;
  /** Messages this entry stands for (default 1). */
  count?: number;
  at: Date;
}

/** Longest address stored. */
const MAX_ADDRESS = 320;
/** Longest display name stored. */
const MAX_NAME = 200;

interface Merged {
  address: string;
  name: string | null;
  count: number;
  at: Date;
}

/** Lowercases, drops invalid and over-long addresses, and merges repeats (latest name wins). */
function merge(records: readonly ContactRecord[]): Merged[] {
  const byAddress = new Map<string, Merged>();
  for (const record of records) {
    const address = record.address.trim().toLowerCase();
    if (!address.includes('@') || address.length > MAX_ADDRESS) continue;
    const name = record.name?.trim().slice(0, MAX_NAME) || null;
    const count = Math.max(1, Math.floor(record.count ?? 1));
    const entry = byAddress.get(address);
    if (!entry) {
      byAddress.set(address, { address, name, count, at: record.at });
      continue;
    }
    entry.count += count;
    if (record.at >= entry.at) {
      entry.at = record.at;
      if (name) entry.name = name;
    } else if (!entry.name) {
      entry.name = name;
    }
  }
  // A stable order keeps concurrent upserts from deadlocking on each other's rows.
  return [...byAddress.values()].sort((a, b) => (a.address < b.address ? -1 : 1));
}

/** The user sent mail to these addresses. */
export async function recordSent(
  tx: Executor,
  owner: ContactOwner,
  records: readonly ContactRecord[],
): Promise<void> {
  const rows = merge(records);
  if (rows.length === 0) return;
  await tx.execute(sql`
    insert into mail.contact_addresses
      (organization_id, user_id, address, display_name, sent_count, last_sent_at)
    values ${sql.join(
      rows.map(
        (row) =>
          sql`(${owner.organizationId}, ${owner.userId}, ${row.address}, ${row.name}, ${row.count}, ${row.at.toISOString()}::timestamptz)`,
      ),
      sql`, `,
    )}
    on conflict (organization_id, user_id, address) do update set
      sent_count = mail.contact_addresses.sent_count + excluded.sent_count,
      last_sent_at = greatest(mail.contact_addresses.last_sent_at, excluded.last_sent_at),
      display_name = case
        when excluded.display_name is not null
          and (mail.contact_addresses.display_name is null
            or excluded.last_sent_at >= greatest(
              coalesce(mail.contact_addresses.last_sent_at, '-infinity'),
              coalesce(mail.contact_addresses.last_received_at, '-infinity')))
        then excluded.display_name
        else mail.contact_addresses.display_name end,
      updated_at = now()`);
}

/** Authenticated mail arrived from these addresses. */
export async function recordReceived(
  tx: Executor,
  owner: ContactOwner,
  records: readonly ContactRecord[],
): Promise<void> {
  const rows = merge(records);
  if (rows.length === 0) return;
  await tx.execute(sql`
    insert into mail.contact_addresses
      (organization_id, user_id, address, display_name, received_count, last_received_at)
    values ${sql.join(
      rows.map(
        (row) =>
          sql`(${owner.organizationId}, ${owner.userId}, ${row.address}, ${row.name}, ${row.count}, ${row.at.toISOString()}::timestamptz)`,
      ),
      sql`, `,
    )}
    on conflict (organization_id, user_id, address) do update set
      received_count = mail.contact_addresses.received_count + excluded.received_count,
      last_received_at = greatest(mail.contact_addresses.last_received_at, excluded.last_received_at),
      display_name = case
        when excluded.display_name is not null
          and (mail.contact_addresses.display_name is null
            or excluded.last_received_at >= greatest(
              coalesce(mail.contact_addresses.last_sent_at, '-infinity'),
              coalesce(mail.contact_addresses.last_received_at, '-infinity')))
        then excluded.display_name
        else mail.contact_addresses.display_name end,
      updated_at = now()`);
}
