// SPDX-License-Identifier: AGPL-3.0-only

// `GET /v1/calendar/invites/:id`: an invitation card. Everything that could change the user's
// calendar is decided from provider data, never from the mail:
//
// - "Cancelled" and "Remove" only when the linked event is cancelled at the provider, and only
//   for verified invites; "Updated" only for a verified REQUEST with an earlier one of the same
//   UID, showing the provider's event (not the ICS);
// - RSVP goes through the linked event (also for unverified invites: its details come from the
//   provider); without one, an iMIP REPLY for verified REQUESTs the user is invited to, from a
//   mailbox that can send it; otherwise none ("Open in your calendar");
// - "Add to calendar" only for a verified REQUEST without a linked event.
//
// The link and verification are worked out again on every read (an event stored after the
// invite was read is found then).
import { organizationScope } from '@cophrase/db';
import type {
  CalendarEvent,
  CalendarInviteDetail,
  InviteRefusal,
  InviteRsvpRoute,
} from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes, canSendCalendarReply, type MailboxRow } from '@cophrase/mail';
import { mailboxes, messages } from '@cophrase/mail/schema';
import { ServerError } from '@cophrase/server';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { liveCalendars, toCalendarEvent, type CalendarRow, type EventRow } from '../entities.ts';
import { events, invites } from '../schema.ts';
import { findLinkedEvent, toCalendarInvite, type InviteRow } from './store.ts';
import { normalizeAddress, verifyInvite } from './verify.ts';

export interface InviteCapabilities {
  /** An iMIP sender is composed. */
  imip: boolean;
}

export interface LoadedInvite {
  invite: InviteRow;
  mailbox: MailboxRow;
  message: { from: string | null; fromAuthenticated: boolean | null; rfcMessageId: string | null };
  /** Fresh link and verification (not necessarily stored yet). */
  linked: EventRow | null;
  linkedCalendar: CalendarRow | null;
  /** An earlier REQUEST of the same UID with a lower SEQUENCE exists in the mailbox. */
  hasEarlier: boolean;
  /**
   * A verified CANCEL of the same UID (and occurrence) with an equal or higher SEQUENCE exists.
   * Mail never shows "Cancelled" or offers "Remove"; it only withholds an answer by mail (a REPLY
   * to a cancelled meeting), which is the safe direction.
   */
  cancelledByMail: boolean;
}

/** Raw-MIME providers carry the iMIP part (Outlook: "Open in Outlook"); IMAP needs SMTP set up. */
export function canSendImip(mailbox: Pick<MailboxRow, 'provider' | 'capabilities'>): boolean {
  return canSendCalendarReply(mailbox);
}

export async function loadInvite(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  inviteId: Id<'civ'>,
): Promise<LoadedInvite> {
  const mailboxIds = (await accessibleMailboxes(ctx, db)).map((m) => m.id);
  if (mailboxIds.length === 0) throw new ServerError('not_found', 'Invitation not found');
  const [found] = await db
    .select({
      invite: invites,
      mailbox: mailboxes,
      from: sql<string | null>`lower(${messages.addresses}->'from'->>'email')`,
      fromAuthenticated: messages.fromAuthenticated,
      rfcMessageId: messages.rfcMessageId,
    })
    .from(invites)
    .innerJoin(mailboxes, eq(mailboxes.id, invites.mailboxId))
    .innerJoin(messages, eq(messages.id, invites.messageId))
    .where(
      organizationScope(ctx.organizationId).where(
        invites,
        eq(invites.id, inviteId),
        inArray(invites.mailboxId, mailboxIds),
      ),
    );
  if (!found) throw new ServerError('not_found', 'Invitation not found');
  const invite = found.invite;
  const message = {
    from: found.from,
    fromAuthenticated: found.fromAuthenticated,
    rfcMessageId: found.rfcMessageId,
  };
  if (invite.state !== 'parsed') {
    return {
      invite,
      mailbox: found.mailbox,
      message,
      linked: null,
      linkedCalendar: null,
      hasEarlier: false,
      cancelledByMail: false,
    };
  }
  const ref = { id: invite.mailboxId, organizationId: invite.organizationId };
  // A Graph invite was linked by provider id when it was read; keep that link while it holds.
  const linked =
    (invite.eventId ? await linkedById(db, ref, invite.eventId) : null) ??
    (await findLinkedEvent(db, ref, { uid: invite.uid, recurrenceId: invite.recurrenceId }));
  const linkedCalendar = linked
    ? ((await liveCalendars(db, invite.organizationId, [invite.mailboxId])).find(
        (c) => c.id === linked.calendarId,
      ) ?? null)
    : null;
  const verification = verifyInvite({
    method: invite.method,
    fromAuthenticated: message.fromAuthenticated,
    from: message.from,
    organizer: invite.organizer?.email ?? null,
    attendees: invite.attendees,
    linked: linked !== null,
    linkedOrganizer: linked?.organizer ?? null,
  });
  const sameUid = invite.uid
    ? await db
        .select({
          method: invites.method,
          sequence: invites.sequence,
          recurrenceId: invites.recurrenceId,
          verified: invites.verified,
          organizer: invites.organizer,
        })
        .from(invites)
        .where(
          organizationScope(invite.organizationId).where(
            invites,
            eq(invites.mailboxId, invite.mailboxId),
            eq(invites.uid, invite.uid),
            eq(invites.state, 'parsed'),
            ne(invites.id, invite.id),
          ),
        )
        .limit(100)
    : [];
  return {
    invite: {
      ...invite,
      eventId: linked?.id ?? null,
      verified: verification.verified,
      unverifiedReasons: verification.reasons,
    },
    mailbox: found.mailbox,
    message,
    linked,
    linkedCalendar,
    // Only mail from the same organizer counts: anyone can reuse a UID.
    hasEarlier: sameUid.some(
      (other) =>
        other.method === 'REQUEST' &&
        other.sequence < invite.sequence &&
        sameOrganizer(other.organizer, invite.organizer),
    ),
    cancelledByMail: sameUid.some(
      (other) =>
        other.method === 'CANCEL' &&
        other.verified &&
        sameOrganizer(other.organizer, invite.organizer) &&
        other.sequence >= invite.sequence &&
        (other.recurrenceId === null || other.recurrenceId === invite.recurrenceId),
    ),
  };
}

