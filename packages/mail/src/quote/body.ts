// SPDX-License-Identifier: AGPL-3.0-only

// What drafts (provider push) and the send pipeline call to get a draft's outgoing HTML, text
// and the inline parts it must carry. Reads the draft (the caller's own), its attachments, its
// signature and its quoted original, all scoped by organization and author.
import { organizationScope } from '@cophrase/db';
import type { StoredAttachment } from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ProviderAttachment } from '@cophrase/mail-providers';
import type { RequestContext } from '@cophrase/server';
import { and, asc, eq } from 'drizzle-orm';
import type { MailModuleOptions } from '../options.ts';
import { attachments, draftAttachments, messages, signatures } from '../schema.ts';
import { loadQuote, ownDraft, type DraftRow } from './load.ts';
import {
  OutgoingHtmlError,
  assembleOutgoing,
  type OutgoingBody,
  type QuotedPart,
} from './outgoing.ts';

type Ctx = Pick<RequestContext, 'userId' | 'organizationId'>;

/**
 * Origins whose URLs are local to this server: `MailModuleOptions.localOrigins` (every origin
 * the API is reached under) and the origin `blobUrl` builds blob URLs on for a server on a network
 * (`https://<api>/v1/...`). Desktop blob URLs use the `cophrase:` scheme, which the outgoing
 * profile treats as local anyway; blob and upload paths are local on any host
 * (`LOCAL_BLOB_PATHS`).
 */
export function localOrigins(
  options: Pick<MailModuleOptions, 'blobUrl' | 'localOrigins'>,
): string[] {
  const origins = new Set<string>();
  const add = (raw: string) => {
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin);
    } catch {
      // Not a URL: ignored.
    }
  };
  for (const origin of options.localOrigins ?? []) add(origin);
  if (options.blobUrl) add(options.blobUrl('/v1/'));
  return [...origins];
}

/** A draft's attachments in order, as `StoredAttachment`s. */
export async function draftAttachmentList(
  db: Executor,
  ctx: Ctx,
  draftId: Id<'drf'>,
): Promise<StoredAttachment[]> {
  const rows = await db
    .select()
    .from(draftAttachments)
    .where(
      organizationScope(ctx.organizationId).where(
        draftAttachments,
        eq(draftAttachments.draftId, draftId),
      ),
    )
    .orderBy(asc(draftAttachments.position));
  return rows.map((r) => ({
    blobId: r.blobId,
    filename: r.filename,
    mimeType: r.mimeType,
    size: r.size,
    inline: r.inline,
    contentId: r.contentId,
  }));
}

async function draftSignature(db: Executor, ctx: Ctx, draft: DraftRow) {
  if (!draft.signatureId) return null;
  const [row] = await db
    .select({ html: signatures.html, attachments: signatures.attachments })
    .from(signatures)
    .where(
      organizationScope(ctx.organizationId).where(
        signatures,
        eq(signatures.id, draft.signatureId),
        eq(signatures.userId, ctx.userId),
      ),
    );
  if (!row) return null;
  const list = Array.isArray(row.attachments) ? (row.attachments as StoredAttachment[]) : [];
  return { html: row.html, attachments: list };
}

export interface BuildOutgoingOptions {
  /** IANA zone for the quote's date; default the user's saved zone (src/quote/load.ts). */
  timeZone?: string;
  /** Include the draft's signature (default true). */
  signature?: boolean;
}

/**
 * The outgoing HTML, text and inline parts for the caller's draft. Throws `OutgoingHtmlError`
 * without an outgoing sanitizer or when the HTML is refused (over the caps): never sends the
 * client's HTML as is.
 */
export async function buildOutgoingBody(
  db: Executor,
  ctx: Ctx,
  options: MailModuleOptions,
  draftOrId: DraftRow | Id<'drf'>,
  build: BuildOutgoingOptions = {},
): Promise<OutgoingBody> {
  const sanitizer = options.outgoing;
  if (!sanitizer) throw new OutgoingHtmlError('No outgoing HTML sanitizer configured');
  const draft = typeof draftOrId === 'string' ? await ownDraft(db, ctx, draftOrId) : draftOrId;
  if (!draft || draft.organizationId !== ctx.organizationId || draft.userId !== ctx.userId) {
    throw new OutgoingHtmlError('Draft not found');
  }
  const [attachmentList, signature, quote] = await Promise.all([
    draftAttachmentList(db, ctx, draft.id),
    build.signature === false ? null : draftSignature(db, ctx, draft),
    loadQuote(db, ctx, options, draft, build.timeZone ? { timeZone: build.timeZone } : {}),
  ]);
  return assembleOutgoing(sanitizer, {
    body: { html: draft.bodyHtml, text: draft.bodyText },
    attachments: attachmentList,
    signature,
    quote: quote?.input ?? null,
    localOrigins: localOrigins(options),
  });
}

/**
 * The bytes of a quoted original's inline part (cache first, then the provider), or null when
 * it is gone. Scoped by organization; the caller already resolved the part through its draft.
 */
export async function quotedPartBytes(
  db: Executor,
  ctx: Ctx,
  options: Pick<MailModuleOptions, 'blobCache' | 'fetchBlob'>,
  part: Pick<QuotedPart, 'attachmentId' | 'messageId'>,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const [row] = await db
    .select({ attachment: attachments, message: messages })
    .from(attachments)
    .innerJoin(
      messages,
      organizationScope(ctx).where(messages, eq(messages.id, attachments.messageId)),
    )
    .where(
      organizationScope(ctx).where(
        attachments,
        and(
          eq(attachments.id, part.attachmentId),
          eq(attachments.messageId, part.messageId),
          eq(attachments.organizationId, ctx.organizationId),
          eq(messages.organizationId, ctx.organizationId),
        ),
      ),
    );
  if (!row) return null;
  const { attachment, message } = row;
  if (options.blobCache && attachment.blobCacheKey) {
    const cached = await options.blobCache.get(attachment.blobCacheKey);
    if (cached) return cached;
  }
  if (!options.fetchBlob) return null;
  const providerAttachment: ProviderAttachment = {
    providerRef: attachment.providerRef,
    filename: attachment.filename,
    mimeType: attachment.mimeType,
    size: attachment.size,
    contentId: attachment.contentId,
    inline: attachment.inline,
  };
  const data = await options.fetchBlob({
    mailboxId: message.mailboxId,
    organizationId: message.organizationId,
    messageId: message.id,
    providerMessageId: message.providerMessageId,
    attachmentId: attachment.id,
    attachment: providerAttachment,
    ...(signal ? { signal } : {}),
  });
  if (data && options.blobCache) {
    const key = await options.blobCache.put(data);
    if (key !== attachment.blobCacheKey) {
      await db
        .update(attachments)
        .set({ blobCacheKey: key })
        .where(
          organizationScope(ctx.organizationId).where(
            attachments,
            eq(attachments.id, attachment.id),
          ),
        );
    }
  }
  return data;
}
