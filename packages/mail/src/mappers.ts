// SPDX-License-Identifier: AGPL-3.0-only

// Database rows to the public contract shapes (@cophrase/contracts mail.ts). Change upserts
// and snapshot rows carry exactly these shapes.
import type {
  Draft,
  DraftFailureCode,
  Label,
  Mailbox,
  MailboxPreference,
  SendAsAlias,
  SenderPreference,
  Signature,
  StoredAttachment,
  SystemLabel,
  Template,
  ThreadState,
  ThreadSummary,
  View,
  ViewQueryShape,
} from '@cophrase/contracts';
import { MAILBOX_SERVICES } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type {
  draftAttachments,
  drafts,
  labels,
  mailboxes,
  mailboxPreferences,
  sendAsAliases,
  senderPreferences,
  signatures,
  syncStates,
  templates,
  threadStates,
  threads,
  views,
} from './schema.ts';

export type MailboxRow = typeof mailboxes.$inferSelect;
export type LabelRow = typeof labels.$inferSelect;
export type ThreadRow = typeof threads.$inferSelect;
export type SyncStateRow = typeof syncStates.$inferSelect;
export type MailboxPreferenceRow = typeof mailboxPreferences.$inferSelect;
export type ThreadStateRow = typeof threadStates.$inferSelect;
export type ViewRow = typeof views.$inferSelect;
export type SenderPreferenceRow = typeof senderPreferences.$inferSelect;
export type DraftRow = typeof drafts.$inferSelect;
export type DraftAttachmentRow = typeof draftAttachments.$inferSelect;
export type SignatureRow = typeof signatures.$inferSelect;
export type TemplateRow = typeof templates.$inferSelect;
export type SendAsAliasRow = typeof sendAsAliases.$inferSelect;

/** Entity names on the change feed (MAIL_ENTITIES in contracts). */
export const ENTITY = {
  mailbox: 'mailbox',
  mailboxPreference: 'mailbox_preference',
  label: 'label',
  thread: 'thread',
  threadState: 'thread_state',
  view: 'view',
  senderPreference: 'sender_preference',
  draft: 'draft',
  signature: 'signature',
  template: 'template',
  sendAsAlias: 'send_as_alias',
} as const;

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);

/** `sync` is read from the mailbox-level sync state (`resource = mail`, no folder). */
export function toMailbox(row: MailboxRow, state: SyncStateRow | undefined): Mailbox {
  return {
    id: row.id,
    organizationId: row.organizationId,
    provider: row.provider,
    address: row.address,
    displayName: row.displayName,
    status: row.status,
    capabilities: row.capabilities,
    services: MAILBOX_SERVICES.filter((service) => row.services.includes(service)),
    sync: {
      coveredSince: iso(state?.metadataSince),
      targetSince: row.syncTargetSince.toISOString(),
      bodiesSince: iso(state?.bodiesSince),
      messagesSynced: row.messageCount,
      lastSyncedAt: iso(state?.lastSyncedAt),
      errorCode: state?.errorCode ?? null,
    },
    ownerUserId: row.ownerType === 'user' ? row.ownerUserId : null,
    accountKey: row.accountKey,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * `mirrors`: the app label's mirrors (src/mirrors/state.ts `loadMirrorSummaries`); empty for
 * provider labels and app labels that are not mirrored.
 */
export function toLabel(row: LabelRow, mirrors: Label['mirrors'] = []): Label {
  return {
    id: row.id,
    ownerType: row.ownerType,
    mailboxId: row.mailboxId,
    source: row.source,
    type: row.type,
    systemId: row.systemId,
    isFolder: row.isFolder,
    name: row.name,
    parentId: row.parentId,
    color: row.color,
    unreadCount: row.unreadCount,
    totalCount: row.totalCount,
    definition: row.definition ?? null,
    syncToProvider: row.syncToProvider,
    mirrors: row.source === 'app' && row.syncToProvider ? mirrors : [],
    revision: row.revision,
  };
}

export function toThreadSummary(row: ThreadRow): ThreadSummary {
  return {
    id: row.id,
    mailboxId: row.mailboxId,
    subject: row.subject,
    participants: row.participants,
    snippet: row.snippet,
    lastMessageAt: row.lastMessageAt.toISOString(),
    sortAt: row.sortAt.toISOString(),
    messageCount: Math.max(1, row.messageCount),
    unreadCount: row.unreadCount,
    starred: row.starred,
    hasAttachments: row.hasAttachments,
    labelIds: row.labelIds as Id<'lbl'>[],
    lastSenderAuthenticated: row.lastSenderAuthenticated,
    revision: row.revision,
  };
}

/** Per user and thread (entity id: the thread id). */
export function toThreadState(row: ThreadStateRow): ThreadState {
  return {
    threadId: row.threadId,
    userId: row.userId,
    mailboxId: row.mailboxId,
    snoozedUntil: iso(row.snoozedUntil),
    wokeAt: iso(row.wokeAt),
    doneAt: iso(row.doneAt),
    screen: row.screen,
    heldSince: iso(row.heldSince),
    remindAt: iso(row.remindAt),
    remindIfNoReply: row.remindIfNoReply,
    remindSetBy: row.remindSetBy,
    revision: row.revision,
  };
}

export function toView(row: ViewRow): View {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    icon: row.icon,
    color: row.color,
    query: row.query as ViewQueryShape,
    // Null: every included mailbox; empty: none (its mailboxes were unlinked, or none chosen).
    mailboxIds: (row.mailboxIds as Id<'mbx'>[] | null) ?? null,
    groupBy: row.groupBy,
    presetKey: row.presetKey as View['presetKey'],
    hidden: row.hidden,
    position: row.position,
    revision: row.revision,
  };
}

export function toSenderPreference(row: SenderPreferenceRow): SenderPreference {
  return {
    id: row.id,
    userId: row.userId,
    match:
      row.matchType === 'address'
        ? { type: 'address', value: row.matchValue }
        : { type: 'domain', value: row.matchValue },
    screener: row.screener,
    priority: row.priority,
    remoteImages: row.remoteImages,
    revision: row.revision,
  };
}

export const DEFAULT_PREFERENCE = {
  displayName: null,
  color: null,
  sortOrder: 0,
  includeInUnified: true,
  defaultSendAsAliasId: null,
} as const;

/** A stored preference, or the defaults (revision 0) when the user never changed one. */
export function toMailboxPreference(
  mailboxId: Id<'mbx'>,
  userId: Id<'usr'>,
  row: MailboxPreferenceRow | undefined,
): MailboxPreference {
  return {
    mailboxId,
    userId,
    displayName: row?.displayName ?? DEFAULT_PREFERENCE.displayName,
    color: row?.color ?? DEFAULT_PREFERENCE.color,
    sortOrder: row?.sortOrder ?? DEFAULT_PREFERENCE.sortOrder,
    includeInUnified: row?.includeInUnified ?? DEFAULT_PREFERENCE.includeInUnified,
    defaultSendAsAliasId: row?.defaultSendAsAliasId ?? DEFAULT_PREFERENCE.defaultSendAsAliasId,
    revision: row?.revision ?? 0,
  };
}

/** Built-in list views backed by a system label. */
export const VIEW_SYSTEM_LABEL: Record<string, SystemLabel> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'draft',
  spam: 'spam',
  trash: 'trash',
};

