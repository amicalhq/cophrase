// SPDX-License-Identifier: AGPL-3.0-only

// Loading a provider draft's body and attachments into its row ("metadata eagerly, body on
// open"): for drafts adopted from the provider and local drafts replaced by an edit made
// elsewhere (`providerContentPending`). Runs on `GET /v1/mail/drafts/:id` and before a save,
// outside any transaction for the provider calls; the store re-checks that the row still
// waits for exactly this provider version, and a load that lost that race starts over for the
// version the row waits for now.
//
// Graph and IMAP keep one message identity across a draft's versions, so a body stored for that
// message may be an older version: their bodies are read from the provider. A fetch can only
// return the version the row names or a newer one, and a newer one is replaced by the same rule
// once the drafts job sees it. A Gmail version is a message of its own, so its stored body is
// always the right one.
import { trustedScope } from '@cophrase/db';
import type { Database } from '@cophrase/db';
import type { ProviderDraftRef } from '@cophrase/mail-providers';
import { ServerError } from '@cophrase/server';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { ChangeBuffer } from '../change-buffer.ts';
import type { MailModuleOptions } from '../options.ts';
import { messageBody, type MessageRow } from '../quote/load.ts';
import { draftAttachments, drafts, labels, messageLabels, messages } from '../schema.ts';
import {
  commitStagedAttachments,
  discardStaged,
  stageMessageAttachments,
  type StagedAttachment,
} from './attachments.ts';
import {
  DRAFTS_ACTOR,
  bufferDraft,
  bumpRevision,
  lockDraft,
  providerContentPending,
  snippetOf,
  draftScope,
  type DraftRow,
} from './rows.ts';
import { metadataOf, parseDraftRef, refMessageId } from './transitions.ts';

/** Loads of one request before a provider that keeps changing is left for a retry. */
const MAX_LOADS = 3;

type DraftScope = Pick<DraftRow, 'organizationId' | 'mailboxId'>;

/** The provider message that holds a linked draft's content, or null without a valid ref. */
export function contentMessageId(row: Pick<DraftRow, 'providerRef'>): string | null {
  const ref = parseDraftRef(row.providerRef);
  return ref ? refMessageId(ref) : null;
}

/** The synced message for a provider message id in the draft's mailbox, or null. */
export async function syncedMessage(
  db: Database,
  row: DraftScope,
  providerMessageId: string,
): Promise<MessageRow | null> {
  const [message] = await db
    .select()
    .from(messages)
    .where(
      draftScope(row).where(
        messages,
        eq(messages.mailboxId, row.mailboxId),
        eq(messages.providerMessageId, providerMessageId),
        isNull(messages.deletedAt),
      ),
    );
  return message ?? null;
}

/**
 * The synced message of a draft at `version`, or null until sync has stored that version, so its
 * metadata and attachment rows never describe an older one. Gmail: the version is the message.
 * Graph: both carry the `changeKey`. IMAP: the version is a UID, which the message's placement
 * in the Drafts folder records (its own provider version is a MODSEQ, or nothing).
 */
export async function messageAtVersion(
  db: Database,
  row: DraftScope,
  ref: ProviderDraftRef,
  version: string,
): Promise<MessageRow | null> {
  const message = await syncedMessage(db, row, refMessageId(ref));
  if (!message) return null;
  if (ref.provider === 'microsoft') {
    return message.providerVersion === null || message.providerVersion === version ? message : null;
  }
  if (ref.provider === 'imap') {
    const [placement] = await db
      .select({ uid: messageLabels.uid })
      .from(messageLabels)
      .innerJoin(labels, eq(labels.id, messageLabels.labelId))
      .where(and(eq(messageLabels.messageId, message.id), eq(labels.providerId, ref.folder)));
    return placement?.uid != null && placement.uid < Number(version) ? null : message;
  }
  return message;
}

/**
 * The draft body as stored from provider HTML: cleaned by the incoming sanitizer, `cid:` kept
 * for the draft's inline attachments. The sanitizer keeps only URLs on the deployment's blob
 * routes, so a `cid:` passes through as such a URL (unguessable: the mail cannot forge one).
 */
function storedHtml(options: MailModuleOptions, html: string | null): string {
  if (!html || !options.sanitize) return '';
  const passing = options.blobUrl?.(`/v1/mail/blobs/draft-cid-${randomUUID()}/`);
  const clean = options.sanitize(html, {
    remoteImages: 'allow',
    rewriteUrl: (url) => {
      if (!url.startsWith('cid:')) return null;
      if (!passing) return url;
      return `${passing}${encodeURIComponent(url.slice(4)).replaceAll('%40', '@')}`;
    },
  }).html;
  return passing ? clean.replaceAll(passing, 'cid:') : clean;
}

