// SPDX-License-Identifier: AGPL-3.0-only

// Sender preferences as decisions: per user, an address row and a domain row may both exist;
// each field (`screener`, `priority`, `remoteImages`) takes the most specific non-null value,
// so "always load images from ana@corp.example" does not undo "allow corp.example" in the
// screener. Addresses and domains are lowercased.
import { organizationScope } from '@cophrase/db';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { eq, gt, inArray } from 'drizzle-orm';
import { contactAddresses, senderPreferences } from '../schema.ts';

export interface SenderDecision {
  screener: 'allow' | 'block' | null;
  priority: 'vip' | 'normal' | 'low' | null;
  remoteImages: 'allow' | 'block' | null;
}

/** Every sender query is scoped to one user in one organization. */
export interface SenderOwner {
  userId: Id<'usr'>;
  organizationId: ScopeOrganizationId;
}

const NONE: SenderDecision = { screener: null, priority: null, remoteImages: null };

export function domainOf(address: string): string {
  const at = address.lastIndexOf('@');
  return at === -1 ? '' : address.slice(at + 1).toLowerCase();
}

/** Decisions for `addresses` (lowercased keys); senders without rows get all-null decisions. */
export async function senderDecisions(
  db: Executor,
  owner: SenderOwner,
  addresses: readonly string[],
): Promise<Map<string, SenderDecision>> {
  const senders = [...new Set(addresses.map((address) => address.toLowerCase()))].filter(Boolean);
  const out = new Map<string, SenderDecision>();
  if (senders.length === 0) return out;
  const domains = [...new Set(senders.map(domainOf))].filter(Boolean);
  const rows = await db
    .select({
      matchType: senderPreferences.matchType,
      matchValue: senderPreferences.matchValue,
      screener: senderPreferences.screener,
      priority: senderPreferences.priority,
      remoteImages: senderPreferences.remoteImages,
    })
    .from(senderPreferences)
    .where(
      organizationScope(owner.organizationId).where(
        senderPreferences,
        eq(senderPreferences.userId, owner.userId),
        inArray(senderPreferences.matchValue, [...senders, ...domains]),
      ),
    );
  const byAddress = new Map<string, SenderDecision>();
  const byDomain = new Map<string, SenderDecision>();
  for (const row of rows) {
    (row.matchType === 'address' ? byAddress : byDomain).set(row.matchValue, row);
  }
  for (const sender of senders) {
    const address = byAddress.get(sender) ?? NONE;
    const domain = byDomain.get(domainOf(sender)) ?? NONE;
    out.set(sender, {
      screener: address.screener ?? domain.screener,
      priority: address.priority ?? domain.priority,
      remoteImages: address.remoteImages ?? domain.remoteImages,
    });
  }
  return out;
}

/** Addresses among `addresses` the user has sent mail to (`contact_addresses`). */
export async function sentToAddresses(
  db: Executor,
  owner: SenderOwner,
  addresses: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(addresses.map((address) => address.toLowerCase()))].filter(Boolean);
  if (unique.length === 0) return new Set();
  const rows = await db
    .select({ address: contactAddresses.address })
    .from(contactAddresses)
    .where(
      organizationScope(owner.organizationId).where(
        contactAddresses,
        eq(contactAddresses.userId, owner.userId),
        inArray(contactAddresses.address, unique),
        gt(contactAddresses.sentCount, 0),
      ),
    );
  return new Set(rows.map((row) => row.address));
}