// ---------------------------------------------------------------------------------------------
// Compose.

export function toDraftAttachment(row: DraftAttachmentRow): StoredAttachment {
  return {
    blobId: row.blobId,
    filename: row.filename,
    mimeType: row.mimeType,
    size: row.size,
    inline: row.inline,
    contentId: row.contentId,
  };
}

/**
 * The `draft` feed row. `attachments` are the draft's rows in position order; `threadId` is the
 * local thread its parent resolves to now (null for new mail or while unresolved).
 */
export function toDraft(
  row: DraftRow,
  attachments: readonly DraftAttachmentRow[],
  threadId: Id<'thr'> | null,
): Draft {
  return {
    id: row.id,
    userId: row.userId,
    mailboxId: row.mailboxId,
    kind: row.kind,
    createdBy: row.createdBy,
    aliasId: row.aliasId,
    from: row.fromAddress ?? null,
    to: row.addresses.to,
    cc: row.addresses.cc,
    bcc: row.addresses.bcc,
    subject: row.subject,
    snippet: row.snippet,
    parent:
      row.parentMailboxId && row.parentProviderMessageId && row.parentProviderThreadId
        ? {
            mailboxId: row.parentMailboxId,
            providerMessageId: row.parentProviderMessageId,
            providerThreadId: row.parentProviderThreadId,
          }
        : null,
    quote:
      row.quoteMailboxId && row.quoteProviderMessageId && row.quoteProviderThreadId && row.quoteMode
        ? {
            ref: {
              mailboxId: row.quoteMailboxId,
              providerMessageId: row.quoteProviderMessageId,
              providerThreadId: row.quoteProviderThreadId,
            },
            mode: row.quoteMode,
          }
        : null,
    threadId,
    signatureId: row.signatureId,
    attachments: [...attachments].sort((a, b) => a.position - b.position).map(toDraftAttachment),
    state: row.state,
    sendAt: iso(row.sendAt),
    scheduled: row.scheduled,
    remindAt: iso(row.remindAt),
    failure:
      row.state === 'failed' && row.failureCode
        ? {
            code: row.failureCode as DraftFailureCode,
            at: (row.failedAt ?? row.updatedAt).toISOString(),
          }
        : null,
    sentAt: iso(row.sentAt),
    providerSync: row.providerSync,
    notice: row.notice,
    noticeCode: row.notice === 'save_refused' ? row.noticeCode : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    revision: row.revision,
    editedRevision: row.editedRevision,
  };
}

export function toSignature(row: SignatureRow): Signature {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    source: row.source,
    aliasId: row.aliasId,
    doc: (row.doc as Record<string, unknown> | null) ?? null,
    html: row.html,
    attachments: row.attachments as StoredAttachment[],
    revision: row.revision,
  };
}

export function toTemplate(row: TemplateRow): Template {
  return {
    id: row.id,
    userId: row.userId,
    visibility: row.visibility,
    name: row.name,
    subject: row.subject,
    doc: (row.doc as Record<string, unknown> | null) ?? null,
    html: row.html,
    attachments: row.attachments as StoredAttachment[],
    revision: row.revision,
  };
}

export function toSendAsAlias(row: SendAsAliasRow): SendAsAlias {
  return {
    id: row.id,
    mailboxId: row.mailboxId,
    address: row.address,
    displayName: row.displayName,
    replyTo: row.replyTo,
    isPrimary: row.isPrimary,
    isDefault: row.isDefault,
    verified: row.verified,
    source: row.source,
    defaultSignatureId: row.defaultSignatureId,
    revision: row.revision,
  };
}
