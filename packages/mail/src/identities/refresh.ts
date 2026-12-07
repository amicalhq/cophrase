// SPDX-License-Identifier: AGPL-3.0-only

// Applies a mailbox's identities as the provider lists them (Gmail `sendAs`, accepted aliases
// only; the Graph primary address; the IMAP mailbox address) to `send_as_aliases`, in one
// transaction:
//
// - listed addresses become (or stay) `provider` aliases with the provider's name, reply-to,
//   primary and default flags; a user identity the provider now lists becomes a provider alias;
// - provider aliases no longer listed are removed, with their imported signatures, after drafts
//   and mailbox defaults are detached (references.ts). One a queued or sending draft still uses
//   is kept as unverified until the next refresh finds it unused;
// - user identities (IMAP) are never touched otherwise;
// - provider signatures (Gmail send-as) are imported read-only through the reader sanitizer
//   (`sanitizeImportedSignature`) as `signatures` rows of the mailbox owner; a new one becomes
//   its alias's default signature unless the alias already has one. Without a sanitizer,
//   signatures are left as they are.
//
// Every query is scoped by organization and mailbox.
import { organizationScope } from '@cophrase/db';
import type { Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { ProviderIdentity } from '@cophrase/mail-providers';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ENTITY, toSendAsAlias, toSignature, type SendAsAliasRow } from '../mappers.ts';
import type { SanitizeFn } from '../options.ts';
import { sanitizeImportedSignature } from '../quote/imported.ts';
import { sendAsAliases, signatures } from '../schema.ts';
import {
  clearDefaultAlias,
  clearDefaultSignature,
  detachDrafts,
  idsInSendingDrafts,
  type RecordChange,
} from './references.ts';

export interface RefreshMailbox {
  id: Id<'mbx'>;
  organizationId: Id<'org'>;
  address: string;
  displayName: string | null;
  /** The owner of a personal mailbox; imported signatures are theirs. */
  ownerUserId: Id<'usr'> | null;
}

/** The mailbox's own address as its only identity (providers that list none). */
export function primaryIdentity(mailbox: RefreshMailbox): ProviderIdentity {
  return {
    address: mailbox.address,
    displayName: mailbox.displayName,
    replyTo: null,
    isPrimary: true,
    isDefault: true,
    verified: true,
  };
}

const MAX_ADDRESS = 320;
const MAX_NAME = 200;

