// SPDX-License-Identifier: AGPL-3.0-only

// Ingest's part of the avatar pipeline (called from src/hooks.ts in the ingest transaction):
// newly stored mail adds `pending` map entries for its addresses and, when its From
// authenticated outside Spam, for the exact From domain. A new entry makes sure the
// workspace's `mail.avatars` job is due now (one keyed job per workspace, so entries dedupe
// by key and jobs by workspace). Nothing is fetched here.
//
// - Inbound mail: the sender's address; its exact domain when the From authenticated and the
//   message is not in Spam (the job checks the rest of brand eligibility). Spam adds nothing.
// - The user's own sent mail: its From (the user's own photo) and every recipient (composer
//   chips and calendar attendees show them).
import { avatarDomainOf } from '@cophrase/contracts';
import {
  organizationScope,
  scopedValues,
  trustedScope,
  type ScopeOrganizationId,
  type Transaction,
} from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { sql } from 'drizzle-orm';
import type { IngestEvent } from '../hooks.ts';
import { avatarAddresses } from '../schema.ts';
import { ensureKeyedJobTx } from '../sync/schedule.ts';
import { AVATAR_JOB_KIND } from './source.ts';

/** Longest key kept (an address is at most 320 characters). */
export const AVATAR_KEY_MAX = 320;
const ADDRESS = /^[^\s@<>()",;:\\[\]]{1,64}@[a-z0-9.-]{1,253}$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface AvatarKeySighting {
  key: string;
  at: Date;
  /** Domain keys: an authenticated message from the domain outside Spam. */
  authMessageId?: Id<'msg'>;
}

/** The address as a map key, or null when it is not a plain address. */
export function addressKey(address: string | null | undefined): string | null {
  const key = (address ?? '').trim().toLowerCase();
  return key.length <= AVATAR_KEY_MAX && ADDRESS.test(key) ? key : null;
}

/** The exact domain of an address as a map key, or null. */
export function domainKey(address: string | null | undefined): string | null {
  const key = addressKey(address);
  if (!key) return null;
  const domain = avatarDomainOf(key);
  return DOMAIN.test(domain) ? domain : null;
}

/** Keeps the newest sighting per key (and the newest authenticated message for a domain). */
function merge(sightings: readonly AvatarKeySighting[]): AvatarKeySighting[] {
  const byKey = new Map<string, AvatarKeySighting>();
  for (const sighting of sightings) {
    const seen = byKey.get(sighting.key);
    if (!seen || seen.at < sighting.at) {
      byKey.set(sighting.key, {
        ...sighting,
        ...(!sighting.authMessageId && seen?.authMessageId
          ? { authMessageId: seen.authMessageId }
          : {}),
      });
    } else if (!seen.authMessageId && sighting.authMessageId) {
      seen.authMessageId = sighting.authMessageId;
    }
  }
  return [...byKey.values()];
}

/**
 * Adds `pending` entries for new keys and moves `last_seen_at` of known ones forward (at most
 * once a day per key, so busy senders cost no write per message). Returns how many entries are
 * new. An entry with no authenticated message yet takes one and is checked again at once.
 */
export async function recordAvatarKeys(
  tx: Transaction,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  sightings: readonly AvatarKeySighting[],
): Promise<number> {
  const merged = merge(sightings);
  if (merged.length === 0) return 0;
  let inserted = 0;
  for (let start = 0; start < merged.length; start += 500) {
    const chunk = merged.slice(start, start + 500);
    const rows = await tx
      .insert(avatarAddresses)
      .values(
        scopedValues(
          organizationScope(owner.organizationId),
          chunk.map((sighting) => ({
            id: newId('ava'),
            userId: owner.userId,
            key: sighting.key,
            lastSeenAt: sighting.at,
            authMessageId: sighting.authMessageId ?? null,
          })),
        ),
      )
      .onConflictDoUpdate({
        target: [avatarAddresses.organizationId, avatarAddresses.userId, avatarAddresses.key],
        set: {
          lastSeenAt: sql`greatest(${avatarAddresses.lastSeenAt}, excluded.last_seen_at)`,
          authMessageId: sql`case when excluded.auth_message_id is not null
            and (${avatarAddresses.authMessageId} is null or excluded.last_seen_at >= ${avatarAddresses.lastSeenAt})
            then excluded.auth_message_id else ${avatarAddresses.authMessageId} end`,
          nextCheckAt: sql`case when excluded.auth_message_id is not null
            and ${avatarAddresses.authMessageId} is null and ${avatarAddresses.status} <> 'found'
            then now() else ${avatarAddresses.nextCheckAt} end`,
          updatedAt: sql`now()`,
        },
        setWhere: sql`excluded.last_seen_at > ${avatarAddresses.lastSeenAt} + interval '1 day'
          or (excluded.auth_message_id is not null and ${avatarAddresses.authMessageId} is null)`,
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    inserted += rows.filter((row) => row.inserted).length;
  }
  return inserted;
}

/** Makes sure the workspace's avatar job is due now. */
export function ensureAvatarJobTx(
  tx: Transaction,
  organizationId: Id<'org'>,
  runAt: Date = new Date(),
): Promise<void> {
  return ensureKeyedJobTx(
    tx,
    AVATAR_JOB_KIND,
    { field: 'organizationId', value: organizationId },
    organizationId,
    { runAt },
  );
}

/** Sightings of an ingest batch (see the file comment). */
export function ingestSightings(event: IngestEvent, kind: 'inbound' | 'sent'): AvatarKeySighting[] {
  const out: AvatarKeySighting[] = [];
  for (const message of event.messages) {
    if (message.folders.includes('spam')) continue;
    // A message without a usable date still counts as seen now: avatar bookkeeping must never
    // fail the ingest transaction it runs in.
    const date = message.internalDate as Date | undefined;
    const at = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    if (kind === 'inbound') {
      const key = addressKey(message.from?.email);
      if (!key) continue;
      out.push({ key, at });
      const domain = message.fromAuthenticated === true ? domainKey(key) : null;
      if (domain) out.push({ key: domain, at, authMessageId: message.messageId });
      continue;
    }
    for (const address of [message.from, ...message.to, ...message.cc, ...message.bcc]) {
      const key = addressKey(address?.email);
      if (key) out.push({ key, at });
    }
  }
  return out;
}

export async function avatarsOnIngest(
  tx: Transaction,
  event: IngestEvent,
  kind: 'inbound' | 'sent',
): Promise<void> {
  const sightings = ingestSightings(event, kind);
  if (sightings.length === 0) return;
  const organizationId = trustedScope(event.mailbox.organizationId);
  const added = await recordAvatarKeys(tx, { organizationId, userId: event.userId }, sightings);
  if (added > 0) await ensureAvatarJobTx(tx, organizationId);
}
