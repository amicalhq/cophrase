// SPDX-License-Identifier: AGPL-3.0-only

// What sending a draft would send, as the approval shows it and binds it.
//
// A model-requested send covers only plain-text drafts: drafts whose HTML is exactly the server's
// rendering of their text (`aiDraftHtml`, which every AI-written draft gets). The approval then
// shows the whole text, which is the whole message body; there is no HTML to read or compare.
// Any other draft (rich HTML from the composer or the provider, or text longer than an approval
// shows) is `needsManualSend`: `send_draft` refuses it and the user sends it from the composer.
//
// The approval binds the draft's content revision and a hash of exactly what leaves: From and
// alias, recipients, subject, the text, the generated HTML, the signature and the attachments.
// `send_draft` re-reads the draft and sends only while revision and hash are the approved ones.
// (The signature and the quoted original the mail module appends at send are the user's own
// settings and the thread's mail; they are not shown.)
//
// "New recipients" are judged against the recipients (To, Cc, Bcc) of messages the user sent in
// the invoked thread (in Sent, from the mailbox's address or an alias, and not a From the
// receiving server judged forged), and of drafts sent from here into the thread (the local send
// record, which needs no header: a provider's own Sent copy often carries no authentication
// result). The draft's mailbox address and its send-as aliases are never new. Nothing an inbound
// message says counts: its From, Cc, Reply-To and Message-ID are whatever its sender wrote.
import { organizationScope } from '@cophrase/db';
import { DRAFT_BODY_MAX_CHARS, type ApprovalPreview } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { threadDetail } from '@cophrase/mail';
import {
  draftAttachments,
  drafts,
  labels,
  mailboxes,
  messageLabels,
  messages,
  sendAsAliases,
} from '@cophrase/mail/schema';
import { asc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { textToHtml } from '../skills/output.ts';

type DraftPreview = Extract<ApprovalPreview, { kind: 'draft' }>;

/** Characters of the body the approval shows first. */
export const DRAFT_EXCERPT_CHARS = 1_000;

/** The HTML of an AI-written draft: its text escaped, line breaks as `<br>` (mail's plain path). */
export function aiDraftHtml(text: string): string {
  return textToHtml(text);
}

const email = (a: { email: string }) => a.email.trim().toLowerCase();
const shown = (a: { name?: string | null; email: string }) =>
  a.name ? `${a.name} <${a.email}>` : a.email;

/**
 * The caller's draft as it would be sent (null when it is not theirs or does not exist).
 * `known`: addresses (lowercase) the user sent to in the invoked thread; recipients outside it
 * are listed as `newRecipients` (all of them when null: a run on no thread).
 */
export async function draftPreview(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  draftId: Id<'drf'>,
  known: ReadonlySet<string> | null,
): Promise<DraftPreview | null> {
  const [draft] = await db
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
  if (!draft) return null;
  const files = await db
    .select({
      blobId: draftAttachments.blobId,
      filename: draftAttachments.filename,
      mimeType: draftAttachments.mimeType,
      size: draftAttachments.size,
      inline: draftAttachments.inline,
      contentId: draftAttachments.contentId,
    })
    .from(draftAttachments)
    .where(
      organizationScope(ctx.organizationId).where(
        draftAttachments,
        eq(draftAttachments.draftId, draft.id),
      ),
    )
    .orderBy(asc(draftAttachments.position));
  const { to, cc, bcc } = draft.addresses;
  const text = draft.bodyText;
  const plain = draft.bodyHtml === aiDraftHtml(text);
  const needsManualSend = !plain || text.length > DRAFT_BODY_MAX_CHARS;
  const contentHash = createHash('sha256')
    .update(
      JSON.stringify([
        draft.fromAddress,
        draft.aliasId,
        to.map(email),
        cc.map(email),
        bcc.map(email),
        draft.subject,
        text,
        draft.bodyHtml,
        draft.signatureId,
        files,
      ]),
    )
    .digest('hex');
  const own = await ownAddresses(db, ctx, draft.mailboxId);
  const recipients = [...to, ...cc, ...bcc].map(email);
  const body = text.slice(0, DRAFT_BODY_MAX_CHARS);
  const excerpt = body.slice(0, DRAFT_EXCERPT_CHARS);
  return {
    kind: 'draft',
    draftId: draft.id,
    from: draft.fromAddress ? shown(draft.fromAddress) : null,
    to: to.map(shown),
    cc: cc.map(shown),
    bcc: bcc.map(shown),
    subject: draft.subject,
    bodyExcerpt: excerpt,
    bodyTruncated: excerpt.length < text.length,
    body,
    needsManualSend,
    attachments: files.map((f) => ({ filename: f.filename, mimeType: f.mimeType, size: f.size })),
    newRecipients: [...new Set(recipients.filter((r) => !own.has(r) && !known?.has(r)))],
    editedRevision: draft.editedRevision,
    contentHash,
  };
}

const lower = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();

/** A mailbox's own address and its send-as aliases (lowercase): the user, never a new recipient. */
async function ownAddresses(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId },
  mailboxId: Id<'mbx'>,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const mailbox of await db
    .select({ address: mailboxes.address })
    .from(mailboxes)
    .where(organizationScope(ctx.organizationId).where(mailboxes, eq(mailboxes.id, mailboxId)))) {
    if (lower(mailbox.address)) out.add(lower(mailbox.address));
  }
  for (const alias of await db
    .select({ address: sendAsAliases.address })
    .from(sendAsAliases)
    .where(organizationScope(ctx).where(sendAsAliases, eq(sendAsAliases.mailboxId, mailboxId)))) {
    if (lower(alias.address)) out.add(lower(alias.address));
  }
  return out;
}

