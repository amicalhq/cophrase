// SPDX-License-Identifier: AGPL-3.0-only

// Contacts' hook handlers (src/hooks.ts): recipients of the user's mail count as "sent to" (the
// screener's known senders and autocomplete's ranking), once per sent message: at send
// (`onSent`), and at sync only for mail no draft here already counted (`onSyncedSent`).
// Authenticated senders of inbound mail count as "received from" (`onInbound`).
import { trustedScope } from '@cophrase/db';
import type { Transaction } from '@cophrase/db';
import { sql } from 'drizzle-orm';
import type { IngestEvent, SentEvent } from '../hooks.ts';
import { rowsOf } from '../threads.ts';
import { recordReceived, recordSent, type ContactRecord } from './record.ts';
import { delegatedMailboxIds } from '../access-hooks.ts';

/** A draft was sent: its recipients, one record per occurrence. */
export async function contactsOnSent(tx: Transaction, event: SentEvent): Promise<void> {
  // Replies from a delegated mailbox are not the sender's own: they don't fill their contacts.
  const delegated = await delegatedMailboxIds(tx, event.mailbox.organizationId, [event.mailbox.id]);
  if (delegated.has(event.mailbox.id)) return;
  const self = event.from.email.trim().toLowerCase();
  const records: ContactRecord[] = [...event.to, ...event.cc, ...event.bcc]
    .filter((recipient) => recipient.email.trim().toLowerCase() !== self)
    .map((recipient) => ({
      address: recipient.email,
      name: recipient.name ?? null,
      at: event.sentAt,
    }));
  await recordSent(
    tx,
    { organizationId: trustedScope(event.mailbox.organizationId), userId: event.userId },
    records,
  );
}

/**
 * Newly synced sent mail, except messages a draft here sent or is sending (counted at send by
 * `contactsOnSent`): any draft past `editing` whose Message-ID (ours or as the provider stored
 * it), provider draft ID (Graph immutable ID, IMAP Message-ID) or provider message IDs (Gmail)
 * match. Every predicate is index-backed.
 */
export async function contactsOnSyncedSent(tx: Transaction, event: IngestEvent): Promise<void> {
  const rfcIds = event.messages.flatMap((message) =>
    message.rfcMessageId ? [message.rfcMessageId] : [],
  );
  const providerIds = event.messages.map((message) => message.providerMessageId);
  const ours = new Set<string>();
  const list = (values: readonly string[]) =>
    sql.join(
      values.map((value) => sql`${value}`),
      sql`, `,
    );
  const byRfc =
    rfcIds.length > 0
      ? sql`or rfc_message_id in (${list(rfcIds)}) or sent_rfc_message_id in (${list(rfcIds)})`
      : sql``;
  const result = await tx.execute(sql`
    select rfc_message_id as "rfc", sent_rfc_message_id as "sentRfc",
      provider_draft_id as "providerDraftId", provider_message_ids as "providerMessageIds"
    from mail.drafts
    where organization_id = ${event.mailbox.organizationId} and mailbox_id = ${event.mailbox.id}
      and state <> 'editing'
      and (provider_draft_id in (${list([...providerIds, ...rfcIds])})
        or provider_message_ids && array[${list(providerIds)}]::text[]
        ${byRfc})`);
  for (const row of rowsOf<{
    rfc: string;
    sentRfc: string | null;
    providerDraftId: string | null;
    providerMessageIds: string[] | null;
  }>(result)) {
    ours.add(row.rfc);
    if (row.sentRfc) ours.add(row.sentRfc);
    if (row.providerDraftId) ours.add(row.providerDraftId);
    for (const id of row.providerMessageIds ?? []) ours.add(id);
  }
  const records: ContactRecord[] = [];
  for (const message of event.messages) {
    if (
      ours.has(message.providerMessageId) ||
      (message.rfcMessageId && ours.has(message.rfcMessageId))
    )
      continue;
    for (const recipient of [...message.to, ...message.cc, ...message.bcc]) {
      if (recipient.email.trim().toLowerCase() === event.self) continue;
      records.push({
        address: recipient.email,
        name: recipient.name ?? null,
        at: message.internalDate,
      });
    }
  }
  await recordSent(
    tx,
    { organizationId: trustedScope(event.mailbox.organizationId), userId: event.userId },
    records,
  );
}

/**
 * Newly synced mail from others: senders whose From was authenticated by the receiving server
 * (`fromAuthenticated === true`; forged mail must not steer names or counts), never mail in
 * Spam, list mail (`List-Id` or unsubscribe headers) or the mailbox's own addresses. Blocked
 * senders are still counted (unblocking brings them back); suggestions leave them out. Feeds
 * autocomplete's received-only tier and the brand-logo avatar check.
 */
export async function contactsOnInbound(tx: Transaction, event: IngestEvent): Promise<void> {
  const candidates = event.messages.filter(
    (message) =>
      message.fromAuthenticated === true &&
      message.from !== null &&
      // Newsletters and other list mail would crowd out people.
      !message.listMail &&
      !message.folders.includes('spam') &&
      message.from.email.trim().toLowerCase() !== event.self,
  );
  if (candidates.length === 0) return;
  // The mailbox's own identities are never contacts.
  const own = new Set(
    rowsOf<{ address: string }>(
      await tx.execute(sql`
        select lower(address) as address from mail.send_as_aliases
        where organization_id = ${event.mailbox.organizationId}
          and mailbox_id = ${event.mailbox.id}`),
    ).map((row) => row.address),
  );
  const records: ContactRecord[] = [];
  for (const message of candidates) {
    const from = message.from!;
    if (own.has(from.email.trim().toLowerCase())) continue;
    records.push({ address: from.email, name: from.name ?? null, at: message.internalDate });
  }
  await recordReceived(
    tx,
    { organizationId: trustedScope(event.mailbox.organizationId), userId: event.userId },
    records,
  );
}
