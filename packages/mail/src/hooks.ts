// SPDX-License-Identifier: AGPL-3.0-only

// Named hook points where sync, ingest and the send pipeline hand mail to compose features (and
// to the event pipeline). Each runs inside the caller's transaction, after the
// rows are stored; handlers must stay cheap (one or two statements per call) and scope every
// query by organization.
//
// - `onDraftMessage` (sync engine): provider drafts stored or removed. Drafts links them to
//   local draft rows and adopts drafts made elsewhere (src/drafts/link.ts). A removal is only a
//   hint to verify the draft (`getDraft`), never a reason to delete a local draft.
// - `onSent` (send pipeline): a draft was sent; called once, in the transaction that stores the
//   receipt and sets `sent`. The payload is complete (`SentEvent`), so later subscribers (contacts,
//   the event pipeline) never need to change the send pipeline. Contacts count the
//   recipients at once (src/contacts/hooks.ts).
// - `onSyncedSent` (ingest): the user's own sent mail, newly synced (sent here or elsewhere).
//   Contacts count its recipients, skipping messages a draft here already counted at send.
// - `onInbound` (ingest): newly synced mail from anyone else. Follow-up reminders on its
//   thread clear (src/followup/reply.ts); contacts count authenticated senders.
// - Both ingest points add the mail's addresses (and authenticated From domains) to the user's
//   avatar map as pending entries and wake the workspace's avatar job (src/avatars/ingest.ts).
//
// Domain events: with a `DomainEventSink` composed into the mail module (per server
// instance; a server without one writes nothing), `onInbound` and `onSyncedSent` write one
// `mail.received` / `mail.sent` row per new message from the incremental feed or the send path
// (never backfill, reconcile or first sync), outside spam and trash, directly in the ingest
// transaction: not through a registered handler, whose savepoint would swallow a failure and
// lose the event.
//
// Other modules subscribe to the ingest points with `registerIngestHandler` at composition (mail
// never imports them): the calendar module enqueues its invite job from `inbound`. Registered
// handlers run after mail's own, in registration order, in the same transaction and under the
// same rules (cheap, organization-scoped), each in a savepoint: a failing handler's writes roll
// back, its error goes to its `onError`, and the batch goes on.
import type {
  Address,
  CalendarMethod,
  DraftCreatedBy,
  DraftKind,
  ProviderMessageRef,
  SystemLabel,
} from '@cophrase/contracts';
import { lockOrganizationChangeLog, type NewDomainEvent, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ProviderCalendarPart, ProviderMessage } from '@cophrase/mail-providers';
import { avatarsOnIngest } from './avatars/ingest.ts';
import { contactsOnInbound, contactsOnSent, contactsOnSyncedSent } from './contacts/hooks.ts';
import { linkDraftMessages } from './drafts/link.ts';
import { clearAnsweredReminders } from './followup/reply.ts';
import type { MailboxRef } from './repository.ts';
import { runSentHandlers } from './access-hooks.ts';

export interface DraftMessagesEvent {
  mailbox: MailboxRef;
  /** Messages with `draft = true` the batch stored (new or changed). */
  stored: readonly ProviderMessage[];
  /** Provider message id → message id, for `stored`. */
  messageIds: ReadonlyMap<string, Id<'msg'>>;
  /**
   * Provider message ids the batch deleted, or removed from a folder (IMAP Drafts). Not only
   * drafts: handlers match them against their own links.
   */
  removed: readonly string[];
}

/** A newly stored message, as the ingest hooks see it. */
export interface IngestedMessage {
  messageId: Id<'msg'>;
  threadId: Id<'thr'> | null;
  providerMessageId: string;
  rfcMessageId: string | null;
  from: Address | null;
  to: readonly Address[];
  cc: readonly Address[];
  bcc: readonly Address[];
  internalDate: Date;
  /** The From passed the receiving server's authentication (null: not judged). */
  fromAuthenticated: boolean | null;
  /** Mailing-list mail: a `List-Id` header or validated unsubscribe targets. */
  listMail: boolean;
  /** The `List-Id`, when present. */
  listId: string | null;
  /** System folders the message is in (`inbox`, `sent`, `spam`, ...). */
  folders: readonly SystemLabel[];
  /** The iTIP method of its invitation (stored as `messages.calendar_method`); null: none. */
  calendarMethod: CalendarMethod | null;
  /** Where the invitation is, for the calendar module to fetch it; null: none or not captured. */
  calendarPart: ProviderCalendarPart | null;
}

