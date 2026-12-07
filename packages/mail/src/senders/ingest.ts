// SPDX-License-Identifier: AGPL-3.0-only

// Sender work after a provider batch is stored, inside the batch's transaction (called by the
// sync engine after `upsertMessages`):
//
// 1. list headers: `list_id` and the validated `unsubscribe` targets (with one-click evidence);
// 2. hooks (src/hooks.ts): the user's newly stored sent mail goes to `onSyncedSent` (contacts count
//    its recipients as "sent to", the screener's known senders), everyone else's to `onInbound`
//    (follow-up reminders, contacts);
// 3. screening: a thread with new inbound Inbox mail is judged by its FIRST inbound sender:
//    blocked → `screen = blocked` (archived after the batch commits, see `archiveBlocked`);
//    with the screener on, a thread whose first inbound mail arrived after `enabledAt` from a
//    sender neither allowed nor VIP and never sent to → `screen = pending` (Screener, not Inbox;
//    nothing changes at the provider);
// 4. notifications: new inbound mail from the incremental feed, through notify/decide.ts.
import { organizationScope, trustedScope } from '@cophrase/db';
import { checkpoint } from '@cophrase/contracts';
import type { Executor, Transaction, ScopeOrganizationId } from '@cophrase/db';
import { idFromUuid, type Id } from '@cophrase/ids';
import type { ProviderMessage } from '@cophrase/mail-providers';
import { createNotificationIn } from '@cophrase/server';
import { eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { ChangeBuffer } from '../change-buffer.ts';
import { relinkAppLabels } from '../labels/relink.ts';
import { onInbound, onSyncedSent, type DomainEventSink, type IngestedMessage } from '../hooks.ts';
import type { MailboxRef } from '../repository.ts';
import { labels, mailboxes } from '../schema.ts';
import { rowsOf } from '../threads.ts';
import {
  decideNewMail,
  MAX_NOTIFICATIONS_PER_BATCH,
  newMailData,
  type NotificationsSetting,
} from '../notify/decide.ts';
import { notifiesForAccount } from '../notify/winner.ts';
import { listHeadersFrom } from '../unsubscribe/headers.ts';
import { readUserSetting } from '../views.ts';
import { senderDecisions, sentToAddresses } from './resolve.ts';
import { canAuthenticate, decisionApplies, fromAuthenticated, trustFor } from '../auth-results.ts';
import { setScreenMarks } from './screen.ts';

export interface StoredBatch {
  messages: readonly ProviderMessage[];
  /** Provider message id → message id. */
  messageIds: ReadonlyMap<string, Id<'msg'>>;
  /** Messages stored for the first time. */
  insertedIds: ReadonlySet<Id<'msg'>>;
  /** From the incremental change feed (only then does new mail notify). */
  incremental: boolean;
  /**
   * The send path's own copy of a message it just sent. It is stored before any sync sees it
   * (so a later sync finds the row existing), and it is new mail all the same: the ingest hooks
   * treat it as incremental (`mail.sent`). Notifications and check-in holds read `incremental`
   * only.
   */
  fromSend?: boolean;
  /** Where the ingest hooks write domain events (the mail module's sink); none: no events. */
  domainEvents?: DomainEventSink;
}

/** Threads the batch blocked; archive them once the batch committed. */
export interface BlockedThreads {
  organizationId: ScopeOrganizationId;
  userId: Id<'usr'>;
  threadIds: Id<'thr'>[];
}

/** A stable notification id per message, so a re-delivered message never notifies twice. */
export function notificationIdFor(key: string): Id<'ntf'> {
  const bytes = createHash('sha256').update(`notification:${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return idFromUuid(
    'ntf',
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

const lower = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();

/**
 * Each thread's first inbound message (not a draft, not the user's own): sender and time. A
 * message "from" the mailbox's own address counts as the user's only when it is in Sent or its
 * From is authenticated (or the mailbox cannot authenticate): a forged `From: me` is inbound.
 */
export async function firstInboundSenders(
  db: Executor,
  organizationId: ScopeOrganizationId,
  threadIds: readonly Id<'thr'>[],
  self: string,
  options: { canAuthenticate: boolean } = { canAuthenticate: true },
): Promise<Map<Id<'thr'>, { sender: string; at: Date; authenticated: boolean | null }>> {
  if (threadIds.length === 0) return new Map();
  const result = await db.execute(sql`
    select distinct on (m.thread_id) m.thread_id as "threadId",
      lower(m.addresses->'from'->>'email') as sender, m.internal_date as at,
      m.from_authenticated as authenticated
    from mail.messages m
    where m.organization_id = ${organizationId} and m.thread_id in (${sql.join(
      threadIds.map((id) => sql`${id}`),
      sql`, `,
    )})
      and m.deleted_at is null and not m.draft
      and coalesce(lower(m.addresses->'from'->>'email'), '') <> ''
      and not (lower(m.addresses->'from'->>'email') = ${self} and (${!options.canAuthenticate}
        or coalesce(m.from_authenticated, false)
        or exists (select 1 from mail.message_labels ml join mail.labels sl on sl.id = ml.label_id
          where ml.message_id = m.id and sl.system_id = 'sent')))
    order by m.thread_id, m.internal_date asc, m.id asc`);
  return new Map(
    rowsOf<{
      threadId: Id<'thr'>;
      sender: string;
      at: Date | string;
      authenticated: boolean | null;
    }>(result).map((row) => [
      row.threadId,
      { sender: row.sender, at: new Date(row.at), authenticated: row.authenticated },
    ]),
  );
}

export async function afterMessagesStored(
  tx: Transaction,
  mailbox: MailboxRef,
  batch: StoredBatch,
  now: Date = new Date(),
): Promise<BlockedThreads | null> {
  if (batch.messages.length === 0) return null;
  // App labels recorded by provider identity (restored after a rebuild) re-link to new rows.
  if (batch.insertedIds.size > 0) await relinkAppLabels(tx, mailbox, [...batch.insertedIds]);
  const [owner] = await tx
    .select({
      userId: mailboxes.ownerUserId,
      address: mailboxes.address,
      provider: mailboxes.provider,
      providerConfig: mailboxes.providerConfig,
    })
    .from(mailboxes)
    .where(
      organizationScope(trustedScope(mailbox.organizationId)).where(
        mailboxes,
        eq(mailboxes.id, mailbox.id),
      ),
    );
  // 1. List headers. (`from_authenticated` was stored by the repository with the same trust.)
  const headerTrust = owner ? trustFor(owner) : null;
  const authenticatedBy = new Map<string, boolean>();
  /** Provider message ids with a `List-Id` or validated unsubscribe targets (mailing lists). */
  const listMail = new Map<string, string | null>();
  for (const message of batch.messages) {
    if (!message.capturedHeaders) continue;
    const id = batch.messageIds.get(message.providerMessageId);
    if (!id) continue;
    const stored = listHeadersFrom(message.capturedHeaders);
    const unsubscribe = stored.unsubscribe ? JSON.stringify(stored.unsubscribe) : null;
    if (stored.listId || stored.unsubscribe) {
      listMail.set(message.providerMessageId, stored.listId);
    }
    const authenticated = headerTrust
      ? fromAuthenticated(message.capturedHeaders, message.from?.email, headerTrust)
      : false;
    authenticatedBy.set(message.providerMessageId, authenticated);
    await tx.execute(sql`
      update mail.messages set list_id = ${stored.listId}, unsubscribe = ${unsubscribe}::jsonb
      where organization_id = ${mailbox.organizationId} and id = ${id}
        and (list_id is distinct from ${stored.listId}
          or unsubscribe is distinct from ${unsubscribe}::jsonb)`);
  }

  // Organization-owned mailboxes (no owning user) keep no per-user sender state.
  if (!owner?.userId) return null;
  const userId = owner.userId;
  const self = lower(owner.address);
  const ctx = { userId, organizationId: trustedScope(mailbox.organizationId) };
  const trust = trustFor(owner);

  const systemFolders = await tx
    .select({ providerId: labels.providerId, systemId: labels.systemId })
    .from(labels)
    .where(
      organizationScope(trustedScope(mailbox.organizationId)).where(
        labels,
        eq(labels.mailboxId, mailbox.id),
      ),
    );
  const folderOf = new Map(systemFolders.map((row) => [row.providerId, row.systemId]));
  const inFolder = (message: ProviderMessage, systemId: string) =>
    message.placements.some((placement) => folderOf.get(placement.folderProviderId) === systemId);

  const fresh = batch.messages.filter((message) => {
    const id = batch.messageIds.get(message.providerMessageId);
    return id !== undefined && batch.insertedIds.has(id);
  });
  const authenticates = canAuthenticate(trust);
  /** The user's own mail: in Sent, or "from" the mailbox with an authenticated From. */
  const own = (message: ProviderMessage) =>
    inFolder(message, 'sent') ||
    (lower(message.from?.email) === self &&
      (!authenticates || authenticatedBy.get(message.providerMessageId) === true));

  // 2. Hooks. Sent mail: in Sent, or the user's own mail outside the Inbox (a forged
  //    `From: me, Cc: someone` must not make its recipients known). Inbound: everyone else's.
  const sent = fresh.filter(
    (message) =>
      !message.draft &&
      (inFolder(message, 'sent') || (own(message) && !inFolder(message, 'inbox'))),
  );
  const inbound = fresh.filter(
    (message) => !message.draft && lower(message.from?.email) !== '' && !own(message),
  );
  const threadOf = new Map<string, Id<'thr'>>();
  const hooked = [...sent, ...inbound];
  if (hooked.length > 0) {
    const threadRows = await tx.execute(sql`
      select id, thread_id as "threadId" from mail.messages
      where organization_id = ${mailbox.organizationId} and id in (${sql.join(
        hooked.map((message) => sql`${batch.messageIds.get(message.providerMessageId)!}`),
        sql`, `,
      )})`);
    for (const row of rowsOf<{ id: Id<'msg'>; threadId: Id<'thr'> | null }>(threadRows)) {
      if (row.threadId) threadOf.set(row.id, row.threadId);
    }
  }
  const ingested = (message: ProviderMessage): IngestedMessage => {
    const id = batch.messageIds.get(message.providerMessageId)!;
    return {
      messageId: id,
      threadId: threadOf.get(id) ?? null,
      providerMessageId: message.providerMessageId,
      rfcMessageId: message.rfcMessageId,
      from: message.from,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      internalDate: message.internalDate,
      fromAuthenticated: authenticatedBy.get(message.providerMessageId) ?? null,
      listMail: listMail.has(message.providerMessageId),
      listId: listMail.get(message.providerMessageId) ?? null,
      folders: message.placements.flatMap((placement) => {
        const systemId = folderOf.get(placement.folderProviderId);
        return systemId ? [systemId] : [];
      }),
      calendarMethod: message.calendarMethod ?? null,
      calendarPart: message.calendarPart ?? null,
    };
  };
  const hookEvent = {
    mailbox,
    userId,
    self,
    canAuthenticate: authenticates,
    incremental: batch.incremental || batch.fromSend === true,
  };
  const hookOptions = batch.domainEvents ? { domainEvents: batch.domainEvents } : {};
  await onSyncedSent(tx, { ...hookEvent, messages: sent.map(ingested) }, hookOptions);
  await onInbound(tx, { ...hookEvent, messages: inbound.map(ingested) }, hookOptions);

  // 3. Screening of threads with new inbound Inbox mail.
  // A forged `From: me` in the Inbox is an arrival like any other.
  const arrivals = inbound.filter((message) => inFolder(message, 'inbox'));
  if (arrivals.length === 0) return null;
  const threadIds = [
    ...new Set(
      arrivals.flatMap((message) => {
        const threadId = threadOf.get(batch.messageIds.get(message.providerMessageId)!);
        return threadId ? [threadId] : [];
      }),
    ),
  ];
  const first = await firstInboundSenders(
    tx,
    trustedScope(mailbox.organizationId),
    threadIds,
    self,
    {
      canAuthenticate: authenticates,
    },
  );
  const senders = [
    ...new Set([
      ...[...first.values()].map((entry) => entry.sender),
      ...arrivals.map((message) => lower(message.from?.email)),
    ]),
  ];
  const decisions = await senderDecisions(tx, ctx, senders);
  const known = await sentToAddresses(tx, ctx, senders);
  const isKnown = (sender: string) => {
    const decision = decisions.get(sender);
    return decision?.screener === 'allow' || decision?.priority === 'vip' || known.has(sender);
  };
  const screener = await readUserSetting(tx, ctx, 'screener');
  const enabledAt = screener.enabledAt ? new Date(screener.enabledAt) : null;
  const existing = new Map(
    (threadIds.length === 0
      ? []
      : rowsOf<{ threadId: Id<'thr'>; screen: 'pending' | 'blocked' | null }>(
          await tx.execute(sql`
            select thread_id as "threadId", screen from mail.thread_states
            where organization_id = ${mailbox.organizationId} and user_id = ${userId}
              and thread_id in (${sql.join(
                threadIds.map((id) => sql`${id}`),
                sql`, `,
              )})`),
        )
    ).map((row) => [row.threadId, row.screen]),
  );
  const screens = new Map<Id<'thr'>, 'pending' | 'blocked' | null>();
  const marks: {
    threadId: Id<'thr'>;
    mailboxId: Id<'mbx'>;
    screen: 'pending' | 'blocked' | null;
  }[] = [];
  const blocked: Id<'thr'>[] = [];
  for (const threadId of threadIds) {
    const current = existing.get(threadId) ?? null;
    screens.set(threadId, current);
    if (current === 'blocked') {
      // A blocked thread comes back only when someone the user trusts (allowed, VIP or a
      // contact), on authenticated mail and not blocked, replies in it; anyone else's reply,
      // however well authenticated, leaves it blocked.
      const reply = arrivals.find((message) => {
        const id = batch.messageIds.get(message.providerMessageId)!;
        const sender = lower(message.from?.email);
        return (
          threadOf.get(id) === threadId &&
          decisions.get(sender)?.screener !== 'block' &&
          isKnown(sender) &&
          decisionApplies(authenticatedBy.get(message.providerMessageId) ?? null, trust)
        );
      });
      if (reply) {
        marks.push({ threadId, mailboxId: mailbox.id, screen: null });
        screens.set(threadId, null);
      }
      continue;
    }
    if (current !== null) continue;
    const head = first.get(threadId);
    if (!head) continue;
    const decision = decisions.get(head.sender);
    // The decision counts only for an authenticated head message (stored at its arrival;
    // unknown fails closed).
    const trusted = decisionApplies(head.authenticated, trust);
    // Block, too, needs an authenticated head where the mailbox can authenticate: forged mail
    // "from" a blocked sender falls to the Screener instead.
    if (decision?.screener === 'block' && trusted) {
      marks.push({ threadId, mailboxId: mailbox.id, screen: 'blocked' });
      screens.set(threadId, 'blocked');
      blocked.push(threadId);
      continue;
    }
    if (
      enabledAt &&
      head.at > enabledAt &&
      // Known: allowed, marked VIP, or sent to, and the From address authenticated.
      !(trusted && isKnown(head.sender))
    ) {
      marks.push({ threadId, mailboxId: mailbox.id, screen: 'pending' });
      screens.set(threadId, 'pending');
    }
  }
  const changes = new ChangeBuffer(mailbox.organizationId);
  await setScreenMarks(tx, changes, ctx, marks);
  await changes.flush(tx);

  // 4. Notifications, from one copy of the account per person (notify/winner.ts).
  if (batch.incremental && (await notifiesForAccount(tx, mailbox, userId))) {
    const settings: NotificationsSetting = await readUserSetting(tx, ctx, 'notifications');
    const home = await readUserSetting(tx, ctx, 'home');
    const holdActive =
      checkpoint(now, {
        enabled: home.checkIns.enabled,
        times: home.checkIns.times,
        timeZone: home.checkIns.timeZone,
        manualCheckInAt: home.manualCheckInAt,
      }) !== null;
    let sent = 0;
    const ordered = [...arrivals].sort(
      (a, b) => b.internalDate.getTime() - a.internalDate.getTime(),
    );
    for (const message of ordered) {
      if (sent >= MAX_NOTIFICATIONS_PER_BATCH) break;
      const id = batch.messageIds.get(message.providerMessageId)!;
      const threadId = threadOf.get(id);
      if (!threadId) continue;
      const decision = decisions.get(lower(message.from?.email));
      const verdict = decideNewMail(
        {
          incremental: true,
          arrival: true,
          outbound: false,
          draft: message.draft,
          unread: message.unread,
          inInbox: true,
          mailboxId: mailbox.id,
          senderBlocked: decision?.screener === 'block',
          senderVip:
            decision?.priority === 'vip' &&
            decisionApplies(authenticatedBy.get(message.providerMessageId) ?? null, trust),
          screen: screens.get(threadId) ?? null,
        },
        { settings, holdActive, now },
      );
      if (!verdict.notify) continue;
      await createNotificationIn(tx, {
        id: notificationIdFor(`new_mail:${id}`),
        organizationId: mailbox.organizationId,
        userId,
        data: newMailData({
          mailboxId: mailbox.id,
          threadId,
          from: message.from,
          subject: message.subject,
        }),
      });
      sent += 1;
    }
  }

  return blocked.length > 0
    ? { organizationId: mailbox.organizationId, userId, threadIds: blocked }
    : null;
}
