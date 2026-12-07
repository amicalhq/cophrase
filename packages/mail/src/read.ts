// SPDX-License-Identifier: AGPL-3.0-only

// Read API behind the mail routes: list windows with tie completion, thread detail.
import { organizationScope } from '@cophrase/db';
import {
  ThreadAnchorQuery,
  ThreadRankQuery,
  type Address,
  type Message,
  type MessageLabelProvenance,
  type ThreadAnchorResponse,
  type ThreadDetail,
  type ThreadListResponse,
} from '@cophrase/contracts';
import type { Executor } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { badRequestFromZod, ServerError, type RequestContext } from '@cophrase/server';
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { accessibleMailboxes, accessibleThreads } from './access.ts';
import { hidePrivateAppLabels } from './labels/visibility.ts';
import { encodeCursor, type SortKey } from './cursor.ts';
import { toThreadSummary, type ThreadRow } from './mappers.ts';
import { attachments, labels, messageBodies, messageLabels, messages, threads } from './schema.ts';
import {
  keyAtIndex,
  readTies,
  readWindow,
  resolveScope,
  type ResolveOptions,
  type ViewSource,
} from './views.ts';

/** Most extra rows added to a page to complete a tie on `sort_at`. */
export const MAX_TIE_ROWS = 200;

const keyOf = (row: ThreadRow): SortKey => ({ at: row.sortAt.getTime(), id: row.id });

/**
 * One window of a view. The page is extended with every row tied on `sort_at` with
 * its last row (up to MAX_TIE_ROWS), so a boundary never splits a timestamp; `next` is the
 * last row's key and the following page starts strictly after it.
 */
export async function listThreads(
  db: Executor,
  source: ViewSource,
  after: SortKey | undefined,
  limit: number,
): Promise<ThreadListResponse> {
  const rows = await readWindow(db, source, after, limit + 1);
  if (rows.length <= limit) return { threads: rows.map(toThreadSummary), next: null };
  const page = rows.slice(0, limit);
  const lookahead = rows[limit]!;
  const last = page.at(-1)!;
  let hasMore = true;
  if (lookahead.sortAt.getTime() === last.sortAt.getTime()) {
    const ties = await readTies(db, source, keyOf(last), MAX_TIE_ROWS + 1);
    page.push(...ties.slice(0, MAX_TIE_ROWS));
    if (ties.length <= MAX_TIE_ROWS) {
      hasMore = (await readWindow(db, source, keyOf(page.at(-1)!), 1)).length > 0;
    }
  }
  return {
    threads: page.map(toThreadSummary),
    next: hasMore ? encodeCursor(keyOf(page.at(-1)!)) : null,
  };
}

/** The anchor request, with the list's whole scope (`mailboxIds`, inline `query`) accepted too. */
const AnchorQuery = ThreadRankQuery.omit({ sortKey: true }).extend({
  index: ThreadAnchorQuery.shape.index,
});

/**
 * `GET /v1/mail/threads/anchor`: the `after` cursor that starts a window at row `index`
 * (the key of row `index - 1`), or null past the end. Same cursor format as list pages.
 */
export async function threadAnchor(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  db: Executor,
  rawQuery: unknown,
  options: ResolveOptions = {},
): Promise<z.infer<typeof ThreadAnchorResponse>> {
  const query = AnchorQuery.safeParse(rawQuery);
  if (!query.success) throw badRequestFromZod(query.error, 'Invalid anchor query');
  const source = await resolveScope(ctx, db, query.data, options);
  const key = await keyAtIndex(db, source, query.data.index - 1);
  return { cursor: key ? encodeCursor(key) : null };
}

/**
 * Whether the caller reads a thread: its mailbox grants `read`, or the thread itself was granted
 * to them on its own (a thread of another member's mailbox; that thread only).
 */
export async function canReadThread(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  db: Executor,
  mailboxId: Id<'mbx'>,
  threadId: Id<'thr'> | null,
): Promise<boolean> {
  const readable = await accessibleMailboxes(ctx, db, { right: 'read' });
  if (readable.some((mailbox) => mailbox.id === mailboxId)) return true;
  if (!threadId) return false;
  const granted = await accessibleThreads(ctx, db, 'read');
  return granted.some((grant) => grant.threadId === threadId && grant.mailboxId === mailboxId);
}

