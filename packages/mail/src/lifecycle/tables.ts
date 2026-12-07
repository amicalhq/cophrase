// SPDX-License-Identifier: AGPL-3.0-only

// What mail puts in a user's data archive: the user's
// mailboxes without credentials, their labels, threads and messages (ids with provider identities, so sync
// re-attaches them after re-linking), app labels and their assignments, thread states and
// reminders, views, sender preferences, contacts, signatures, private templates, drafts with
// their attachments, unsubscribe history. Bodies, cursors, write-back queues and caches stay
// behind: the provider has them, and sync rebuilds them once the mailbox is re-linked.
//
// Mailboxes arrive `reconnect_required` with no credential. Re-linking matches the mailbox by
// provider and address (OAuth) or takes the password through `mail.mailbox.transfer_password`
// (IMAP); sync then upserts by provider identity, keeping the imported ids.
import {
  DraftAttachment,
  LabelDefinition,
  MAX_AI_LABELS,
  MailboxCapabilities,
  ViewQueryShape,
} from '@cophrase/contracts';
import { blobs } from '@cophrase/db';
import type { Owner, TableSpec } from '@cophrase/server';
import { z } from 'zod';
import { and, eq, ne, sql, type Column, type SQL } from 'drizzle-orm';
import {
  appLabelAssignments,
  attachments,
  contactAddresses,
  draftAttachments,
  drafts,
  labelMirrors,
  labels,
  mailboxPreferences,
  mailboxes,
  messageLabels,
  messages,
  senderPreferences,
  sendAsAliases,
  signatures,
  templates,
  threadLabels,
  threadStates,
  threads,
  unsubscribes,
  views,
} from '../schema.ts';

/** The user's own mailboxes (not ones being removed). */
function userMailboxIds(owner: Owner): SQL {
  return sql`select ${mailboxes.id} from ${mailboxes} where ${mailboxes.organizationId} = ${owner.organizationId} and ${mailboxes.ownerType} = 'user' and ${mailboxes.ownerUserId} = ${owner.userId} and ${mailboxes.status} <> 'removing'`;
}

/** Labels that move: the user's mailboxes' labels and the user's own app labels. */
function labelRows(owner: Owner): SQL {
  return and(
    eq(labels.organizationId, owner.organizationId),
    // From a desktop the workspace's labels are the user's too (they arrive as the user's own).
    owner.direct
      ? sql`((${labels.ownerType} = 'mailbox' and ${labels.mailboxId} in (${userMailboxIds(owner)})) or (${labels.ownerType} = 'user' and ${labels.ownerId} = ${owner.userId}) or ${labels.ownerType} = 'organization')`
      : sql`((${labels.ownerType} = 'mailbox' and ${labels.mailboxId} in (${userMailboxIds(owner)})) or (${labels.ownerType} = 'user' and ${labels.ownerId} = ${owner.userId}))`,
  )!;
}

/** A desktop's workspace-owned row becomes the user's own (`TableSpec.adopt`). */
function adoptOwner(
  row: Record<string, unknown>,
  source: { userId: string; organizationId: string },
) {
  if (row.ownerType === 'organization' && row.ownerId === source.organizationId) {
    row.ownerType = 'user';
    row.ownerId = source.userId;
  }
}

function userLabelIds(owner: Owner): SQL {
  return sql`select ${labels.id} from ${labels} where ${labelRows(owner)}`;
}

// Ids the user's rows may refer to (TableSpec.references): an archive is untrusted input, so an
// imported row pointing anywhere else fails the import.
const userThreadIds = (owner: Owner) =>
  sql`select ${threads.id} from ${threads} where ${threads.organizationId} = ${owner.organizationId} and ${threads.mailboxId} in (${userMailboxIds(owner)})`;
const userMessageIds = (owner: Owner) =>
  sql`select ${messages.id} from ${messages} where ${messages.organizationId} = ${owner.organizationId} and ${messages.mailboxId} in (${userMailboxIds(owner)})`;
const userAliasIds = (owner: Owner) =>
  sql`select ${sendAsAliases.id} from ${sendAsAliases} where ${sendAsAliases.organizationId} = ${owner.organizationId} and ${sendAsAliases.mailboxId} in (${userMailboxIds(owner)})`;
const userSignatureIds = (owner: Owner) =>
  sql`select ${signatures.id} from ${signatures} where ${signatures.organizationId} = ${owner.organizationId} and ${signatures.userId} = ${owner.userId}`;
const userDraftIds = (owner: Owner) =>
  sql`select ${drafts.id} from ${drafts} where ${drafts.organizationId} = ${owner.organizationId} and ${drafts.userId} = ${owner.userId}`;
const organizationBlobIds = (owner: Owner) =>
  sql`select ${blobs.id} from ${blobs} where ${blobs.organizationId} = ${owner.organizationId}`;

