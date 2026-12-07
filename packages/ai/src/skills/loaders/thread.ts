// SPDX-License-Identifier: AGPL-3.0-only

// `thread`: the invoked thread's messages (oldest first, within the mail budget) and the
// caller's unsent drafts on it; sets the run's `thread` (with its fingerprint).
import { organizationScope } from '@cophrase/db';
import { AI_LIMITS } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { threadDetail } from '@cophrase/mail';
import { drafts, messages } from '@cophrase/mail/schema';
import { asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { untrustedContent } from '../../runtime/budget.ts';
import {
  addressLabel,
  withBodies,
  type ContextBuilder,
  type ContextLoader,
  type LoadContextInput,
} from './builder.ts';

export async function loadThread(
  input: LoadContextInput,
  builder: ContextBuilder,
  threadId: Id<'thr'>,
): Promise<void> {
  const { db, ctx } = input;
  // Access check (404 unless the caller can read the thread) and the visible message list.
  const detail = await threadDetail(ctx, db, threadId);
  const visible = detail.messages.filter((m) => !m.draft).map((m) => m.id);
  const rows =
    visible.length === 0
      ? []
      : await db
          .select()
          .from(messages)
          .where(
            organizationScope(ctx.organizationId).where(
              messages,
              inArray(messages.id, visible),
              isNull(messages.deletedAt),
            ),
          )
          .orderBy(asc(messages.internalDate), asc(messages.id));
  const items = await withBodies(db, ctx.organizationId, rows);
  // Ids come from the store and stay outside the untrusted blocks (the subject is mail text and
  // appears only inside them), so the model can name this thread, its messages and its drafts
  // in thread tools.
  const dropped = builder.addMessages(
    items,
    `The email thread this conversation is about: thread id ${threadId} ` +
      '(oldest message first; use these ids with thread tools):',
    AI_LIMITS.messageContextTokens,
  );
  if (dropped > 0) builder.notes.push(`${dropped} earlier messages of the thread were left out.`);
  await addThreadDrafts(input, builder, threadId, detail.thread.mailboxId);
  const fingerprint = createHash('sha256')
    // Bodies arrive later without a revision change: their hashes are part of the fingerprint.
    .update(
      JSON.stringify([
        threadId,
        detail.thread.revision,
        items.map((i) => [i.message.id, i.message.revision, i.bodyHash]),
      ]),
    )
    .digest('hex');
  builder.thread = {
    id: threadId,
    mailboxId: detail.thread.mailboxId,
    subject: detail.thread.subject,
    latestMessageId: rows.at(-1)?.id ?? null,
    fingerprint,
  };
}

/** Drafts of a thread listed at most (newest first). */
export const THREAD_DRAFT_LIMIT = 5;

/**
 * The caller's open drafts replying within the thread (parent resolved by provider identity),
 * newest first: id, state and author as stored, their text as untrusted data.
 */
async function addThreadDrafts(
  input: LoadContextInput,
  builder: ContextBuilder,
  threadId: Id<'thr'>,
  mailboxId: Id<'mbx'>,
): Promise<void> {
  const { db, ctx } = input;
  const rows = await db
    .select({
      id: drafts.id,
      state: drafts.state,
      createdBy: drafts.createdBy,
      updatedAt: drafts.updatedAt,
      subject: drafts.subject,
      to: sql<string>`${drafts.addresses} -> 'to'`,
      text: drafts.bodyText,
    })
    .from(drafts)
    .where(
      organizationScope(ctx.organizationId).where(
        drafts,
        eq(drafts.userId, ctx.userId),
        eq(drafts.mailboxId, mailboxId),
        isNull(drafts.discardedAt),
        inArray(drafts.state, ['editing', 'failed']),
        sql`exists (select 1 from ${messages} m where m.organization_id = ${ctx.organizationId}
          and m.mailbox_id = ${drafts.parentMailboxId}
          and m.provider_message_id = ${drafts.parentProviderMessageId}
          and m.thread_id = ${threadId})`,
      ),
    )
    .orderBy(desc(drafts.updatedAt), desc(drafts.id))
    .limit(THREAD_DRAFT_LIMIT);
  if (rows.length === 0) return;
  const parts = [`The user's unsent drafts on thread ${threadId} (newest first):`];
  for (const row of rows) {
    const to = Array.isArray(row.to)
      ? (row.to as { name?: string | null; email: string }[]).map(addressLabel).join(', ')
      : '';
    const text =
      row.text.length > DRAFT_TEXT_CHARS ? `${row.text.slice(0, DRAFT_TEXT_CHARS)}…` : row.text;
    parts.push(
      `draft id ${row.id} · ${row.state} · written by ${row.createdBy} · ` +
        `updated ${row.updatedAt.toISOString()}\n` +
        untrustedContent(
          builder.trustOf(),
          text,
          `To: ${to || 'nobody yet'} · Subject: ${row.subject}`,
        ),
    );
  }
  builder.blocks.push(parts.join('\n\n'));
}

/** Draft text shown per draft. */
const DRAFT_TEXT_CHARS = 2_000;

export const threadLoader: ContextLoader<'thread'> = async (_spec, input, builder) => {
  if (input.invocation.threadId) await loadThread(input, builder, input.invocation.threadId);
};
