// SPDX-License-Identifier: AGPL-3.0-only

// `eventThreads`: recent threads with the event's attendees (see event-detail.ts for which event).
// Only the user's own mailboxes are read (`accessibleMailboxes`); a thread qualifies when one of
// its live messages (not a draft, outside spam and trash) from the last `days` days was sent by
// or to an attendee (From, To or Cc), the user's own addresses left out. The newest `limit`
// threads are loaded, each with its newest `EVENT_THREAD_MESSAGES` messages (oldest first),
// within the request's mail budget; message text is untrusted data, tagged for citations.
import { organizationScope } from '@cophrase/db';
import { AI_LIMITS } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes } from '@cophrase/mail';
import { mailboxes, messages } from '@cophrase/mail/schema';
import { desc, eq, gte, inArray, isNotNull, isNull, lte, max, or, sql } from 'drizzle-orm';
import {
  DAY_MS,
  notInSpamOrTrash,
  withBodies,
  type ContextBuilder,
  type ContextLoader,
  type LoadContextInput,
} from './builder.ts';
import { attendeesBesidesUser, contextEvent } from './event-detail.ts';

/** Messages per thread at most (the newest). */
export const EVENT_THREAD_MESSAGES = 5;
/** Attendee addresses matched at most. */
export const EVENT_THREAD_ADDRESSES = 50;

/** To and Cc of a message as one jsonb array (absent or malformed lists read as empty). */
const recipients = sql`(case when jsonb_typeof(${messages.addresses} -> 'to') = 'array'
  then ${messages.addresses} -> 'to' else '[]'::jsonb end) ||
  (case when jsonb_typeof(${messages.addresses} -> 'cc') = 'array'
  then ${messages.addresses} -> 'cc' else '[]'::jsonb end)`;

function involving(emails: readonly string[]) {
  const list = sql.join(
    emails.map((email) => sql`${email}`),
    sql`, `,
  );
  return or(
    inArray(sql`lower(${messages.addresses} -> 'from' ->> 'email')`, [...emails]),
    sql`exists (select 1 from jsonb_array_elements(${recipients}) as r(value)
      where lower(r.value ->> 'email') in (${list}))`,
  );
}

async function loadEventThreads(
  spec: { days: number; limit: number },
  input: LoadContextInput,
  builder: ContextBuilder,
): Promise<void> {
  const resolved = await contextEvent(input, builder);
  if (!resolved) return;
  const { db, ctx } = input;
  const window = { start: new Date(input.now - spec.days * DAY_MS), end: new Date(input.now) };
  builder.period = window;
  const mailboxIds = (await accessibleMailboxes(ctx, db)).map((mailbox) => mailbox.id);
  const own = new Set(
    mailboxIds.length === 0
      ? []
      : (
          await db
            .select({ address: mailboxes.address })
            .from(mailboxes)
            .where(
              organizationScope(ctx.organizationId).where(
                mailboxes,
                inArray(mailboxes.id, mailboxIds),
              ),
            )
        ).map((row) => row.address.toLowerCase()),
  );
  const people = [...attendeesBesidesUser(resolved.detail)];
  const organizer = resolved.detail.event.organizer;
  if (organizer && !organizer.self) people.push({ ...organizer } as (typeof people)[number]);
  const emails = [
    ...new Set(
      people
        .map((person) => person.email.trim().toLowerCase())
        .filter((email) => email.includes('@') && !own.has(email)),
    ),
  ].slice(0, EVENT_THREAD_ADDRESSES);
  if (emails.length === 0 || mailboxIds.length === 0) {
    builder.notes.push('The meeting has no other attendees to look for in email.');
    return;
  }
  const latest = max(messages.internalDate);
  const found = await db
    .select({ threadId: messages.threadId, last: latest })
    .from(messages)
    .where(
      organizationScope(ctx.organizationId).where(
        messages,
        inArray(messages.mailboxId, mailboxIds),
        isNotNull(messages.threadId),
        gte(messages.internalDate, window.start),
        lte(messages.internalDate, window.end),
        eq(messages.draft, false),
        isNull(messages.deletedAt),
        notInSpamOrTrash(),
        involving(emails),
      ),
    )
    .groupBy(messages.threadId)
    .orderBy(desc(latest), desc(messages.threadId))
    .limit(spec.limit);
  if (found.length === 0) {
    builder.blocks.push(`No email with the attendees in the last ${spec.days} days.`);
    return;
  }
  // Spread the mail budget over the threads (at least a snippet's worth per message).
  const perMessage = Math.max(
    60,
    Math.min(
      AI_LIMITS.messageContextTokens,
      Math.floor(builder.mailBudget / (found.length * EVENT_THREAD_MESSAGES)),
    ),
  );
  let dropped = 0;
  for (const { threadId } of found) {
    const rows = await db
      .select()
      .from(messages)
      .where(
        organizationScope(ctx.organizationId).where(
          messages,
          inArray(messages.mailboxId, mailboxIds),
          eq(messages.threadId, threadId as Id<'thr'>),
          eq(messages.draft, false),
          isNull(messages.deletedAt),
          notInSpamOrTrash(),
        ),
      )
      .orderBy(desc(messages.internalDate), desc(messages.id))
      .limit(EVENT_THREAD_MESSAGES);
    const items = await withBodies(db, ctx.organizationId, rows.reverse());
    dropped += builder.addMessages(
      items,
      `A recent email thread with the meeting's attendees: thread id ${threadId} ` +
        '(oldest message first):',
      perMessage,
    );
  }
  if (dropped > 0) {
    builder.notes.push(
      `${dropped} older messages of these threads were left out to fit the request.`,
    );
  }
}

export const eventThreadsLoader: ContextLoader<'eventThreads'> = (spec, input, builder) =>
  loadEventThreads(spec, input, builder);