export interface IngestEvent {
  mailbox: MailboxRef;
  /** The mailbox owner. Organization-owned mailboxes have no per-user hooks yet. */
  userId: Id<'usr'>;
  /** The mailbox's own address, lowercased. */
  self: string;
  /** The mailbox can authenticate senders (otherwise `fromAuthenticated` is never true). */
  canAuthenticate: boolean;
  /**
   * New mail as it arrives: from the incremental change feed, or the sent copy the send path
   * stored. False for backfill, reconcile, first sync and search results.
   */
  incremental: boolean;
  messages: readonly IngestedMessage[];
}

/** Domain event types mail writes (declared in the module's `eventTypes`). */
export const MAIL_EVENT_TYPES = { received: 'mail.received', sent: 'mail.sent' } as const;

/** A mail domain event, ready for `public.domain_events`. */
export interface MailDomainEvent extends NewDomainEvent {
  type: (typeof MAIL_EVENT_TYPES)[keyof typeof MAIL_EVENT_TYPES];
  /** `mailbox:<mailboxId>`: events drain in order per mailbox. */
  key: `mailbox:${string}`;
  subject: { messageId: Id<'msg'>; threadId: Id<'thr'> | null };
  occurredAt: Date;
}

/**
 * Receives mail's domain events, inside the ingest transaction (no savepoint: a failure fails the
 * batch, which is retried, so no event is lost). Composition passes one to the mail module
 * (`MailModuleOptions.domainEvents`); the consumer writes the rows and wakes its drain.
 *
 * Lock order: `write` is called holding the organization's change-log lock
 * (`lockOrganizationChangeLog`), so a sink may take further locks (a keyed job's advisory lock
 * through `ensureMailboxJobTx`) after it. Ingest flushes changes both before the sink (sync: the
 * stored messages, relinked labels, cleared reminders) and after it (the send path's draft
 * change); without the lock first, sync and send on one mailbox could take the two locks in
 * opposite orders and deadlock on Postgres.
 */
export interface DomainEventSink {
  write(tx: Transaction, mailbox: MailboxRef, events: readonly MailDomainEvent[]): Promise<void>;
}

/** Options for the ingest points (from the sync engine or the send path). */
export interface IngestHookOptions {
  domainEvents?: DomainEventSink;
}

/** Mail outside spam and trash, as events. */
function mailEvents(type: MailDomainEvent['type'], event: IngestEvent): MailDomainEvent[] {
  return event.messages
    .filter((message) => !message.folders.includes('spam') && !message.folders.includes('trash'))
    .map((message) => ({
      organizationId: event.mailbox.organizationId,
      type,
      key: `mailbox:${event.mailbox.id}`,
      subject: { messageId: message.messageId, threadId: message.threadId },
      occurredAt: message.internalDate,
    }));
}

async function writeEvents(
  tx: Transaction,
  type: MailDomainEvent['type'],
  event: IngestEvent,
  options: IngestHookOptions,
): Promise<void> {
  if (!options.domainEvents || !event.incremental) return;
  const events = mailEvents(type, event);
  if (events.length === 0) return;
  // Organization lock first (held to commit; usually already taken by the batch's flush).
  await lockOrganizationChangeLog(tx, event.mailbox.organizationId);
  await options.domainEvents.write(tx, event.mailbox, events);
}

