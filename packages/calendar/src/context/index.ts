// SPDX-License-Identifier: AGPL-3.0-only

// `calendarContext` (exported for other modules) and `GET /v1/calendar/context?threadId=`: events
// that belong with a mail thread, either by the thread's invitation UID or because the thread's
// participants attend them within −7/+14 days of the thread.
import { organizationScope } from '@cophrase/db';
import type { CalendarContext } from '@cophrase/contracts';
import type { Executor, ScopeOrganizationId } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import { accessibleMailboxes } from '@cophrase/mail';
import { mailboxes, messages } from '@cophrase/mail/schema';
import { ServerError } from '@cophrase/server';
import { eq, inArray, isNotNull } from 'drizzle-orm';
import { readInstances, type InstanceItem, type ReadDeps } from '../read/instances.ts';
import { events, invites } from '../schema.ts';

const DAY_MS = 86_400_000;
export const CONTEXT_BEFORE_DAYS = 7;
export const CONTEXT_AFTER_DAYS = 14;
/** Invitation events are looked up this far ahead (an invite may be for a later meeting). */
const INVITE_AHEAD_DAYS = 365;

export interface CalendarContextInput {
  /** Addresses of the thread's other participants. */
  participants: readonly string[];
  /** The thread's time (its last message). */
  around: Date;
  /** Invitation UIDs carried by the thread. */
  inviteUids?: readonly string[];
  /** Default 5. */
  limit?: number;
}

function startMs(item: InstanceItem): number {
  const start = item.instance.start;
  return 'date' in start ? Date.parse(`${start.date}T00:00:00Z`) : Date.parse(start.instant);
}

export async function calendarContext(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  input: CalendarContextInput,
  deps: ReadDeps,
): Promise<CalendarContext> {
  const limit = input.limit ?? 5;
  const items: CalendarContext['items'] = [];
  const seen = new Set<string>();
  const uids = [...new Set(input.inviteUids ?? [])];
  if (uids.length > 0) {
    const mailboxIds = (await accessibleMailboxes(ctx, db)).map((mailbox) => mailbox.id);
    const linked =
      mailboxIds.length === 0
        ? []
        : await db
            .selectDistinct({ calendarId: events.calendarId })
            .from(events)
            .where(
              organizationScope(ctx.organizationId).where(
                events,
                inArray(events.mailboxId, mailboxIds),
                inArray(events.icalUid, uids),
              ),
            );
    if (linked.length > 0) {
      const read = await readInstances(
        db,
        ctx,
        {
          from: new Date(input.around.getTime() - CONTEXT_BEFORE_DAYS * DAY_MS),
          to: new Date(input.around.getTime() + INVITE_AHEAD_DAYS * DAY_MS),
          calendarIds: linked.map((row) => row.calendarId),
        },
        deps,
      );
      const wanted = new Set(uids);
      for (const item of read.items) {
        if (!item.icalUid || !wanted.has(item.icalUid) || seen.has(item.instance.instanceKey))
          continue;
        seen.add(item.instance.instanceKey);
        items.push({ match: 'invite', instance: item.instance });
        if (items.length >= limit) return { items };
      }
    }
  }
  const people = new Set(
    input.participants.map((address) => address.trim().toLowerCase()).filter(Boolean),
  );
  if (people.size > 0) {
    const read = await readInstances(
      db,
      ctx,
      {
        from: new Date(input.around.getTime() - CONTEXT_BEFORE_DAYS * DAY_MS),
        to: new Date(input.around.getTime() + CONTEXT_AFTER_DAYS * DAY_MS),
      },
      deps,
    );
    const matching = read.items.filter((item) => {
      if (item.instance.busyOnly || item.instance.status === 'cancelled') return false;
      const addresses = [
        ...item.attendees.filter((a) => !a.self).map((a) => a.email),
        ...(item.organizer && !item.organizer.self ? [item.organizer.email] : []),
      ];
      return addresses.some((address) => people.has(address.toLowerCase()));
    });
    // Nearest to the thread first.
    matching.sort(
      (a, b) =>
        Math.abs(startMs(a) - input.around.getTime()) -
        Math.abs(startMs(b) - input.around.getTime()),
    );
    for (const item of matching) {
      if (seen.has(item.instance.instanceKey)) continue;
      seen.add(item.instance.instanceKey);
      items.push({ match: 'participants', instance: item.instance });
      if (items.length >= limit) break;
    }
  }
  return { items };
}

/** The context of a thread the caller can read: its participants, time and invitation UIDs. */
export async function threadCalendarContext(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
  threadId: Id<'thr'>,
  deps: ReadDeps,
): Promise<CalendarContext> {
  const accessible = await accessibleMailboxes(ctx, db);
  const mailboxIds = accessible.map((mailbox) => mailbox.id);
  const rows =
    mailboxIds.length === 0
      ? []
      : await db
          .select({
            id: messages.id,
            mailboxId: messages.mailboxId,
            addresses: messages.addresses,
            internalDate: messages.internalDate,
          })
          .from(messages)
          .where(
            organizationScope(ctx.organizationId).where(
              messages,
              eq(messages.threadId, threadId),
              inArray(messages.mailboxId, mailboxIds),
            ),
          );
  if (rows.length === 0) throw new ServerError('not_found', 'Thread not found');
  const own = await db
    .select({ address: mailboxes.address })
    .from(mailboxes)
    .where(
      organizationScope(ctx).where(
        mailboxes,
        inArray(mailboxes.id, [...new Set(rows.map((row) => row.mailboxId))]),
      ),
    );
  const self = new Set(own.map((row) => row.address.toLowerCase()));
  const participants = new Set<string>();
  for (const row of rows) {
    const { from, to, cc } = row.addresses;
    for (const entry of [from, ...to, ...cc]) {
      const address = entry?.email.toLowerCase();
      if (address && !self.has(address)) participants.add(address);
    }
  }
  const around = new Date(Math.max(...rows.map((row) => row.internalDate.getTime())));
  const uids = await db
    .selectDistinct({ uid: invites.uid })
    .from(invites)
    .where(
      organizationScope(ctx.organizationId).where(
        invites,
        inArray(
          invites.messageId,
          rows.map((row) => row.id),
        ),
        isNotNull(invites.uid),
      ),
    );
  return calendarContext(
    db,
    ctx,
    {
      participants: [...participants],
      around,
      inviteUids: uids.map((row) => row.uid!).filter(Boolean),
    },
    deps,
  );
}
