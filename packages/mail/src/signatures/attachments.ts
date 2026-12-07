// SPDX-License-Identifier: AGPL-3.0-only

// Owned-blob attachments of signatures and templates (stored as a jsonb list on the row). Blob
// ids have no foreign key to `blobs` (module boundary), so storing one goes through
// `BlobService.requireForReference` in the same transaction: it share-locks the blobs, refuses
// missing ids and releases the user's completed uploads of them. Size and type are then taken
// from the blob row (the sniffed type), never from the client. Inline images must sniff as
// PNG, JPEG, GIF or WebP and carry a Content-ID (the HTML references them by `cid:` or by their
// blob URL, which the outgoing profile turns into `cid:` at send).
import {
  INLINE_IMAGE_TYPES,
  type DraftAttachment,
  type StoredAttachment,
} from '@cophrase/contracts';
import { blobs, type Transaction, organizationScope, type ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { ServerError, type BlobService } from '@cophrase/server';
import { inArray } from 'drizzle-orm';

export interface AttachmentRules {
  /** Signatures carry inline images only. */
  inlineOnly: boolean;
}

const isInlineImage = (mimeType: string) =>
  (INLINE_IMAGE_TYPES as readonly string[]).includes(mimeType.toLowerCase());

/** Validates the attachments, takes size and type from the blobs and pins them for reference. */
export async function storeAttachments(
  tx: Transaction,
  blobService: BlobService | undefined,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  attachments: readonly DraftAttachment[],
  rules: AttachmentRules,
): Promise<StoredAttachment[]> {
  if (attachments.length === 0) return [];
  if (!blobService) {
    throw new ServerError('capability_unavailable', 'Images and files need the blob store');
  }
  const ids = [...new Set(attachments.map((attachment) => attachment.blobId))];
  await blobService.requireForReference(tx, owner, ids);
  const rows = await tx
    .select({ id: blobs.id, size: blobs.size, mimeType: blobs.mimeType, kind: blobs.kind })
    .from(blobs)
    .where(organizationScope(owner.organizationId).where(blobs, inArray(blobs.id, ids)));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const contentIds = new Set<string>();
  return attachments.map((attachment, index) => {
    const blob = byId.get(attachment.blobId);
    if (!blob || blob.kind !== 'owned') {
      throw new ServerError('not_found', 'Attachment not found', { missing: [attachment.blobId] });
    }
    if (rules.inlineOnly && !attachment.inline) {
      throw new ServerError('bad_request', 'A signature carries inline images only', { index });
    }
    if (attachment.inline && !isInlineImage(blob.mimeType)) {
      throw new ServerError('bad_request', 'Inline images must be PNG, JPEG, GIF or WebP', {
        index,
      });
    }
    let contentId = attachment.contentId;
    if (attachment.inline) {
      contentId ??= `${attachment.blobId}.${index}@inline`;
      if (contentIds.has(contentId)) {
        throw new ServerError('bad_request', 'Content-IDs must be unique', { index });
      }
      contentIds.add(contentId);
    }
    return {
      blobId: attachment.blobId,
      filename: attachment.filename,
      mimeType: blob.mimeType,
      size: blob.size,
      inline: attachment.inline,
      contentId: attachment.inline ? contentId : null,
    };
  });
}
