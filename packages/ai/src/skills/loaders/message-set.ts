// SPDX-License-Identifier: AGPL-3.0-only

// `messageSet`: mail since the automation's last run (`sinceLastRun`, at most 200 messages, the
// newest kept) or a keyword search (`query`).
import { organizationScope } from '@cophrase/db';
import { accessibleMailboxes } from '@cophrase/mail';
import { messages } from '@cophrase/mail/schema';
import { desc, eq, gte, inArray, isNull, lt } from 'drizzle-orm';
import { AI_LIMITS } from '@cophrase/contracts';
import {
  DAY_MS,
  HOUR_MS,
  notInSpamOrTrash,
  withBodies,
  type ContextBuilder,
  type ContextLoader,
  type LoadContextInput,
} from './builder.ts';
import { loadSearch } from './search.ts';

/** Message sets hold at most this many messages (the newest; older ones are noted). */
export const MESSAGE_SET_LIMIT = 200;
/** "Since last run" never reaches back further than this. */
export const SINCE_LAST_RUN_MAX_MS = 7 * DAY_MS;
/** "Since last run" on a first run. */
export const SINCE_LAST_RUN_FIRST_MS = 24 * HOUR_MS;

/**
 * The window of `messageSet { sinceLastRun }`: from the last succeeded run's start, at most
 * 7 days back; on a first run (or a start in the future) the last 24 hours. Ends now.
 */
export function sinceLastRunWindow(
  now: number,
  lastSucceededRunStartedAt: Date | null | undefined,
): { start: Date; end: Date } {
  const last = lastSucceededRunStartedAt?.getTime();
  const start =
    last === undefined || Number.isNaN(last) || last > now
      ? now - SINCE_LAST_RUN_FIRST_MS
      : Math.max(last, now - SINCE_LAST_RUN_MAX_MS);
  return { start: new Date(start), end: new Date(now) };
}

async function loadSinceLastRun(input: LoadContextInput, builder: ContextBuilder): Promise<void> {
  const { db, ctx } = input;
  const window = sinceLastRunWindow(input.now, input.invocation.lastSucceededRunStartedAt);
  builder.period = window;
  const mailboxIds = (await accessibleMailboxes(ctx, db, { right: 'read' }))
    // Mailboxes the caller keeps out of their unified inbox stay out of "since last run" sets.
    .filter((mailbox) => mailbox.includeInUnified)
    .map((mailbox) => mailbox.id);
  const rows =
    mailboxIds.length === 0
      ? []
      : await db
          .select()
          .from(messages)
          .where(
            organizationScope(ctx.organizationId).where(
              messages,
              inArray(messages.mailboxId, mailboxIds),
              gte(messages.createdAt, window.start),
              lt(messages.createdAt, window.end),
              gte(messages.internalDate, new Date(input.now - SINCE_LAST_RUN_MAX_MS)),
              eq(messages.draft, false),
              isNull(messages.deletedAt),
              notInSpamOrTrash(),
            ),
          )
          .orderBy(desc(messages.internalDate), desc(messages.id))
          .limit(MESSAGE_SET_LIMIT + 1);
  const left = Math.max(0, rows.length - MESSAGE_SET_LIMIT);
  const newest = rows.slice(0, MESSAGE_SET_LIMIT).reverse();
  // Spread the mail budget over the set (at least a snippet's worth each).
  const perMessage = Math.max(
    60,
    Math.min(
      AI_LIMITS.messageContextTokens,
      Math.floor(builder.mailBudget / Math.max(1, newest.length)),
    ),
  );
  const items = await withBodies(db, ctx.organizationId, newest);
  const dropped = builder.addMessages(
    items,
    `Email received or sent from ${window.start.toISOString()} to ${window.end.toISOString()} ` +
      `(oldest first, ${newest.length} messages):`,
    perMessage,
  );
  if (newest.length === 0) builder.blocks.push('No email in this period.');
  if (left > 0 || dropped > 0) {
    builder.notes.push(
      left > 0
        ? `More than ${MESSAGE_SET_LIMIT} messages arrived in this period; the oldest were left out.`
        : `${dropped} older messages of this period were left out to fit the request.`,
    );
  }
}

export const messageSetLoader: ContextLoader<'messageSet'> = async (spec, input, builder) => {
  if (!('sinceLastRun' in spec)) return loadSearch(input, builder, spec.query);
  if (input.invocation.includeMail === false) {
    builder.notes.push('The user left mail out of this brief.');
    return;
  }
  await loadSinceLastRun(input, builder);
};