/** A thread with its live messages, oldest first; 404 unless the caller can read it. */
export async function threadDetail(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  db: Executor,
  threadId: Id<'thr'>,
): Promise<ThreadDetail> {
  const [thread] = await db
    .select()
    .from(threads)
    .where(organizationScope(ctx.organizationId).where(threads, eq(threads.id, threadId)));
  if (!thread || !(await canReadThread(ctx, db, thread.mailboxId, thread.id))) {
    throw new ServerError('not_found', 'Thread not found');
  }
  const rows = await db
    .select({
      message: messages,
      hasBody: messageBodies.messageId,
    })
    .from(messages)
    .leftJoin(
      messageBodies,
      organizationScope(ctx.organizationId).where(
        messageBodies,
        eq(messageBodies.messageId, messages.id),
      ),
    )
    .where(
      organizationScope(ctx.organizationId).where(
        messages,
        eq(messages.threadId, threadId),
        isNull(messages.deletedAt),
        // A linked provider draft shows once, as the draft. IMAP links by Message-ID
        // (`provider_draft_id`), and its Drafts-folder copy is the message `<id>#draft`.
        sql`not (${messages.draft} and exists (select 1 from mail.drafts d
          where d.organization_id = ${messages.organizationId}
            and d.mailbox_id = ${messages.mailboxId}
            and (d.provider_draft_id = ${messages.providerMessageId}
              or d.provider_message_ids @> array[${messages.providerMessageId}]::text[]
              or d.provider_draft_id || '#draft' = ${messages.providerMessageId})))`,
      ),
    )
    .orderBy(asc(messages.internalDate), asc(messages.id));
  const ids = rows.map((row) => row.message.id);
  const memberships =
    ids.length === 0
      ? []
      : await db
          .select({
            messageId: messageLabels.messageId,
            labelId: messageLabels.labelId,
            source: labels.source,
            assignedBy: messageLabels.assignedBy,
            runId: messageLabels.runId,
            confidence: messageLabels.confidence,
          })
          .from(messageLabels)
          .innerJoin(labels, eq(labels.id, messageLabels.labelId))
          .where(
            organizationScope(ctx.organizationId).where(
              labels,
              inArray(messageLabels.messageId, ids),
              ne(messageLabels.providerState, 'pending_remove'),
              or(
                eq(labels.source, 'provider'),
                and(eq(labels.ownerType, 'user'), eq(labels.ownerId, ctx.userId)),
                and(eq(labels.ownerType, 'organization'), eq(labels.ownerId, ctx.organizationId)),
              ),
            ),
          )
          .orderBy(asc(messageLabels.labelId));
  const files =
    ids.length === 0
      ? []
      : await db
          .select()
          .from(attachments)
          .where(organizationScope(ctx).where(attachments, inArray(attachments.messageId, ids)))
          .orderBy(asc(attachments.id));
  const labelsBy = new Map<string, Id<'lbl'>[]>();
  const provenanceBy = new Map<string, MessageLabelProvenance[]>();
  for (const row of memberships) {
    labelsBy.set(row.messageId, [...(labelsBy.get(row.messageId) ?? []), row.labelId]);
    // App labels say who set them (provider labels carry no provenance).
    if (row.source === 'app' && row.assignedBy !== 'provider') {
      provenanceBy.set(row.messageId, [
        ...(provenanceBy.get(row.messageId) ?? []),
        {
          labelId: row.labelId,
          assignedBy: row.assignedBy,
          runId: row.runId,
          confidence: row.confidence,
        },
      ]);
    }
  }
  const filesBy = new Map<string, Message['attachments']>();
  for (const file of files) {
    filesBy.set(file.messageId, [
      ...(filesBy.get(file.messageId) ?? []),
      {
        id: file.id,
        filename: file.filename,
        mimeType: file.mimeType,
        size: file.size,
        contentId: file.contentId,
        inline: file.inline,
      },
    ]);
  }
  const [summary] = await hidePrivateAppLabels(ctx, db, [toThreadSummary(thread)]);
  return {
    thread: summary!,
    messages: rows.map(({ message, hasBody }) => {
      const addresses = message.addresses;
      const list = (value: Address[] | undefined) => value ?? [];
      return {
        id: message.id,
        threadId,
        mailboxId: message.mailboxId,
        from: addresses.from ?? null,
        to: list(addresses.to),
        cc: list(addresses.cc),
        bcc: list(addresses.bcc),
        replyTo: list(addresses.replyTo),
        subject: message.subject,
        snippet: message.snippet,
        internalDate: message.internalDate.toISOString(),
        unread: message.unread,
        starred: message.starred,
        draft: message.draft,
        labelIds: labelsBy.get(message.id) ?? [],
        attachments: filesBy.get(message.id) ?? [],
        bodyState: hasBody ? 'available' : 'none',
        listId: message.listId,
        unsubscribe: message.unsubscribe
          ? {
              https: message.unsubscribe.https,
              mailto: message.unsubscribe.mailto,
              oneClick: message.unsubscribe.oneClick,
            }
          : null,
        calendarMethod: message.calendarMethod,
        fromAuthenticated: message.fromAuthenticated === true,
        ...(provenanceBy.has(message.id) ? { labelProvenance: provenanceBy.get(message.id)! } : {}),
        revision: message.revision,
      };
    }),
  };
}

/** A live message the caller can read, or 404. */
export async function readableMessage(
  ctx: Pick<RequestContext, 'userId' | 'organizationId'>,
  db: Executor,
  messageId: Id<'msg'>,
) {
  const [message] = await db
    .select()
    .from(messages)
    .where(
      organizationScope(ctx.organizationId).where(
        messages,
        eq(messages.id, messageId),
        isNull(messages.deletedAt),
      ),
    );
  if (!message || !(await canReadThread(ctx, db, message.mailboxId, message.threadId))) {
    throw new ServerError('not_found', 'Message not found');
  }
  return message;
}
