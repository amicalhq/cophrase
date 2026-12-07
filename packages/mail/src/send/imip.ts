// SPDX-License-Identifier: AGPL-3.0-only

// Calendar replies (iMIP, RFC 6047) through the send pipeline: the calendar module answers an
// invitation without a linked event by mail. The reply is a draft the server builds and queues
// at once in the user's command (never on its own): To the organizer, a reply in the
// invitation's thread from the invitation's mailbox, its `text/calendar` part in
// `drafts.ical_event`. It is never saved to the provider's drafts (`local_only`), never edited
// (save and unsend refuse it), and only raw-MIME providers send it (Gmail, SMTP): Graph's send
// refuses an iMIP part, so Outlook mailboxes are refused here. The send job sends it like any
// queued draft, so it shows in Sent.
import { organizationScope } from '@cophrase/db';
import { CALENDAR_METHODS, type CalendarMethod } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { ServerError, type CommandChange, type RequestContext } from '@cophrase/server';
import { eq } from 'drizzle-orm';
import { newRfcMessageId, replyReferences } from '../drafts/build.ts';
import { snippetOf } from '../drafts/rows.ts';
import { hasMailboxRight } from '../access.ts';
import { readableMessage } from '../read.ts';
import { drafts, mailboxes } from '../schema.ts';
import { draftChange, ensureSendJobTx } from './state.ts';

/** The MIME builder's limit for an iMIP part (UTF-16 code units). */
const MAX_ICAL_EVENT_LENGTH = 256 * 1024;

export interface CalendarReplyRequest {
  /** The invitation being answered; the reply goes from its mailbox, in its thread. */
  parentMessageId: Id<'msg'>;
  to: { email: string; name: string | null };
  subject: string;
  /** Plain text for clients that ignore the calendar part. */
  text: string;
  icalEvent: { method: CalendarMethod; content: string };
}

export interface QueuedCalendarReply {
  draftId: Id<'drf'>;
  /** The draft's feed change, for the command to record. */
  change: CommandChange;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** One line of header text: controls dropped, whitespace runs (newlines, tabs) one space. */
function headerText(value: string | null | undefined): string | null {
  if (!value) return null;
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    const space =
      code === 0x09 || code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
    if (space) out += ' ';
    else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    else out += char;
  }
  const line = out.replace(/ {2,}/g, ' ').trim().slice(0, 998);
  return line.length > 0 ? line : null;
}

/** Whether the mailbox can send a calendar reply (raw MIME with send access). */
export function canSendCalendarReply(mailbox: {
  provider: string;
  capabilities: { send?: boolean };
}): boolean {
  return mailbox.provider !== 'microsoft' && mailbox.capabilities.send === true;
}

/**
 * Queues the reply in the caller's transaction and makes sure the send job runs now. Throws
 * `ServerError` when the mailbox cannot send it or the part is not a calendar part.
 */
export async function queueCalendarReply(
  tx: Transaction,
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  request: CalendarReplyRequest,
  now: number = Date.now(),
): Promise<QueuedCalendarReply> {
  if (
    !CALENDAR_METHODS.includes(request.icalEvent.method) ||
    request.icalEvent.content.length === 0 ||
    request.icalEvent.content.length > MAX_ICAL_EVENT_LENGTH
  ) {
    throw new ServerError('bad_request', 'Not a calendar reply');
  }
  const parent = await readableMessage(ctx, tx, request.parentMessageId);
  // The reply goes out from the parent's mailbox: the caller must be able to send from it.
  if (!(await hasMailboxRight(ctx, tx, parent.mailboxId, 'send'))) {
    throw new ServerError('forbidden', 'You can’t send from this mailbox', {
      mailboxId: parent.mailboxId,
    });
  }
  const [mailbox] = await tx
    .select({
      id: mailboxes.id,
      address: mailboxes.address,
      displayName: mailboxes.displayName,
      provider: mailboxes.provider,
      capabilities: mailboxes.capabilities,
    })
    .from(mailboxes)
    .where(
      organizationScope(ctx.organizationId).where(mailboxes, eq(mailboxes.id, parent.mailboxId)),
    );
  if (!mailbox) throw new ServerError('not_found', 'Mailbox not found');
  if (!canSendCalendarReply(mailbox)) {
    throw new ServerError('capability_unavailable', 'This account cannot send a calendar reply', {
      reason: 'send_not_allowed',
    });
  }
  const id = newId('drf');
  // Header values on one line, so the MIME builder never refuses this server-built message.
  const fromName = headerText(mailbox.displayName);
  const toName = headerText(request.to.name);
  const from = { email: mailbox.address, ...(fromName ? { name: fromName } : {}) };
  const to = { email: request.to.email, ...(toName ? { name: toName } : {}) };
  const subject = headerText(request.subject) ?? '';
  const sendAt = new Date(now);
  const html = request.text
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('');
  await tx.insert(drafts).values(
    organizationScope(ctx.organizationId).values({
      id,
      userId: ctx.userId,
      mailboxId: mailbox.id,
      kind: 'reply',
      fromAddress: from,
      addresses: { to: [to], cc: [], bcc: [] },
      subject,
      snippet: snippetOf(request.text),
      bodyHtml: html,
      bodyText: request.text,
      parentMailboxId: parent.mailboxId,
      parentProviderMessageId: parent.providerMessageId,
      parentProviderThreadId: parent.providerThreadId,
      rfcMessageId: newRfcMessageId(from.email, mailbox.address, now),
      inReplyTo: parent.rfcMessageId,
      references: replyReferences(parent),
      state: 'queued',
      sendAt,
      providerSync: 'local_only',
      icalEvent: request.icalEvent,
      revision: 1,
      editedRevision: 1,
      createdAt: sendAt,
      updatedAt: sendAt,
    }),
  );
  const [row] = await tx
    .select()
    .from(drafts)
    .where(organizationScope(ctx).where(drafts, eq(drafts.id, id)));
  await ensureSendJobTx(tx, { id: mailbox.id, organizationId: ctx.organizationId }, sendAt);
  return { draftId: id, change: await draftChange(tx, row!) };
}
