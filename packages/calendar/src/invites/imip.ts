// SPDX-License-Identifier: AGPL-3.0-only

// The iMIP REPLY an answer without a linked event becomes (Decision 5): built from the stored,
// verified invite and the user's answer, sent To the ORGANIZER through the send pipeline as a
// reply in the invitation's thread, so it shows in Sent. Only raw-MIME providers carry the
// `text/calendar` part (`OutgoingMessage.icalEvent`); Graph invites always have a linked event.
import type { CalendarMethod, RsvpResponse } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { queueCalendarReply } from '@cophrase/mail';
import { ServerError, type CommandContext } from '@cophrase/server';
import {
  TEXT_LIMITS,
  buildImipReply,
  cleanLine,
  recurrenceIdFromText,
  replySubject,
} from '../ics/index.ts';
import { inviteEnd, inviteStart, type InviteRow } from './store.ts';

export interface ImipReplyRequest {
  mailboxId: Id<'mbx'>;
  /** The invitation message being answered (threading: In-Reply-To and References). */
  parentMessageId: Id<'msg'>;
  from: { email: string; name: string | null };
  to: { email: string; name: string | null };
  subject: string;
  /** Plain-text body shown by clients that ignore the calendar part. */
  text: string;
  icalEvent: { method: CalendarMethod; content: string };
}

/**
 * Queues the REPLY through the send pipeline inside the command's transaction, records the
 * draft's change on the command, and returns its draft id.
 */
export type ImipReplySender = (
  tx: Transaction,
  ctx: CommandContext,
  request: ImipReplyRequest,
) => Promise<Id<'drf'>>;

/** The default sender: mail's `queueCalendarReply` (Gmail and SMTP; Outlook is refused). */
export function mailImipSender(now: () => number = Date.now): ImipReplySender {
  return async (tx, ctx, request) => {
    const queued = await queueCalendarReply(
      tx,
      ctx,
      {
        parentMessageId: request.parentMessageId,
        to: request.to,
        subject: request.subject,
        text: request.text,
        icalEvent: request.icalEvent,
      },
      now(),
    );
    ctx.recordChange(queued.change);
    return queued.draftId;
  };
}

const ANSWER_TEXT: Record<RsvpResponse, string> = {
  accepted: 'accepted',
  tentative: 'tentatively accepted',
  declined: 'declined',
};

/**
 * The REPLY for a verified, parsed REQUEST the user is invited to. Throws `ImipReplyError`
 * (from the builder) when a stored value cannot be written safely.
 */
export function imipReplyRequest(
  invite: InviteRow,
  user: { email: string; name: string | null },
  response: RsvpResponse,
  comment: string | null,
  now: Date,
): ImipReplyRequest {
  if (invite.state !== 'parsed' || !invite.verified || invite.method !== 'REQUEST') {
    throw new ServerError('conflict', 'Only verified invitations are answered by mail', {
      reason:
        invite.state !== 'parsed' ? 'unreadable' : invite.verified ? 'not_a_request' : 'unverified',
    });
  }
  if (!invite.uid || !invite.organizer) {
    throw new ServerError('conflict', 'The invitation has no UID or organizer', {
      reason: 'unreadable',
    });
  }
  const content = buildImipReply({
    uid: invite.uid,
    sequence: invite.sequence,
    recurrenceId: recurrenceIdFromText(invite.recurrenceId),
    start: inviteStart(invite),
    end: inviteEnd(invite),
    organizer: { email: invite.organizer.email, name: invite.organizer.name },
    attendee: user,
    response,
    comment,
    summary: invite.summary,
    dtstamp: now,
  });
  // Names go into headers: one line each (stored names that hold line breaks included).
  const userName = user.name ? cleanLine(user.name, TEXT_LIMITS.name) : null;
  const organizerName = invite.organizer.name
    ? cleanLine(invite.organizer.name, TEXT_LIMITS.name)
    : null;
  const who = userName ? `${userName} <${user.email}>` : user.email;
  const title = invite.summary ? `"${invite.summary.replace(/\s+/g, ' ')}"` : 'the invitation';
  const text = [`${who} has ${ANSWER_TEXT[response]} ${title}.`, ...(comment ? ['', comment] : [])];
  return {
    mailboxId: invite.mailboxId,
    parentMessageId: invite.messageId,
    from: { email: user.email, name: userName },
    to: { email: invite.organizer.email, name: organizerName },
    subject: replySubject(response, invite.summary),
    text: text.join('\n'),
    icalEvent: { method: 'REPLY', content },
  };
}