/** The body of the version a row waits for; null when the provider has none for it. */
async function versionBody(
  db: Database,
  options: MailModuleOptions,
  ref: ProviderDraftRef,
  message: MessageRow,
): Promise<{ html: string | null; text: string | null } | null> {
  if (ref.provider === 'gmail' || !options.fetchBody) return messageBody(db, options, message);
  return options.fetchBody({
    mailboxId: message.mailboxId,
    organizationId: message.organizationId,
    messageId: message.id,
    providerMessageId: message.providerMessageId,
  });
}

/**
 * Loads the provider content of `row` when it is pending; returns the current row. Throws
 * `provider_error` when the provider message is not synced yet, its body cannot be fetched or
 * it keeps changing, so a client never edits (and pushes back) an empty or outdated body.
 */
export async function loadProviderContent(
  db: Database,
  options: MailModuleOptions,
  row: DraftRow,
  notify?: (organizationId: DraftRow['organizationId'], seq: string) => void,
): Promise<DraftRow> {
  let current = row;
  for (let load = 0; load < MAX_LOADS && providerContentPending(current); load += 1) {
    current = await loadVersion(db, options, current, notify);
  }
  if (providerContentPending(current)) {
    throw new ServerError('provider_error', 'The draft keeps changing; try again shortly', {
      retryable: true,
    });
  }
  return current;
}

/** One load of the version `row` waits for; returns the row as it stands afterwards. */
async function loadVersion(
  db: Database,
  options: MailModuleOptions,
  row: DraftRow,
  notify?: (organizationId: DraftRow['organizationId'], seq: string) => void,
): Promise<DraftRow> {
  const ref = parseDraftRef(row.providerRef);
  const message =
    ref && row.providerVersion ? await messageAtVersion(db, row, ref, row.providerVersion) : null;
  if (!ref || !message) {
    throw new ServerError('provider_error', 'The draft is still syncing; try again shortly', {
      retryable: true,
    });
  }
  const providerMessageId = refMessageId(ref);
  let body: Awaited<ReturnType<typeof versionBody>>;
  try {
    body = await versionBody(db, options, ref, message);
  } catch {
    body = null;
  }
  if (!body) {
    throw new ServerError('provider_error', 'The draft could not be loaded from the provider', {
      retryable: true,
    });
  }
  let staged: StagedAttachment[] = [];
  let missing = 0;
  if (options.blobs) {
    try {
      ({ staged, missing } = await stageMessageAttachments(
        db,
        options,
        options.blobs,
        message,
        'all',
      ));
    } catch {
      missing = 1;
    }
    // A file left out here would go missing at the provider with the next save.
    if (missing > 0) {
      await discardStaged(options.blobs, staged);
      throw new ServerError('provider_error', 'The draft attachments could not be loaded', {
        retryable: true,
      });
    }
  }
  const changes = new ChangeBuffer(row.organizationId, DRAFTS_ACTOR);
  const discard = () => (options.blobs ? discardStaged(options.blobs, staged) : Promise.resolve());
  let outcome: { row: DraftRow | null; seq?: string | undefined; stored: boolean };
  try {
    outcome = await db.transaction(async (tx) => {
      const current = await lockDraft(
        tx,
        { organizationId: trustedScope(row.organizationId) },
        row.id,
      );
      if (!current || current.discardedAt !== null) return { row: null, stored: false };
      if (
        !providerContentPending(current) ||
        current.providerVersion !== row.providerVersion ||
        contentMessageId(current) !== providerMessageId
      ) {
        // Loaded meanwhile, or the provider version changed: this load is stale.
        return { row: current, stored: false };
      }
      await tx
        .delete(draftAttachments)
        .where(draftScope(row).where(draftAttachments, eq(draftAttachments.draftId, row.id)));
      if (options.blobs && staged.length > 0) {
        await commitStagedAttachments(
          tx,
          options.blobs,
          { organizationId: trustedScope(row.organizationId), userId: row.userId },
          row.id,
          staged,
        );
      }
      const text = body.text ?? '';
      const [updated] = await tx
        .update(drafts)
        .set({
          // A row linked before sync had this version took its metadata from elsewhere.
          ...metadataOf(message),
          fromAddress: message.addresses.from ?? current.fromAddress,
          bodyDoc: null,
          bodyHtml: storedHtml(options, body.html),
          bodyText: text,
          snippet: text.trim() !== '' ? snippetOf(text) : (message.snippet ?? current.snippet),
          pushedAt: new Date(),
          ...bumpRevision(),
          // The body now in the row is new content (a composer opened before must reload it).
          editedRevision: sql`${drafts.revision} + 1`,
        })
        .where(draftScope(row).where(drafts, eq(drafts.id, row.id)))
        .returning();
      await bufferDraft(tx, changes, updated!);
      const seqs = await changes.flush(tx);
      return { row: updated!, seq: seqs.at(-1), stored: true };
    });
  } catch (error) {
    // Committed blobs roll back with the transaction; their moved files are swept as orphans.
    await discard();
    throw error;
  }
  if (!outcome.stored) await discard();
  if (!outcome.row) throw new ServerError('not_found', 'Draft not found');
  if (outcome.seq) notify?.(row.organizationId, outcome.seq);
  return outcome.row;
}
