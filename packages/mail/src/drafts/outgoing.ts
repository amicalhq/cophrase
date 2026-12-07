// SPDX-License-Identifier: AGPL-3.0-only

// A draft as an `OutgoingMessage`: what every provider push (and the send pipeline) hands the
// adapter. The HTML is always rebuilt with the outgoing profile (`buildOutgoingBody`): signature
// and quote appended, local references rewritten or dropped. The client's HTML never leaves as
// is. Attachment bytes are read from the owned blob store (and the quoted original's inline
// parts from the cache or provider) on demand, each `open()` from the start.
import { organizationScope, trustedScope } from '@cophrase/db';
import { DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES, type Address } from '@cophrase/contracts';
import type { Database } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import {
  buildOutgoingMessage,
  type OutgoingAttachment,
  type OutgoingMessage,
} from '@cophrase/mail-providers';
import { eq } from 'drizzle-orm';
import type { MailModuleOptions } from '../options.ts';
import { sendAsAliases } from '../schema.ts';
import { buildOutgoingBody, draftAttachmentList, quotedPartBytes } from '../quote/body.ts';
import { OutgoingHtmlError } from '../quote/outgoing.ts';
import { LARGE_DRAFT_BYTES, type DraftRow } from './rows.ts';

export interface OutgoingDraft {
  message: OutgoingMessage;
  /** Estimated raw size (base64 attachments and both bodies). */
  estimatedBytes: number;
}

/** Thrown when an attachment's owned blob is gone (a push or send cannot carry it). */
export class MissingBlobError extends Error {
  readonly blobId: string;

  constructor(blobId: string) {
    super('A draft attachment is missing from the blob store');
    this.name = 'MissingBlobError';
    this.blobId = blobId;
  }
}

async function* bytesOf(
  load: () => Promise<AsyncIterable<Uint8Array> | Uint8Array | null>,
  id: string,
): AsyncIterable<Uint8Array> {
  const body = await load();
  if (!body) throw new MissingBlobError(id);
  if (body instanceof Uint8Array) {
    yield body;
    return;
  }
  for await (const chunk of body) yield chunk;
}

/** The raw size a message of these parts would have: base64 grows bytes by 4/3. */
export function estimateRawBytes(parts: {
  html: string;
  text: string;
  attachmentBytes: number;
}): number {
  return Math.ceil(parts.attachmentBytes * (4 / 3)) + parts.html.length + parts.text.length + 4096;
}

/** Whether a draft pushes only on close and before send (over `LARGE_DRAFT_BYTES`). */
export function isLargeDraft(estimatedBytes: number): boolean {
  return estimatedBytes > LARGE_DRAFT_BYTES;
}

/**
 * Builds the draft's outgoing message. `structured` (Graph) skips the raw MIME forms. Throws
 * `OutgoingHtmlError` without an outgoing sanitizer, and the MIME builder's
 * `HeaderValidationError` for a bad header (an unsendable recipient in a draft is allowed: the
 * send checks recipients).
 */
export async function outgoingDraft(
  db: Database,
  options: MailModuleOptions,
  draft: DraftRow,
  { structured }: { structured: boolean },
): Promise<OutgoingDraft> {
  const ctx = { userId: draft.userId, organizationId: trustedScope(draft.organizationId) };
  const body = await buildOutgoingBody(db, ctx, options, draft);
  const list = await draftAttachmentList(db, ctx, draft.id);
  const blobs = options.blobs;
  const fromBlob = (blobId: Id<'blb'>) => async () => {
    if (!blobs) return null;
    const opened = await blobs.open(db, trustedScope(draft.organizationId), blobId);
    return opened ? (opened.body as AsyncIterable<Uint8Array>) : null;
  };
  const files: OutgoingAttachment[] = [];
  for (const file of list.filter((entry) => !entry.inline)) {
    files.push({
      filename: file.filename,
      mimeType: file.mimeType,
      size: file.size,
      inline: false,
      contentId: null,
      open: () => bytesOf(fromBlob(file.blobId), file.blobId),
    });
  }
  for (const file of body.inline) {
    files.push({
      filename: file.filename,
      mimeType: file.mimeType,
      size: file.size,
      inline: true,
      contentId: file.contentId,
      open: () => bytesOf(fromBlob(file.blobId), file.blobId),
    });
  }
  // The size of the bytes themselves: a provider's listed size can differ (Graph's counts the
  // attachment's metadata too), and adapters refuse a part whose size doesn't match. One part at a
  // time, keeping none of them; past the limit the listed sizes do, as the send refuses it anyway.
  let quotedBytes = 0;
  for (const part of body.quotedParts) {
    let size = part.size;
    if (quotedBytes <= DEFAULT_MAX_MESSAGE_ATTACHMENT_BYTES) {
      const bytes = await quotedPartBytes(db, ctx, options, part);
      if (!bytes) throw new MissingBlobError(part.attachmentId);
      size = bytes.byteLength;
    }
    quotedBytes += size;
    files.push({
      filename: part.filename,
      mimeType: part.mimeType,
      size,
      inline: true,
      contentId: part.sentContentId,
      open: () => bytesOf(() => quotedPartBytes(db, ctx, options, part), part.attachmentId),
    });
  }
  const from: Address | null = draft.fromAddress ?? null;
  if (!from) throw new OutgoingHtmlError('The draft has no From address');
  // Provider IDs mean something only in their own mailbox: a reply sent from another account
  // threads by In-Reply-To and References alone (Graph then makes the draft from MIME).
  const parent =
    draft.parentProviderMessageId &&
    draft.parentProviderThreadId &&
    draft.parentMailboxId === draft.mailboxId
      ? {
          providerMessageId: draft.parentProviderMessageId,
          providerThreadId: draft.parentProviderThreadId,
        }
      : null;
  let replyTo: Address[] = [];
  if (draft.aliasId) {
    const [alias] = await db
      .select({ replyTo: sendAsAliases.replyTo })
      .from(sendAsAliases)
      .where(
        organizationScope(trustedScope(draft.organizationId)).where(
          sendAsAliases,
          eq(sendAsAliases.mailboxId, draft.mailboxId),
          eq(sendAsAliases.id, draft.aliasId),
        ),
      );
    if (alias?.replyTo) replyTo = [{ email: alias.replyTo }];
  }
  const message = buildOutgoingMessage(
    {
      kind: draft.kind,
      rfcMessageId: draft.rfcMessageId,
      from,
      replyTo,
      to: draft.addresses.to,
      cc: draft.addresses.cc,
      bcc: draft.addresses.bcc,
      subject: draft.subject,
      html: body.html,
      text: body.text,
      inReplyTo: draft.inReplyTo,
      references: draft.references,
      parent,
      attachments: files,
      // A calendar reply's iMIP part (only raw MIME carries it; the send job refuses Graph).
      ...(draft.icalEvent ? { icalEvent: draft.icalEvent } : {}),
    },
    { structured },
  );
  const attachmentBytes = files.reduce((sum, file) => sum + file.size, 0);
  return {
    message,
    estimatedBytes: estimateRawBytes({ html: body.html, text: body.text, attachmentBytes }),
  };
}
