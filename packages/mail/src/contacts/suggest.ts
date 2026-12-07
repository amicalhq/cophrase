// SPDX-License-Identifier: AGPL-3.0-only

// Autocomplete over the user's `contact_addresses` (per organization and user). An address
// matches when the query occurs in it or in its name (case-insensitive): the name the user saved
// in a provider contact, else the last display name seen. A saved contact is suggested before any
// mail was exchanged with it. Ranking:
//
// 1. addresses the user has sent to, before addresses only received from;
// 2. within each tier, frecency: the tier's count weighted by how recent the last contact was
//    (halved every 30 days), so a frequent correspondent from last year yields to this week's;
// 3. then the latest contact, then the address.
//
// Never suggested: hidden addresses ("Remove from suggestions") and blocked senders (an address
// block, or a domain block the address has no allow of its own against, as the screener reads
// sender preferences). Spam senders never get a received count (contacts/hooks.ts, backfill.ts).
// One indexed read of the user's sender preferences, then one statement over their contacts.
import { organizationScope } from '@cophrase/db';
import type { ContactSuggestion } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, isNotNull } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { senderPreferences } from '../schema.ts';
import { rowsOf } from '../threads.ts';

export interface SuggestOwner {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
}

/** Recency half-life of the frecency score. */
const HALF_LIFE_DAYS = 30;

const textArray = (values: readonly string[]) =>
  values.length === 0
    ? sql`array[]::text[]`
    : sql`array[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )}]::text[]`;

/** Blocked addresses and domains, and addresses allowed against a domain block. */
async function screenerLists(db: Executor, owner: SuggestOwner) {
  const rows = await db
    .select({
      matchType: senderPreferences.matchType,
      matchValue: senderPreferences.matchValue,
      screener: senderPreferences.screener,
    })
    .from(senderPreferences)
    .where(
      organizationScope(owner.organizationId).where(
        senderPreferences,
        eq(senderPreferences.userId, owner.userId),
        isNotNull(senderPreferences.screener),
      ),
    );
  const blockedAddresses: string[] = [];
  const blockedDomains: string[] = [];
  const allowedAddresses: string[] = [];
  for (const row of rows) {
    if (row.matchType === 'domain') {
      if (row.screener === 'block') blockedDomains.push(row.matchValue);
    } else if (row.screener === 'block') {
      blockedAddresses.push(row.matchValue);
    } else {
      allowedAddresses.push(row.matchValue);
    }
  }
  return { blockedAddresses, blockedDomains, allowedAddresses };
}

export async function suggestContacts(
  db: Executor,
  owner: SuggestOwner,
  query: { q: string; limit: number },
): Promise<ContactSuggestion[]> {
  const q = query.q.trim().toLowerCase();
  const lists = await screenerLists(db, owner);
  const matches =
    q === ''
      ? sql`true`
      : sql`(strpos(c.address, ${q}) > 0 or strpos(lower(coalesce(c.saved_name, c.display_name, '')), ${q}) > 0)`;
  const blocked =
    lists.blockedAddresses.length + lists.blockedDomains.length === 0
      ? sql`false`
      : sql`(c.address = any(${textArray(lists.blockedAddresses)})
          or (split_part(c.address, '@', 2) = any(${textArray(lists.blockedDomains)})
            and not c.address = any(${textArray(lists.allowedAddresses)})))`;
  // count × 0.5^((now − last) / half-life) ranks like ln(count) + ln 2 × last / half-life (the
  // `now` factor is common to every row), which is cheap in float8.
  const perSecond = Math.LN2 / (HALF_LIFE_DAYS * 86_400);
  const frecency = (count: string, last: string) =>
    sql`ln(greatest(${sql.raw(count)}, 1)::float8)
      + coalesce(extract(epoch from ${sql.raw(last)})::float8, 0) * ${perSecond}::float8`;
  const result = await db.execute(sql`
    select c.address, coalesce(c.saved_name, c.display_name) as "name", c.sent_count as "sentCount",
      c.received_count as "receivedCount",
      greatest(c.last_sent_at, c.last_received_at) as "lastContactedAt"
    from mail.contact_addresses c
    where c.organization_id = ${owner.organizationId} and c.user_id = ${owner.userId}
      and c.hidden_at is null
      and (c.sent_count > 0 or c.received_count > 0 or c.saved_name is not null)
      and ${matches} and not ${blocked}
    order by (c.sent_count > 0) desc,
      case when c.sent_count > 0
        then ${frecency('c.sent_count', 'c.last_sent_at')}
        else ${frecency('c.received_count', 'c.last_received_at')} end desc,
      greatest(c.last_sent_at, c.last_received_at) desc nulls last,
      c.address
    limit ${query.limit}`);
  return rowsOf<{
    address: string;
    name: string | null;
    sentCount: number;
    receivedCount: number;
    lastContactedAt: Date | string | null;
  }>(result).map((row) => ({
    address: row.address,
    name: row.name,
    sentCount: Number(row.sentCount),
    receivedCount: Number(row.receivedCount),
    lastContactedAt:
      row.lastContactedAt === null ? null : new Date(row.lastContactedAt).toISOString(),
  }));
}
