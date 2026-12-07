// SPDX-License-Identifier: AGPL-3.0-only

// `calendar.invites` rows: the public `calendar_invite` shape, linking to the event in the same
// mailbox's calendars, and writes with their feed changes.
//
// Linking reads stored rows only (provider data the sync job keeps): Google by `ical_uid` (the
// series UID; an occurrence by its original start when the invite names a RECURRENCE-ID), Graph
// by the provider id `eventForMessage` returned (Graph's iCalUId differs per occurrence). An
// invite whose event is not stored yet stays unlinked and is linked again when it is read.
import { organizationScope } from '@cophrase/db';
import type {
  CalendarInvite,
  EventAttendee,
  EventPerson,
  EventTime,
  RsvpResponse,
} from '@cophrase/contracts';
import { CALENDAR_ENTITIES } from '@cophrase/contracts';
import type { Executor, Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import type { ChangeBuffer } from '@cophrase/mail';
import { and, desc, eq, sql } from 'drizzle-orm';
import { liveCalendarCondition, type EventRow } from '../entities.ts';
import type { ParsedInvite } from '../ics/index.ts';
import { recurrenceIdText } from '../ics/index.ts';
import { calendars, events, invites } from '../schema.ts';
import { verifyInvite, type UnverifiedReason } from './verify.ts';

export type InviteRow = typeof invites.$inferSelect;

/** Change-log actor for invite processing. */
export const CALENDAR_INVITES_ACTOR = 'system:calendar-invites';

export function inviteStart(
  row: Pick<InviteRow, 'startAt' | 'startDate' | 'timeZone'>,
): EventTime | null {
  if (row.startDate) return { date: row.startDate };
  if (row.startAt) return { instant: row.startAt.toISOString(), timeZone: row.timeZone };
  return null;
}

export function inviteEnd(
  row: Pick<InviteRow, 'endAt' | 'endDate' | 'timeZone'>,
): EventTime | null {
  if (row.endDate) return { date: row.endDate };
  if (row.endAt) return { instant: row.endAt.toISOString(), timeZone: row.timeZone };
  return null;
}

export function toCalendarInvite(row: InviteRow): CalendarInvite {
  return {
    id: row.id,
    mailboxId: row.mailboxId,
    messageId: row.messageId,
    state: row.state,
    method: row.method,
    uid: row.uid,
    recurrenceId: row.recurrenceId,
    sequence: row.sequence,
    dtstamp: row.dtstamp ? row.dtstamp.toISOString() : null,
    organizer: row.organizer,
    summary: row.summary,
    location: row.location,
    start: inviteStart(row),
    end: inviteEnd(row),
    attendees: row.attendees,
    selfResponse: row.selfResponse,
    repliedResponse: row.repliedResponse,
    verified: row.verified,
    unverifiedReasons: row.unverifiedReasons as UnverifiedReason[],
    eventId: row.eventId,
    revision: row.revision,
  };
}

/** What the job learned about one invitation message. */
export type InviteContent =
  | { state: 'unreadable'; method: ParsedInvite['method'] }
  | { state: 'parsed'; invite: ParsedInvite; providerEventId?: string | null };

export interface InviteMessage {
  messageId: Id<'msg'>;
  from: string | null;
  fromAuthenticated: boolean | null;
}

export interface MailboxIdentity {
  id: Id<'mbx'>;
  organizationId: Id<'org'>;
  /** The mailbox's own address, lowercased. */
  address: string;
}

/**
 * The stored event an invite refers to, in the mailbox's live calendars. Prefers the primary
 * calendar when several hold the UID; for a RECURRENCE-ID, the occurrence row at that original
 * start, else the series.
 */
export async function findLinkedEvent(
  db: Executor,
  mailbox: Pick<MailboxIdentity, 'id' | 'organizationId'>,
  key: { uid: string | null; recurrenceId: string | null; providerEventId?: string | null },
): Promise<EventRow | null> {
  const conditions = [
    eq(events.organizationId, mailbox.organizationId),
    eq(events.mailboxId, mailbox.id),
    liveCalendarCondition(),
  ];
  if (key.providerEventId) {
    const rows = await db
      .select({ event: events })
      .from(events)
      .innerJoin(calendars, eq(calendars.id, events.calendarId))
      .where(and(...conditions, eq(events.providerEventId, key.providerEventId)))
      .orderBy(desc(calendars.isPrimary), events.id)
      .limit(1);
    if (rows[0]) return rows[0].event;
  }
  if (!key.uid) return null;
  const rows = await db
    .select({ event: events })
    .from(events)
    .innerJoin(calendars, eq(calendars.id, events.calendarId))
    .where(and(...conditions, eq(events.icalUid, key.uid)))
    .orderBy(desc(calendars.isPrimary), events.id)
    .limit(200);
  if (rows.length === 0) return null;
  const candidates = rows.map((r) => r.event);
  if (key.recurrenceId) {
    const occurrence = candidates.find((row) => originalStartText(row) === key.recurrenceId);
    if (occurrence) return occurrence;
  }
  return (
    candidates.find((row) => row.kind === 'master' || row.kind === 'single') ??
    candidates.find((row) => row.kind !== 'cancelled') ??
    candidates[0]!
  );
}

function originalStartText(row: EventRow): string | null {
  if (row.originalStartDate) return row.originalStartDate;
  if (row.originalStartAt) return row.originalStartAt.toISOString();
  return null;
}

function timeColumns(start: EventTime | null, end: EventTime | null) {
  const timed = start && 'instant' in start && end && 'instant' in end;
  const dated = start && 'date' in start && end && 'date' in end;
  return {
    startAt: timed ? new Date(start.instant) : null,
    endAt: timed ? new Date(end.instant) : null,
    startDate: dated ? start.date : null,
    endDate: dated ? end.date : null,
    timeZone: timed ? start.timeZone : null,
  };
}

function attendeesOf(invite: ParsedInvite, self: string): EventAttendee[] {
  const organizer = invite.organizer?.email ?? null;
  return invite.attendees.map((attendee) => ({
    email: attendee.email,
    name: attendee.name,
    self: attendee.email === self,
    response: attendee.partstat,
    optional: attendee.optional,
    organizer: attendee.email === organizer,
    resource: attendee.resource,
    comment: null,
  }));
}

/** Stores (or replaces) the message's invite and records the feed change. */
export async function storeInvite(
  tx: Transaction,
  changes: ChangeBuffer,
  mailbox: MailboxIdentity,
  message: InviteMessage,
  content: InviteContent,
): Promise<InviteRow> {
  let values: Omit<
    typeof invites.$inferInsert,
    'id' | 'organizationId' | 'mailboxId' | 'messageId'
  >;
  if (content.state === 'unreadable') {
    values = {
      state: 'unreadable',
      method: content.method,
      uid: null,
      recurrenceId: null,
      sequence: 0,
      dtstamp: null,
      organizer: null,
      summary: null,
      location: null,
      ...timeColumns(null, null),
      attendees: [],
      selfResponse: null,
      verified: false,
      unverifiedReasons: verifyInvite({
        method: content.method,
        fromAuthenticated: message.fromAuthenticated,
        from: message.from,
        organizer: null,
      }).reasons,
      eventId: null,
    };
  } else {
    const { invite } = content;
    const recurrenceId = recurrenceIdText(invite.recurrenceId);
    const linked = await findLinkedEvent(tx, mailbox, {
      uid: invite.uid,
      recurrenceId,
      providerEventId: content.providerEventId ?? null,
    });
    const verification = verifyInvite({
      method: invite.method,
      fromAuthenticated: message.fromAuthenticated,
      from: message.from,
      organizer: invite.organizer?.email ?? null,
      attendees: invite.attendees,
      linked: linked !== null,
      linkedOrganizer: linked?.organizer ?? null,
    });
    const self = mailbox.address;
    const organizer: EventPerson | null = invite.organizer
      ? {
          email: invite.organizer.email,
          name: invite.organizer.name,
          self: invite.organizer.email === self,
        }
      : null;
    values = {
      state: 'parsed',
      method: invite.method,
      uid: invite.uid,
      recurrenceId,
      sequence: invite.sequence,
      dtstamp: invite.dtstamp ? new Date(invite.dtstamp) : null,
      organizer,
      summary: invite.summary,
      location: invite.location,
      ...timeColumns(invite.start, invite.end),
      attendees: attendeesOf(invite, self),
      selfResponse: invite.attendees.find((a) => a.email === self)?.partstat ?? null,
      verified: verification.verified,
      unverifiedReasons: verification.reasons,
      eventId: linked?.id ?? null,
    };
  }
  const [row] = await tx
    .insert(invites)
    .values(
      organizationScope(mailbox.organizationId).values({
        id: newId('civ'),
        mailboxId: mailbox.id,
        messageId: message.messageId,
        ...values,
        revision: 1,
      }),
    )
    .onConflictDoUpdate({
      target: invites.messageId,
      set: { ...values, revision: sql`${invites.revision} + 1`, updatedAt: sql`now()` },
    })
    .returning();
  pushInvite(changes, row!);
  return row!;
}

export function pushInvite(changes: ChangeBuffer, row: InviteRow): void {
  changes.push({
    scopeType: 'mailbox',
    scopeId: row.mailboxId,
    entity: CALENDAR_ENTITIES.calendarInvite,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toCalendarInvite(row),
  });
}

/**
 * Re-links an invite whose event was not stored when it was read (or whose event went away),
 * and re-checks the organizer against the linked event. Returns the row as it now stands.
 */
export async function relinkInvite(
  tx: Transaction,
  changes: ChangeBuffer,
  row: InviteRow,
  message: InviteMessage,
): Promise<InviteRow> {
  if (row.state !== 'parsed') return row;
  const linked = await findLinkedEvent(
    tx,
    { id: row.mailboxId, organizationId: row.organizationId },
    { uid: row.uid, recurrenceId: row.recurrenceId },
  );
  const verification = verifyInvite({
    method: row.method,
    fromAuthenticated: message.fromAuthenticated,
    from: message.from,
    organizer: row.organizer?.email ?? null,
    attendees: row.attendees,
    linked: linked !== null,
    linkedOrganizer: linked?.organizer ?? null,
  });
  const eventId = linked?.id ?? null;
  const same =
    eventId === row.eventId &&
    verification.verified === row.verified &&
    verification.reasons.join() === row.unverifiedReasons.join();
  if (same) return row;
  const [updated] = await tx
    .update(invites)
    .set({
      eventId,
      verified: verification.verified,
      unverifiedReasons: verification.reasons,
      revision: sql`${invites.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(invites.id, row.id), eq(invites.revision, row.revision)))
    .returning();
  if (!updated) return row;
  pushInvite(changes, updated);
  return updated;
}

/**
 * Records the answer the user sent as an iMIP REPLY on the invite, so every client shows it when
 * the card is read again (nothing else records it: no event is linked, and the invite's own
 * `PARTSTAT` stays what the organizer's mail said).
 */
export async function recordInviteReply(
  tx: Transaction,
  changes: ChangeBuffer,
  row: InviteRow,
  response: RsvpResponse,
): Promise<InviteRow> {
  if (row.repliedResponse === response) return row;
  const [updated] = await tx
    .update(invites)
    .set({
      repliedResponse: response,
      revision: sql`${invites.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(invites.id, row.id))
    .returning();
  if (!updated) return row;
  pushInvite(changes, updated);
  return updated;
}

/** Invites of a mailbox with this UID, oldest SEQUENCE first (to tell an update from the first). */
export async function invitesForUid(
  db: Executor,
  mailbox: Pick<MailboxIdentity, 'id' | 'organizationId'>,
  uid: string,
): Promise<InviteRow[]> {
  return db
    .select()
    .from(invites)
    .where(
      organizationScope(mailbox.organizationId).where(
        invites,
        eq(invites.mailboxId, mailbox.id),
        eq(invites.uid, uid),
        eq(invites.state, 'parsed'),
      ),
    )
    .orderBy(invites.sequence, invites.createdAt)
    .limit(100);
}
