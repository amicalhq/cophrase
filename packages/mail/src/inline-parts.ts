// SPDX-License-Identifier: AGPL-3.0-only

// Inline parts a provider's metadata leaves out (Graph: `hasAttachments` ignores them and only the
// body shows they exist). Bodies are the signal, so this runs wherever a body is read: prefetch,
// opening a message, a quote, a draft import. Listing is one provider request, made only when a
// body references a Content-ID no attachment row has.
import { trustedScope } from '@cophrase/db';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ProviderAttachment } from '@cophrase/mail-providers';
import type { MailModuleOptions } from './options.ts';
import { attachmentsByContentId, storeListedAttachments } from './repository.ts';

const CID_URL = /\bcid:([^"'\s<>)]+)/gi;

interface MessageRef {
  id: Id<'msg'>;
  mailboxId: Id<'mbx'>;
  organizationId: Id<'org'>;
  providerMessageId: string;
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The Content-IDs `html` references. */
export function referencedContentIds(html: string | null): string[] {
  if (!html) return [];
  const ids = [...html.matchAll(CID_URL)].map((match) =>
    decoded(match[1]!).trim().replace(/^<|>$/g, ''),
  );
  return [...new Set(ids.filter((id) => id !== ''))];
}

/**
 * The message's full attachment list when `html` references a part without a row; null when
 * nothing is missing or the provider has no list to give. A transient failure throws.
 */
export async function missingInlineParts(
  db: Executor,
  options: Pick<MailModuleOptions, 'fetchAttachments'>,
  message: MessageRef,
  html: string | null,
): Promise<ProviderAttachment[] | null> {
  if (!options.fetchAttachments) return null;
  const wanted = referencedContentIds(html);
  if (wanted.length === 0) return null;
  // The message was read in its workspace (the caller's, or its sync job's).
  const mailbox = { id: message.mailboxId, organizationId: trustedScope(message.organizationId) };
  const known = await attachmentsByContentId(db, mailbox, message.id, wanted);
  const stored = new Set(known.map((row) => row.contentId));
  if (wanted.every((id) => stored.has(id))) return null;
  return options.fetchAttachments({
    mailboxId: message.mailboxId,
    organizationId: message.organizationId,
    messageId: message.id,
    providerMessageId: message.providerMessageId,
  });
}

/** Lists and stores what `html` references but no attachment row has. */
export async function discoverInlineParts(
  db: Executor,
  options: Pick<MailModuleOptions, 'fetchAttachments'>,
  message: MessageRef,
  html: string | null,
): Promise<void> {
  const listed = await missingInlineParts(db, options, message, html);
  if (!listed) return;
  await db.transaction((tx) =>
    storeListedAttachments(
      tx,
      { id: message.mailboxId, organizationId: trustedScope(message.organizationId) },
      message,
      listed,
    ),
  );
}
