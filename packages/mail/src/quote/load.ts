// SPDX-License-Identifier: AGPL-3.0-only

// Loading a draft's quoted original: the message by provider identity (organization, mailbox,
// provider message ID), its body (fetched from the provider when not stored yet), its inline
// parts and the attribution. Shared by the quote route and the send-time assembly.
import { organizationScope, trustedScope } from '@cophrase/db';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { RequestContext } from '@cophrase/server';
import { eq, isNotNull, isNull } from 'drizzle-orm';
import { canReadThread } from '../read.ts';
import { discoverInlineParts } from '../inline-parts.ts';
import type { MailModuleOptions } from '../options.ts';
import { upsertBodies } from '../repository.ts';
import { attachments, drafts, messageBodies, messages } from '../schema.ts';
import { readUserSetting } from '../views.ts';
import { forwardAttribution, replyAttribution, safeTimeZone } from './attribution.ts';
import type { OriginalInlinePart, QuoteInput } from './outgoing.ts';

type Ctx = Pick<RequestContext, 'userId' | 'organizationId'>;
export type DraftRow = typeof drafts.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;

/** The caller's own draft (scoped by organization and author), or null. */
export async function ownDraft(
  db: Executor,
  ctx: Ctx,
  draftId: Id<'drf'>,
): Promise<DraftRow | null> {
  const [row] = await db
    .select()
    .from(drafts)
    .where(
      organizationScope(ctx.organizationId).where(
        drafts,
        eq(drafts.id, draftId),
        eq(drafts.userId, ctx.userId),
        isNull(drafts.discardedAt),
      ),
    );
  return row ?? null;
}

export interface LoadedQuote {
  input: QuoteInput;
  message: MessageRow;
}

/**
 * The zone quote dates are written in: the user's `general.timeZone`, else the host's zone
 * (an unknown zone falls back to UTC).
 */
export async function quoteTimeZone(db: Executor, ctx: Ctx): Promise<string> {
  const general = await readUserSetting(db, ctx, 'general');
  return safeTimeZone(general.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
}

/**
 * The draft's quoted original, or null when the draft has none or it cannot be found (no
 * longer synced, or in a mailbox or thread the caller cannot read).
 */
export async function loadQuote(
  db: Executor,
  ctx: Ctx,
  options: Pick<MailModuleOptions, 'fetchBody' | 'fetchAttachments'>,
  draft: DraftRow,
  settings: { timeZone?: string } = {},
): Promise<LoadedQuote | null> {
  if (!draft.quoteMailboxId || !draft.quoteProviderMessageId || !draft.quoteMode) return null;
  const [message] = await db
    .select()
    .from(messages)
    .where(
      organizationScope(ctx.organizationId).where(
        messages,
        eq(messages.mailboxId, draft.quoteMailboxId),
        eq(messages.providerMessageId, draft.quoteProviderMessageId),
      ),
    );
  if (!message) return null;
  // Its mailbox, or (a reply on a thread granted to the caller on its own) its thread.
  if (!(await canReadThread(ctx, db, draft.quoteMailboxId, message.threadId))) return null;
  const body = await messageBody(db, options, message);
  const parts = await db
    .select({
      attachmentId: attachments.id,
      contentId: attachments.contentId,
      filename: attachments.filename,
      mimeType: attachments.mimeType,
      size: attachments.size,
    })
    .from(attachments)
    .where(
      organizationScope(ctx.organizationId).where(
        attachments,
        eq(attachments.messageId, message.id),
        isNotNull(attachments.contentId),
      ),
    );
  const inlineParts: OriginalInlinePart[] = parts.map((p) => ({
    ...p,
    contentId: p.contentId!.trim().replace(/^<|>$/g, ''),
  }));
  const timeZone = settings.timeZone ?? (await quoteTimeZone(db, ctx));
  const source = {
    from: message.addresses.from ?? null,
    to: message.addresses.to ?? [],
    cc: message.addresses.cc ?? [],
    subject: message.subject,
    date: message.internalDate,
  };
  const kind = draft.kind === 'forward' ? 'forward' : 'reply';
  return {
    message,
    input: {
      kind,
      mode: draft.quoteMode,
      attribution:
        kind === 'forward'
          ? forwardAttribution(source, timeZone)
          : replyAttribution(source, timeZone),
      messageId: message.id,
      original: { html: body?.html ?? null, text: body?.text ?? null },
      inlineParts,
    },
  };
}

/**
 * A message's stored body, fetched from the provider (and stored) when missing, with the inline
 * parts it references listed: callers go on to read those rows. A failed list throws.
 */
export async function messageBody(
  db: Executor,
  options: Pick<MailModuleOptions, 'fetchBody' | 'fetchAttachments'>,
  message: MessageRow,
): Promise<{ html: string | null; text: string | null } | null> {
  const read = async () =>
    (
      await db
        .select({ html: messageBodies.html, text: messageBodies.text })
        .from(messageBodies)
        .where(
          organizationScope(trustedScope(message.organizationId)).where(
            messageBodies,
            eq(messageBodies.messageId, message.id),
          ),
        )
    )[0] ?? null;
  const stored = await read();
  if (stored) await discoverInlineParts(db, options, message, stored.html);
  if (stored || !options.fetchBody) return stored;
  const fetched = await options.fetchBody({
    mailboxId: message.mailboxId,
    organizationId: message.organizationId,
    messageId: message.id,
    providerMessageId: message.providerMessageId,
  });
  if (!fetched) return null;
  await db.transaction((tx) =>
    upsertBodies(
      tx,
      { id: message.mailboxId, organizationId: trustedScope(message.organizationId) },
      [
        {
          providerMessageId: message.providerMessageId,
          html: fetched.html,
          text: fetched.text,
          messageRevision: message.revision,
        },
      ],
    ),
  );
  await discoverInlineParts(db, options, message, fetched.html);
  return (await read()) ?? { html: fetched.html, text: fetched.text };
}