/**
 * The addresses (lowercase) the user sent to in a thread they can read: every recipient (To,
 * Cc, Bcc) of a live message there that is in Sent and from the mailbox's own address or one of
 * its aliases. Inbound mail never adds anyone.
 */
export async function threadCorrespondents(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  threadId: Id<'thr'>,
): Promise<Set<string>> {
  const detail = await threadDetail(ctx, db, threadId);
  const ids = detail.messages.filter((m) => !m.draft).map((m) => m.id);
  const out = new Set<string>();
  if (ids.length === 0) return out;
  // Drafts sent from here whose sent message is in the thread: the local send record.
  const sent = await db
    .select({ addresses: drafts.addresses })
    .from(drafts)
    .innerJoin(
      messages,
      organizationScope(ctx.organizationId).where(
        messages,
        eq(messages.mailboxId, drafts.mailboxId),
        eq(messages.providerMessageId, drafts.sentProviderMessageId),
      ),
    )
    .where(
      organizationScope(ctx.organizationId).where(
        drafts,
        eq(drafts.state, 'sent'),
        inArray(messages.id, ids),
      ),
    );
  for (const { addresses } of sent) {
    for (const address of [...addresses.to, ...addresses.cc, ...addresses.bcc]) {
      if (address?.email) out.add(email(address));
    }
  }
  const rows = await db
    .select({ id: messages.id, mailboxId: messages.mailboxId, addresses: messages.addresses })
    .from(messages)
    .innerJoin(messageLabels, eq(messageLabels.messageId, messages.id))
    .innerJoin(
      labels,
      organizationScope(ctx.organizationId).where(labels, eq(labels.id, messageLabels.labelId)),
    )
    .where(
      organizationScope(ctx.organizationId).where(
        messages,
        inArray(messages.id, ids),
        isNull(messages.deletedAt),
        or(isNull(messages.fromAuthenticated), eq(messages.fromAuthenticated, true)),
        eq(labels.systemId, 'sent'),
        ne(messageLabels.providerState, 'pending_remove'),
      ),
    );
  if (rows.length === 0) return out;
  const mailboxIds = [...new Set(rows.map((row) => row.mailboxId))];
  const own = new Map<string, Set<string>>();
  for (const mailbox of await db
    .select({ id: mailboxes.id, address: mailboxes.address })
    .from(mailboxes)
    .where(organizationScope(ctx).where(mailboxes, inArray(mailboxes.id, mailboxIds)))) {
    own.set(mailbox.id, new Set([lower(mailbox.address)].filter(Boolean)));
  }
  for (const alias of await db
    .select({ mailboxId: sendAsAliases.mailboxId, address: sendAsAliases.address })
    .from(sendAsAliases)
    .where(
      organizationScope(ctx).where(sendAsAliases, inArray(sendAsAliases.mailboxId, mailboxIds)),
    )) {
    own.get(alias.mailboxId)?.add(lower(alias.address));
  }
  for (const row of rows) {
    if (own.get(row.mailboxId)?.has(lower(row.addresses.from?.email)) !== true) continue;
    for (const address of [...row.addresses.to, ...row.addresses.cc, ...row.addresses.bcc]) {
      if (address?.email) out.add(email(address));
    }
  }
  return out;
}