function inUserMailboxes(organizationColumn: Column, mailboxColumn: Column, owner: Owner): SQL {
  return and(
    eq(organizationColumn, owner.organizationId),
    sql`${mailboxColumn} in (${userMailboxIds(owner)})`,
  )!;
}

function ownRows(organizationColumn: Column, userColumn: Column, owner: Owner): SQL {
  return and(eq(organizationColumn, owner.organizationId), eq(userColumn, owner.userId))!;
}

const blobIdsOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((item) =>
        item && typeof (item as { blobId?: unknown }).blobId === 'string'
          ? [(item as { blobId: string }).blobId]
          : [],
      )
    : [];

export const MAIL_TABLES: readonly TableSpec[] = [
  {
    entity: 'mailbox',
    table: mailboxes,
    rows: (owner) =>
      and(
        eq(mailboxes.organizationId, owner.organizationId),
        eq(mailboxes.ownerType, 'user'),
        eq(mailboxes.ownerUserId, owner.userId),
        ne(mailboxes.status, 'removing'),
      )!,
    excluded: {
      reason: 'organization',
      rows: (owner) =>
        and(
          eq(mailboxes.organizationId, owner.organizationId),
          eq(mailboxes.ownerType, 'organization'),
        )!,
    },
    userColumns: ['ownerUserId'],
    // Credentials belong to the source's OAuth client or are sent as secrets after an import.
    omit: ['credentialRef', 'oauthClientId'],
    schemas: { capabilities: MailboxCapabilities },
    occupies: true,
    arrive(row) {
      row.status = 'reconnect_required';
      row.credentialBroker = 'self';
    },
  },
  {
    entity: 'mailbox_preference',
    table: mailboxPreferences,
    rows: (owner) =>
      and(
        ownRows(mailboxPreferences.organizationId, mailboxPreferences.userId, owner),
        sql`${mailboxPreferences.mailboxId} in (${userMailboxIds(owner)})`,
      )!,
    userColumns: ['userId'],
    references: { defaultSendAsAliasId: userAliasIds },
  },
  {
    entity: 'send_as_alias',
    table: sendAsAliases,
    rows: (owner) => inUserMailboxes(sendAsAliases.organizationId, sendAsAliases.mailboxId, owner),
    links: ['defaultSignatureId'],
    references: { defaultSignatureId: userSignatureIds },
  },
  {
    entity: 'signature',
    table: signatures,
    rows: (owner) => ownRows(signatures.organizationId, signatures.userId, owner),
    userColumns: ['userId'],
    occupies: true,
    blobs: (row) => blobIdsOf(row.attachments),
    schemas: { attachments: z.array(DraftAttachment) },
    references: { aliasId: userAliasIds },
  },
  {
    entity: 'label',
    table: labels,
    rows: labelRows,
    excluded: {
      reason: 'organization',
      rows: (owner) =>
        and(eq(labels.organizationId, owner.organizationId), eq(labels.ownerType, 'organization'))!,
    },
    owner: { type: 'ownerType', id: 'ownerId' },
    links: ['parentId'],
    adopt: adoptOwner,
    schemas: { definition: LabelDefinition },
    limits: [{ max: MAX_AI_LABELS, where: sql`${labels.definition}->>'kind' = 'ai'` }],
    // A user-owned (app) label may sit in no mailbox or one of the user's own.
    references: { parentId: userLabelIds, mailboxId: userMailboxIds },
    occupies: true,
  },
  {
    entity: 'label_mirror',
    table: labelMirrors,
    rows: (owner) =>
      and(
        inUserMailboxes(labelMirrors.organizationId, labelMirrors.mailboxId, owner),
        sql`${labelMirrors.labelId} in (${userLabelIds(owner)})`,
      )!,
    references: { providerLabelId: userLabelIds },
  },
  {
    entity: 'thread',
    table: threads,
    rows: (owner) => inUserMailboxes(threads.organizationId, threads.mailboxId, owner),
    providerRef: (row) => ({
      mailboxId: row.mailboxId as `mbx_${string}`,
      providerId: row.providerThreadId as string,
    }),
  },
  {
    entity: 'message',
    table: messages,
    rows: (owner) => inUserMailboxes(messages.organizationId, messages.mailboxId, owner),
    // Commands stay behind; local flag changes not yet written back settle on the next sync.
    omit: ['unreadAppliedByCommandId', 'starredAppliedByCommandId'],
    references: { threadId: userThreadIds },
    arrive(row) {
      row.unreadProviderState = 'synced';
      row.starredProviderState = 'synced';
    },
    providerRef: (row) => ({
      mailboxId: row.mailboxId as `mbx_${string}`,
      providerId: row.providerMessageId as string,
    }),
  },
  {
    entity: 'thread_label',
    table: threadLabels,
    rows: (owner) =>
      and(
        inUserMailboxes(threadLabels.organizationId, threadLabels.mailboxId, owner),
        sql`${threadLabels.labelId} in (${userLabelIds(owner)})`,
      )!,
    references: { threadId: userThreadIds },
  },
  {
    entity: 'message_label',
    table: messageLabels,
    rows: (owner) =>
      and(
        sql`${messageLabels.mailboxId} in (${userMailboxIds(owner)})`,
        sql`${messageLabels.labelId} in (${userLabelIds(owner)})`,
      )!,
    omit: ['appliedByCommandId'],
    references: { messageId: userMessageIds },
    arrive(row) {
      row.providerState = 'synced';
    },
  },
  {
    entity: 'attachment',
    table: attachments,
    rows: (owner) => inUserMailboxes(attachments.organizationId, attachments.mailboxId, owner),
    // A cache key of the source's attachment cache.
    omit: ['blobCacheKey'],
    references: { messageId: userMessageIds },
  },
  {
    entity: 'app_label_assignment',
    table: appLabelAssignments,
    rows: (owner) =>
      and(
        inUserMailboxes(appLabelAssignments.organizationId, appLabelAssignments.mailboxId, owner),
        sql`${appLabelAssignments.labelId} in (${userLabelIds(owner)})`,
      )!,
  },
  {
    entity: 'thread_state',
    table: threadStates,
    rows: (owner) =>
      and(
        ownRows(threadStates.organizationId, threadStates.userId, owner),
        sql`${threadStates.mailboxId} in (${userMailboxIds(owner)})`,
      )!,
    references: { threadId: userThreadIds, remindAfterMessageId: userMessageIds },
    userColumns: ['userId'],
    occupies: true,
  },
  {
    entity: 'view',
    table: views,
    rows: (owner) => ownRows(views.organizationId, views.userId, owner),
    references: { mailboxIds: userMailboxIds },
    schemas: { query: ViewQueryShape },
    userColumns: ['userId'],
    occupies: true,
  },
  {
    entity: 'sender_preference',
    table: senderPreferences,
    rows: (owner) => ownRows(senderPreferences.organizationId, senderPreferences.userId, owner),
    userColumns: ['userId'],
    occupies: true,
  },
  {
    entity: 'contact_address',
    table: contactAddresses,
    rows: (owner) => ownRows(contactAddresses.organizationId, contactAddresses.userId, owner),
    userColumns: ['userId'],
  },
  {
    entity: 'template',
    table: templates,
    rows: (owner) =>
      and(
        ownRows(templates.organizationId, templates.userId, owner),
        eq(templates.visibility, 'private'),
      )!,
    excluded: {
      reason: 'organization',
      rows: (owner) =>
        and(
          eq(templates.organizationId, owner.organizationId),
          eq(templates.visibility, 'organization'),
        )!,
    },
    // From a desktop, the workspace's templates are the user's: they arrive private.
    adopt(row) {
      row.visibility = 'private';
    },
    userColumns: ['userId'],
    occupies: true,
    blobs: (row) => blobIdsOf(row.attachments),
    schemas: { attachments: z.array(DraftAttachment) },
  },
  {
    entity: 'draft',
    table: drafts,
    rows: (owner) =>
      and(
        ownRows(drafts.organizationId, drafts.userId, owner),
        sql`${drafts.mailboxId} in (${userMailboxIds(owner)})`,
      )!,
    userColumns: ['userId'],
    // A send's stored options belong to that send, which never survives an import.
    omit: ['sendLeaseToken', 'sendClaimedAt', 'sendOptions'],
    links: ['movedToId'],
    references: {
      movedToId: userDraftIds,
      aliasId: userAliasIds,
      signatureId: userSignatureIds,
      parentMailboxId: userMailboxIds,
      quoteMailboxId: userMailboxIds,
    },
    occupies: true,
    arrive(row) {
      // A queued or scheduled send arrives as a draft that waits for the user.
      if (row.state === 'queued' || row.state === 'sending') {
        row.state = 'editing';
        row.scheduled = false;
        row.sendAt = null;
        row.sendStartedAt = null;
      }
    },
  },
  {
    entity: 'draft_attachment',
    table: draftAttachments,
    rows: (owner) =>
      and(
        eq(draftAttachments.organizationId, owner.organizationId),
        sql`${draftAttachments.draftId} in (select ${drafts.id} from ${drafts} where ${and(
          ownRows(drafts.organizationId, drafts.userId, owner),
          sql`${drafts.mailboxId} in (${userMailboxIds(owner)})`,
        )})`,
      )!,
    blobs: (row) => [row.blobId as string],
    references: { blobId: organizationBlobIds },
  },
  {
    entity: 'unsubscribe',
    table: unsubscribes,
    rows: (owner) =>
      and(
        ownRows(unsubscribes.organizationId, unsubscribes.userId, owner),
        sql`${unsubscribes.mailboxId} in (${userMailboxIds(owner)})`,
      )!,
    references: { messageId: userMessageIds },
    userColumns: ['userId'],
  },
];
