// SPDX-License-Identifier: AGPL-3.0-only

// Copying a synced message's attachments into owned blobs: a forward's originals (at create)
// and an adopted provider draft's files (when its content loads). Bytes are staged outside any
// transaction (cache first, then the provider) and committed with the draft_attachments rows
// in the transaction that stores them, so blob collection never sees a half-made reference.
import { organizationScope, trustedScope } from '@cophrase/db';
import { INLINE_IMAGE_TYPES, type StoredAttachment } from '@cophrase/contracts';
import type { Executor, Transaction, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ProviderAttachment } from '@cophrase/mail-providers';
import type { BlobService, StagedBlob } from '@cophrase/server';
import { asc, eq } from 'drizzle-orm';
import type { MailModuleOptions } from '../options.ts';
import type { MessageRow } from '../quote/load.ts';
import { attachments, draftAttachments } from '../schema.ts';

/** One file staged for a draft. */
export interface StagedAttachment {
  staged: StagedBlob;
  filename: string;
  mimeType: string;
  inline: boolean;
  contentId: string | null;
}

/** A copied file's bytes went missing at the provider (deleted meanwhile): it is left out. */
export interface CopyResult {
  staged: StagedAttachment[];
  missing: number;
}

type AttachmentRow = typeof attachments.$inferSelect;

/** The bytes of a synced attachment (cache, then provider), or null when gone. */
export async function attachmentBytes(
  db: Executor,
  options: Pick<MailModuleOptions, 'blobCache' | 'fetchBlob'>,
  message: MessageRow,
  row: AttachmentRow,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  if (options.blobCache && row.blobCacheKey) {
    const cached = await options.blobCache.get(row.blobCacheKey);
    if (cached) return cached;
  }
  if (!options.fetchBlob) return null;
  const attachment: ProviderAttachment = {
    providerRef: row.providerRef,
    filename: row.filename,
    mimeType: row.mimeType,
    size: row.size,
    contentId: row.contentId,
    inline: row.inline,
  };
  const data = await options.fetchBlob({
    mailboxId: message.mailboxId,
    organizationId: message.organizationId,
    messageId: message.id,
    providerMessageId: message.providerMessageId,
    attachmentId: row.id,
    attachment,
    ...(signal ? { signal } : {}),
  });
  if (data && options.blobCache) {
    const key = await options.blobCache.put(data);
    if (key !== row.blobCacheKey) {
      await db
        .update(attachments)
        .set({ blobCacheKey: key })
        .where(
          organizationScope(trustedScope(message.organizationId)).where(
            attachments,
            eq(attachments.id, row.id),
          ),
        );
    }
  }
  return data;
}

/**
 * Stages a message's attachments as owned blobs. `which`: `files` leaves out inline parts a
 * quote re-attaches (forwards), `all` keeps them (adopted drafts, whose body references them).
 * A provider error propagates (the caller's command or route fails, nothing is stored).
 */
// `message` (here and above) was read for the caller in their workspace: its rows are there too.
export async function stageMessageAttachments(
  db: Executor,
  options: Pick<MailModuleOptions, 'blobCache' | 'fetchBlob'>,
  blobs: BlobService,
  message: MessageRow,
  which: 'files' | 'all',
  signal?: AbortSignal,
): Promise<CopyResult> {
  const rows = await db
    .select()
    .from(attachments)
    .where(
      organizationScope(trustedScope(message.organizationId)).where(
        attachments,
        eq(attachments.messageId, message.id),
      ),
    )
    .orderBy(asc(attachments.id));
  const wanted = which === 'all' ? rows : rows.filter((row) => !(row.inline && row.contentId));
  const staged: StagedAttachment[] = [];
  let missing = 0;
  try {
    for (const row of wanted) {
      const data = await attachmentBytes(db, options, message, row, signal);
      if (!data) {
        missing += 1;
        continue;
      }
      const blob = await blobs.stage(message.organizationId, data, {
        declaredType: row.mimeType,
      });
      // Only images can be a draft's inline parts; any other stays attached as a file.
      const inline =
        which === 'all' &&
        row.inline &&
        row.contentId !== null &&
        (INLINE_IMAGE_TYPES as readonly string[]).includes(blob.mimeType);
      staged.push({
        staged: blob,
        filename: row.filename.trim() === '' ? 'attachment' : row.filename,
        mimeType: blob.mimeType,
        inline,
        contentId: inline ? row.contentId!.trim().replace(/^<|>$/g, '') : null,
      });
    }
  } catch (error) {
    await discardStaged(blobs, staged);
    throw error;
  }
  return { staged, missing };
}

/** Removes staged files that will not be committed. */
export async function discardStaged(blobs: BlobService, staged: readonly StagedAttachment[]) {
  await Promise.all(staged.map((file) => blobs.discard(file.staged).catch(() => {})));
}

/**
 * Commits staged files as owned blobs and appends them to the draft's attachments from
 * `position`. Run in the transaction that stores the draft.
 */
export async function commitStagedAttachments(
  tx: Transaction,
  blobs: BlobService,
  owner: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  draftId: Id<'drf'>,
  staged: readonly StagedAttachment[],
  position = 0,
): Promise<StoredAttachment[]> {
  const stored: StoredAttachment[] = [];
  for (const [index, file] of staged.entries()) {
    const blob = await blobs.commit(tx, file.staged, { createdBy: owner.userId });
    await blobs.requireForReference(tx, owner, [blob.id]);
    const row = {
      draftId,
      position: position + index,
      organizationId: owner.organizationId,
      blobId: blob.id,
      filename: file.filename,
      mimeType: blob.mimeType,
      size: blob.size,
      inline: file.inline,
      contentId: file.contentId,
    };
    await tx.insert(draftAttachments).values(organizationScope(owner).values(row));
    stored.push({
      blobId: blob.id,
      filename: row.filename,
      mimeType: row.mimeType,
      size: row.size,
      inline: row.inline,
      contentId: row.contentId,
    });
  }
  return stored;
}