const clean = (value: string | null | undefined, max: number) => {
  // eslint-disable-next-line no-control-regex -- header values: control characters are removed
  const text = (value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text === '' ? null : text.slice(0, max);
};

/** One entry per address (first wins), valid addresses only, exactly one primary. */
export function normalizeIdentities(
  mailbox: RefreshMailbox,
  listed: readonly ProviderIdentity[],
): ProviderIdentity[] {
  const seen = new Set<string>();
  const out: ProviderIdentity[] = [];
  for (const identity of listed) {
    const address = clean(identity.address, MAX_ADDRESS);
    if (!address || !/^[^@\s]+@[^@\s]+$/.test(address)) continue;
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const replyTo = clean(identity.replyTo, MAX_ADDRESS);
    out.push({
      ...identity,
      address,
      displayName: clean(identity.displayName, MAX_NAME),
      replyTo: replyTo && /^[^@\s]+@[^@\s]+$/.test(replyTo) ? replyTo : null,
    });
  }
  const self = mailbox.address.toLowerCase();
  const primary =
    out.find((identity) => identity.isPrimary) ??
    out.find((identity) => identity.address.toLowerCase() === self);
  for (const identity of out) identity.isPrimary = identity === primary;
  if (!out.some((identity) => identity.isDefault) && primary) primary.isDefault = true;
  return out;
}

export interface RefreshResult {
  added: number;
  updated: number;
  removed: number;
  /** Vanished aliases kept (unverified) because a send still uses them. */
  kept: number;
  /** The list lacked the mailbox's own address: it was added and nothing was removed. */
  incomplete: boolean;
}

export async function applyIdentities(
  tx: Transaction,
  mailbox: RefreshMailbox,
  listed: readonly ProviderIdentity[],
  record: RecordChange,
  sanitize: SanitizeFn | undefined,
): Promise<RefreshResult> {
  const result: RefreshResult = { added: 0, updated: 0, removed: 0, kept: 0, incomplete: false };
  // A list without the mailbox's own address is empty or partial (a provider hiccup): the
  // primary address is added and nothing is removed this run.
  const self = mailbox.address.trim().toLowerCase();
  result.incomplete = !normalizeIdentities(mailbox, listed).some(
    (identity) => identity.address.toLowerCase() === self,
  );
  const identities = normalizeIdentities(
    mailbox,
    result.incomplete ? [primaryIdentity(mailbox), ...listed] : listed,
  );
  const existing = await tx
    .select()
    .from(sendAsAliases)
    .where(
      organizationScope(mailbox.organizationId).where(
        sendAsAliases,
        eq(sendAsAliases.mailboxId, mailbox.id),
      ),
    )
    .orderBy(sendAsAliases.id)
    .for('update');
  const byAddress = new Map(existing.map((row) => [row.address.toLowerCase(), row]));
  const recordAlias = (row: SendAsAliasRow) =>
    record({
      scopeType: 'mailbox',
      scopeId: row.mailboxId,
      entity: ENTITY.sendAsAlias,
      entityId: row.id,
      op: 'upsert',
      revision: row.revision,
      data: toSendAsAlias(row),
    });

  const current = new Map<string, SendAsAliasRow>();
  for (const identity of identities) {
    const key = identity.address.toLowerCase();
    const row = byAddress.get(key);
    const fields = {
      address: identity.address,
      displayName: identity.displayName,
      replyTo: identity.replyTo,
      isPrimary: identity.isPrimary,
      isDefault: identity.isDefault,
      verified: true,
      source: 'provider' as const,
    };
    if (!row) {
      const [inserted] = await tx
        .insert(sendAsAliases)
        .values(
          organizationScope(mailbox.organizationId).values({
            id: newId('sas'),
            mailboxId: mailbox.id,
            ...fields,
            revision: 1,
          }),
        )
        .returning();
      recordAlias(inserted!);
      current.set(key, inserted!);
      result.added += 1;
      continue;
    }
    const same =
      row.address === fields.address &&
      row.displayName === fields.displayName &&
      row.replyTo === fields.replyTo &&
      row.isPrimary === fields.isPrimary &&
      row.isDefault === fields.isDefault &&
      row.verified &&
      row.source === 'provider';
    if (same) {
      current.set(key, row);
      continue;
    }
    const [updated] = await tx
      .update(sendAsAliases)
      .set({ ...fields, revision: row.revision + 1, updatedAt: sql`now()` })
      .where(eq(sendAsAliases.id, row.id))
      .returning();
    recordAlias(updated!);
    current.set(key, updated!);
    result.updated += 1;
  }

  // Provider aliases the provider no longer lists.
  const gone = result.incomplete
    ? []
    : existing.filter(
        (row) => row.source === 'provider' && !current.has(row.address.toLowerCase()),
      );
  if (gone.length > 0) {
    const goneIds = gone.map((row) => row.id);
    const goneSignatures = await tx
      .select({ id: signatures.id, aliasId: signatures.aliasId })
      .from(signatures)
      .where(
        organizationScope(mailbox.organizationId).where(
          signatures,
          inArray(signatures.aliasId, goneIds),
        ),
      );
    const busyAliases = await idsInSendingDrafts(tx, mailbox.organizationId, 'alias', goneIds);
    const busySignatures = await idsInSendingDrafts(
      tx,
      mailbox.organizationId,
      'signature',
      goneSignatures.map((row) => row.id),
    );
    const busy = new Set<Id<'sas'>>(busyAliases);
    for (const row of goneSignatures) if (busySignatures.has(row.id)) busy.add(row.aliasId!);
    const removable = gone.filter((row) => !busy.has(row.id));
    const kept = gone.filter((alias) => busy.has(alias.id));
    // A kept alias is no longer anyone's default for new mail.
    await clearDefaultAlias(
      tx,
      mailbox.organizationId,
      kept.map((row) => row.id),
      record,
    );
    for (const row of kept) {
      result.kept += 1;
      if (!row.verified && !row.isPrimary && !row.isDefault) continue;
      const [updated] = await tx
        .update(sendAsAliases)
        .set({
          verified: false,
          isPrimary: false,
          isDefault: false,
          revision: row.revision + 1,
          updatedAt: sql`now()`,
        })
        .where(eq(sendAsAliases.id, row.id))
        .returning();
      recordAlias(updated!);
    }
    if (removable.length > 0) {
      const ids = removable.map((row) => row.id);
      const signatureIds = goneSignatures
        .filter((row) => ids.includes(row.aliasId!))
        .map((row) => row.id);
      await detachDrafts(tx, mailbox.organizationId, 'alias', ids, record);
      await detachDrafts(tx, mailbox.organizationId, 'signature', signatureIds, record);
      await clearDefaultSignature(tx, mailbox.organizationId, signatureIds, record);
      await clearDefaultAlias(tx, mailbox.organizationId, ids, record);
      const deletedSignatures =
        signatureIds.length === 0
          ? []
          : await tx.delete(signatures).where(inArray(signatures.id, signatureIds)).returning({
              id: signatures.id,
              userId: signatures.userId,
              revision: signatures.revision,
            });
      for (const signature of deletedSignatures) {
        record({
          scopeType: 'user',
          scopeId: signature.userId,
          entity: ENTITY.signature,
          entityId: signature.id,
          op: 'delete',
          revision: signature.revision + 1,
        });
      }
      await tx.delete(sendAsAliases).where(inArray(sendAsAliases.id, ids));
      for (const row of removable) {
        record({
          scopeType: 'mailbox',
          scopeId: row.mailboxId,
          entity: ENTITY.sendAsAlias,
          entityId: row.id,
          op: 'delete',
          revision: row.revision + 1,
        });
      }
      result.removed += removable.length;
    }
  }

  // An incomplete list says nothing reliable about signatures either.
  if (sanitize && mailbox.ownerUserId && !result.incomplete) {
    await importSignatures(tx, mailbox, mailbox.ownerUserId, identities, current, record, sanitize);
  }
  return result;
}

/** Provider signatures as read-only `signatures` rows, one per alias that has one. */
async function importSignatures(
  tx: Transaction,
  mailbox: RefreshMailbox,
  userId: Id<'usr'>,
  identities: readonly ProviderIdentity[],
  aliases: ReadonlyMap<string, SendAsAliasRow>,
  record: RecordChange,
  sanitize: SanitizeFn,
): Promise<void> {
  const aliasIds = [...aliases.values()].map((row) => row.id);
  if (aliasIds.length === 0) return;
  const stored = await tx
    .select()
    .from(signatures)
    .where(
      organizationScope(mailbox.organizationId).where(
        signatures,
        inArray(signatures.aliasId, aliasIds),
      ),
    )
    .for('update');
  const byAlias = new Map(stored.map((row) => [row.aliasId!, row]));
  const recordSignature = (row: typeof signatures.$inferSelect) =>
    record({
      scopeType: 'user',
      scopeId: row.userId,
      entity: ENTITY.signature,
      entityId: row.id,
      op: 'upsert',
      revision: row.revision,
      data: toSignature(row),
    });

  const emptied: (typeof signatures.$inferSelect)[] = [];
  for (const identity of identities) {
    const alias = aliases.get(identity.address.toLowerCase());
    if (!alias) continue;
    const html = identity.signatureHtml
      ? sanitizeImportedSignature(sanitize, identity.signatureHtml).trim()
      : '';
    const existing = byAlias.get(alias.id);
    const name = identity.address;
    if (html === '') {
      if (existing) emptied.push(existing);
      continue;
    }
    if (!existing) {
      const [inserted] = await tx
        .insert(signatures)
        .values(
          organizationScope(mailbox.organizationId).values({
            id: newId('sig'),
            userId,
            name,
            source: 'provider',
            aliasId: alias.id,
            doc: null,
            html,
            attachments: [],
            revision: 1,
          }),
        )
        .returning();
      recordSignature(inserted!);
      // The alias row may have changed above (a default cleared): update from the stored row.
      const [updated] = await tx
        .update(sendAsAliases)
        .set({
          defaultSignatureId: inserted!.id,
          revision: sql`${sendAsAliases.revision} + 1`,
          updatedAt: sql`now()`,
        })
        .where(and(eq(sendAsAliases.id, alias.id), isNull(sendAsAliases.defaultSignatureId)))
        .returning();
      if (updated) {
        record({
          scopeType: 'mailbox',
          scopeId: updated.mailboxId,
          entity: ENTITY.sendAsAlias,
          entityId: updated.id,
          op: 'upsert',
          revision: updated.revision,
          data: toSendAsAlias(updated),
        });
      }
      continue;
    }
    if (existing.html === html && existing.name === name) continue;
    const [updated] = await tx
      .update(signatures)
      .set({ html, name, revision: existing.revision + 1, updatedAt: sql`now()` })
      .where(eq(signatures.id, existing.id))
      .returning();
    recordSignature(updated!);
  }

  // Aliases whose provider signature was removed: drop the import unless a send still uses it.
  if (emptied.length > 0) {
    const busy = await idsInSendingDrafts(
      tx,
      mailbox.organizationId,
      'signature',
      emptied.map((row) => row.id),
    );
    const ids = emptied.filter((row) => !busy.has(row.id)).map((row) => row.id);
    if (ids.length > 0) {
      await detachDrafts(tx, mailbox.organizationId, 'signature', ids, record);
      await clearDefaultSignature(tx, mailbox.organizationId, ids, record);
      await tx.delete(signatures).where(inArray(signatures.id, ids));
      for (const row of emptied.filter((signature) => ids.includes(signature.id))) {
        record({
          scopeType: 'user',
          scopeId: row.userId,
          entity: ENTITY.signature,
          entityId: row.id,
          op: 'delete',
          revision: row.revision + 1,
        });
      }
    }
  }
}