function sameOrganizer(
  a: { email: string } | null | undefined,
  b: { email: string } | null | undefined,
): boolean {
  const left = normalizeAddress(a?.email);
  return left !== null && left === normalizeAddress(b?.email);
}

async function linkedById(
  db: Executor,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
  eventId: Id<'cev'>,
): Promise<EventRow | null> {
  const live = await liveCalendars(db, mailbox.organizationId, [mailbox.id]);
  if (live.length === 0) return null;
  const [row] = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.id, eventId),
        eq(events.mailboxId, mailbox.id),
        inArray(
          events.calendarId,
          live.map((c) => c.id),
        ),
      ),
    );
  return row ?? null;
}

export interface InviteDecision {
  state: CalendarInviteDetail['state'];
  respond: InviteRsvpRoute | null;
  respondRefusal: InviteRefusal | null;
  remove: boolean;
}

/** The card's state and what it offers (no "Add to calendar": that needs a calendar lookup). */
export function decideInvite(
  loaded: LoadedInvite,
  capabilities: InviteCapabilities,
): InviteDecision {
  const { invite, linked } = loaded;
  if (invite.state !== 'parsed') {
    return { state: 'unreadable', respond: null, respondRefusal: 'unreadable', remove: false };
  }
  const providerCancelled = linked !== null && linked.status === 'cancelled';
  let state: CalendarInviteDetail['state'] = 'invitation';
  if (invite.method === 'REPLY') state = 'reply';
  else if (invite.method === 'COUNTER') state = 'counter';
  else if (invite.method === 'PUBLISH') state = 'published';
  else if (invite.verified && providerCancelled) state = 'cancelled';
  else if (invite.verified && linked && invite.method === 'REQUEST' && loaded.hasEarlier) {
    state = 'updated';
  }
  const remove = state === 'cancelled' && linked !== null && linked.organizer?.self !== true;
  let respond: InviteRsvpRoute | null = null;
  let respondRefusal: InviteRefusal | null = null;
  if (invite.method !== 'REQUEST') respondRefusal = 'not_a_request';
  else if (linked) {
    if (providerCancelled) respondRefusal = 'cancelled';
    // As `calendar.event.respond` decides: an invited attendee, not the organizer.
    else if (linked.selfResponse === null || linked.organizer?.self === true) {
      respondRefusal = 'not_invited';
    } else respond = 'event';
  } else if (!invite.verified) respondRefusal = 'unverified';
  else if (loaded.cancelledByMail) respondRefusal = 'cancelled';
  else if (invite.selfResponse === null) respondRefusal = 'not_invited';
  else if (!capabilities.imip || !canSendImip(loaded.mailbox)) respondRefusal = 'cannot_send';
  else respond = 'imip';
  return { state, respond, respondRefusal, remove };
}

/** Live calendars of the user's mailboxes that "Add to calendar" can write into. */
export async function writableCalendars(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<Array<CalendarRow & { provider: MailboxRow['provider'] }>> {
  const mailboxIds = (await accessibleMailboxes(ctx, db)).map((m) => m.id);
  if (mailboxIds.length === 0) return [];
  const live = await liveCalendars(db, ctx.organizationId, mailboxIds);
  const writable = live.filter(
    (c) => (c.accessRole === 'owner' || c.accessRole === 'writer') && c.status !== 'unavailable',
  );
  if (writable.length === 0) return [];
  const providers = await db
    .select({
      id: mailboxes.id,
      provider: mailboxes.provider,
      capabilities: mailboxes.capabilities,
    })
    .from(mailboxes)
    .where(
      organizationScope(ctx).where(
        mailboxes,
        inArray(mailboxes.id, [...new Set(writable.map((c) => c.mailboxId))]),
      ),
    );
  const byId = new Map(providers.map((p) => [p.id, p]));
  return writable
    .filter((c) => byId.get(c.mailboxId)?.capabilities.calendar?.write === true)
    .map((c) => ({ ...c, provider: byId.get(c.mailboxId)!.provider }));
}

export async function inviteDetail(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  inviteId: Id<'civ'>,
  capabilities: InviteCapabilities,
): Promise<CalendarInviteDetail> {
  const loaded = await loadInvite(db, ctx, inviteId);
  const decision = decideInvite(loaded, capabilities);
  const event: CalendarEvent | null =
    loaded.linked && loaded.linkedCalendar
      ? toCalendarEvent(loaded.linked, loaded.linkedCalendar)
      : null;
  const addToCalendar =
    loaded.invite.state === 'parsed' &&
    loaded.invite.verified &&
    loaded.invite.method === 'REQUEST' &&
    loaded.linked === null &&
    (await writableCalendars(db, ctx)).length > 0;
  return {
    invite: toCalendarInvite(loaded.invite),
    event,
    state: decision.state,
    actions: {
      respond: decision.respond,
      respondRefusal: decision.respondRefusal,
      remove: decision.remove,
      addToCalendar,
    },
  };
}