/** A draft the send pipeline just sent: everything a subscriber needs, read from the draft and receipt. */
export interface SentEvent {
  mailbox: MailboxRef;
  /** The draft's author. */
  userId: Id<'usr'>;
  draftId: Id<'drf'>;
  kind: DraftKind;
  /** Replies and forwards: the parent message by provider identity. */
  parent: ProviderMessageRef | null;
  /** Where the provider put the sent message (the receipt). */
  providerMessageId: string;
  providerThreadId: string;
  /** The Message-ID as the provider stored it, else the one we generated for the draft. */
  rfcMessageId: string;
  from: Address;
  to: readonly Address[];
  cc: readonly Address[];
  bcc: readonly Address[];
  subject: string;
  sentAt: Date;
  /** Draft provenance (`user`, `ai`, `template`, `provider`) and its AI run, if any. */
  createdBy: DraftCreatedBy;
  aiRunId: string | null;
}

export async function onDraftMessage(tx: Transaction, event: DraftMessagesEvent): Promise<void> {
  if (event.stored.length === 0 && event.removed.length === 0) return;
  await linkDraftMessages(tx, event);
}

/**
 * After a send is stored. `sentBy`: who queued it (default its author); `options`: the stored
 * options of the send (`SendAttempt.options`), for sent handlers.
 */
export async function onSent(
  tx: Transaction,
  event: SentEvent,
  sentBy: Id<'usr'> = event.userId,
  options?: Readonly<Record<string, unknown>> | null,
): Promise<void> {
  await contactsOnSent(tx, event);
  await runSentHandlers(tx, { ...event, sentBy, ...(options ? { options } : {}) });
}

/** Ingest points other modules can subscribe to. */
export type IngestPoint = 'inbound' | 'syncedSent';

/** A registered ingest handler: called only for events with at least one message. */
export type IngestHandler = (tx: Transaction, event: IngestEvent) => Promise<void>;

interface RegisteredHandler {
  handler: IngestHandler;
  onError: (error: unknown, event: IngestEvent) => void;
}

const ingestHandlers: Record<IngestPoint, Map<IngestHandler, RegisteredHandler>> = {
  inbound: new Map(),
  syncedSent: new Map(),
};

/**
 * Subscribes `handler` to an ingest point (composition, once per process; the same function
 * twice is one handler). Returns the unregister function.
 */
export function registerIngestHandler(
  point: IngestPoint,
  handler: IngestHandler,
  options: {
    /** Told when the handler throws (log it); must not throw itself. */
    onError: (error: unknown, event: IngestEvent) => void;
  },
): () => void {
  const entry = ingestHandlers[point].get(handler) ?? { handler, onError: options.onError };
  ingestHandlers[point].set(handler, entry);
  return () => {
    ingestHandlers[point].delete(handler);
  };
}

/**
 * Each registered handler runs in a savepoint: a failing one rolls back only its own writes and
 * is reported, so a bug in another module never fails (and stalls) mail's ingest batch.
 */
async function runRegistered(point: IngestPoint, tx: Transaction, event: IngestEvent) {
  for (const { handler, onError } of [...ingestHandlers[point].values()]) {
    try {
      await tx.transaction((savepoint) => handler(savepoint, event));
    } catch (error) {
      onError(error, event);
    }
  }
}

export async function onSyncedSent(
  tx: Transaction,
  event: IngestEvent,
  options: IngestHookOptions = {},
): Promise<void> {
  if (event.messages.length === 0) return;
  await contactsOnSyncedSent(tx, event);
  await avatarsOnIngest(tx, event, 'sent');
  await writeEvents(tx, MAIL_EVENT_TYPES.sent, event, options);
  await runRegistered('syncedSent', tx, event);
}

export async function onInbound(
  tx: Transaction,
  event: IngestEvent,
  options: IngestHookOptions = {},
): Promise<void> {
  if (event.messages.length === 0) return;
  await clearAnsweredReminders(tx, event);
  await contactsOnInbound(tx, event);
  await avatarsOnIngest(tx, event, 'inbound');
  await writeEvents(tx, MAIL_EVENT_TYPES.received, event, options);
  await runRegistered('inbound', tx, event);
}
