// SPDX-License-Identifier: AGPL-3.0-only

// Per-calendar event sync: pages, rounds and the sweep.
//
// A calendar's request cursor is `page_cursor` (the next page of the round in progress) or else
// `sync_cursor` (the incremental cursor). A null cursor starts a **round**: a full listing
// (Google all time; Graph the window), after a first sync, a Google 410, an expired Graph delta
// link or a monthly Graph window re-anchor, and each listing round of a polled Graph calendar
// (`startedListingRound`). A round bumps `sync_round` and sets `round_started_at`; every row the
// provider lists is stamped with the round. When the last page lands, rows not stamped are
// swept in chunks, never while a field of theirs is pending and never local creates (no provider
// id yet). The sweep is re-checked: each candidate is read with `getEvent` and deleted only when
// the provider says it is gone (Graph: or outside the window), so a create that landed while the
// round ran survives. Only then is `round_started_at` cleared (and Graph's stored window moved
// to the round's). Nothing is deleted before the round completes.
//
// Each page is written in batches of ≤ 100 events, each its own transaction behind the account
// gate and the calendar row lock, and each checks that the calendar's cursors and round are
// still the ones the page was fetched with (compare-and-set): a concurrent reset (calendar
// turned back on, re-listed) discards the page. The cursor moves only with the page's last
// batch, so a crash re-fetches the page and replays it idempotently.
import { writeBatch, type Database, type Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ChangeBuffer } from '@cophrase/mail';
import { ProviderError } from '@cophrase/mail-providers';
import type {
  CalendarAdapter,
  CalendarSyncResult,
  ProviderEvent,
  ProviderEventDelete,
  SyncWindow,
} from '@cophrase/mail-providers/calendar';
import { graphSyncWindow, startedListingRound } from '@cophrase/mail-providers/graph-calendar';
import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, notInArray, sql } from 'drizzle-orm';
import type { CalendarRow } from '../entities.ts';
import {
  applyProviderBatch,
  applySeries,
  deleteOrphanMasters,
  deleteSettledRemovals,
  markRemovedWhilePending,
  newChangeBuffer,
  pushDelete,
  type ApplyResult,
} from '../reconcile.ts';
import { calendars, events } from '../schema.ts';
import { holdAccount, type MailboxRef } from './account.ts';
import { providerCalendarOf } from './calendars.ts';
import type { CalendarMailboxProvider } from './providers.ts';

/** Rows per write transaction. */
export const SYNC_BATCH = 100;
/** Sweep candidates re-checked with the provider per transaction. */
const SWEEP_CHECKS = 25;
/** The Graph window moves when today's window starts this far from the stored one. */
export const REANCHOR_AFTER_MS = 30 * 86_400_000;
/** Graph events found while local creates are unlinked are re-read (for the client id) up to this many per page. */
const ECHO_LOOKUPS_PER_PAGE = 20;

export interface CalendarRunContext {
  db: Database;
  mailbox: MailboxRef & { provider: CalendarMailboxProvider };
  adapter: CalendarAdapter;
  now: () => number;
  /** True once the run's time is up. */
  late: () => boolean;
  notify: (organizationId: Id<'org'>, seq: string) => void;
  /** A calendar's stored rows changed as a whole (a round closed): drop its read caches. */
  onCalendarChanged?: (calendarId: Id<'cal'>) => void;
}

type Stale = 'stale';

/**
 * One write transaction on a calendar: the account gate, the calendar row locked, `fn`, then
 * the batch's changes appended. Null when the calendar is gone or removed; `stale` when `fn`
 * found the calendar's cursors changed.
 */
async function writeCalendar<T>(
  ctx: CalendarRunContext,
  calendarId: Id<'cal'>,
  label: string,
  fn: (tx: Transaction, calendar: CalendarRow, changes: ChangeBuffer) => Promise<T | Stale>,
): Promise<T | Stale | null> {
  const changes = newChangeBuffer(ctx.mailbox.organizationId);
  const out = await writeBatch(
    ctx.db,
    async (tx) => {
      await holdAccount(tx, ctx.mailbox.id);
      const [calendar] = await tx
        .select()
        .from(calendars)
        .where(eq(calendars.id, calendarId))
        .for('update');
      if (!calendar || calendar.removedAt) return null;
      const value = await fn(tx, calendar, changes);
      if (value === 'stale') return { value, seq: undefined };
      const seqs = await changes.flush(tx);
      return { value, seq: seqs.at(-1) };
    },
    { label },
  );
  if (!out) return null;
  if (out.seq) ctx.notify(ctx.mailbox.organizationId, out.seq);
  return out.value;
}

export function reanchorDue(windowStart: Date, now: number): boolean {
  return (
    Math.abs(graphSyncWindow(new Date(now)).start.getTime() - windowStart.getTime()) >=
    REANCHOR_AFTER_MS
  );
}

function batches(page: CalendarSyncResult): Array<{
  upserts: ProviderEvent[];
  deletes: ProviderEventDelete[];
}> {
  const out: Array<{ upserts: ProviderEvent[]; deletes: ProviderEventDelete[] }> = [];
  for (let i = 0; i < page.upserts.length; i += SYNC_BATCH) {
    out.push({ upserts: page.upserts.slice(i, i + SYNC_BATCH), deletes: [] });
  }
  for (let i = 0; i < page.deletes.length; i += SYNC_BATCH) {
    out.push({ upserts: [], deletes: page.deletes.slice(i, i + SYNC_BATCH) });
  }
  if (out.length === 0) out.push({ upserts: [], deletes: [] });
  return out;
}

/**
 * Graph delta rows carry no extended property: while local creates of this calendar are not
 * linked yet, a new event without echo keys is re-read once (`getEvent` carries the client id),
 * so our own create's echo links to its local row instead of showing twice.
 */
async function withEchoKeys(
  ctx: CalendarRunContext,
  calendar: CalendarRow,
  upserts: ProviderEvent[],
): Promise<ProviderEvent[]> {
  if (ctx.mailbox.provider !== 'microsoft' || upserts.length === 0) return upserts;
  const [unlinked] = await ctx.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.calendarId, calendar.id), isNull(events.providerEventId)))
    .limit(1);
  if (!unlinked) return upserts;
  const keyless = upserts.filter((event) => !event.clientId && !event.transactionId);
  if (keyless.length === 0) return upserts;
  const stored = await ctx.db
    .select({ providerEventId: events.providerEventId })
    .from(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        inArray(
          events.providerEventId,
          keyless.map((event) => event.providerId),
        ),
      ),
    );
  const known = new Set(stored.map((row) => row.providerEventId));
  const lookups = keyless
    .filter((event) => !known.has(event.providerId))
    .slice(0, ECHO_LOOKUPS_PER_PAGE);
  if (lookups.length === 0) return upserts;
  const keys = new Map<string, ProviderEvent>();
  for (const event of lookups) {
    // Out of time: the rest go without echo keys (write-back adopts a duplicate at link time).
    if (ctx.late()) break;
    const fresh = await ctx.adapter.getEvent({
      calendarProviderId: calendar.providerCalendarId,
      providerId: event.providerId,
    });
    if (fresh?.clientId || fresh?.transactionId) keys.set(event.providerId, fresh);
  }
  return upserts.map((event) => {
    const fresh = keys.get(event.providerId);
    return fresh
      ? { ...event, clientId: fresh.clientId, transactionId: fresh.transactionId }
      : event;
  });
}

function overlaps(event: ProviderEvent, window: SyncWindow | undefined): boolean {
  if (!window) return true;
  const at = (time: ProviderEvent['start']) =>
    'date' in time ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
  return at(event.start) < window.end.getTime() && at(event.end) > window.start.getTime();
}

/** Deletes of rows with pending fields: re-read; still there (and in the window) → upsert. */
async function recheckDeletes(
  ctx: CalendarRunContext,
  calendar: CalendarRow,
  entries: readonly ProviderEventDelete[],
  window: SyncWindow | undefined,
): Promise<void> {
  const present: ProviderEvent[] = [];
  const gone: string[] = [];
  for (const entry of entries) {
    // Out of time: unchecked rows stay as they are (pending, never deleted unconfirmed); the
    // next round's re-checked sweep settles them.
    if (ctx.late()) break;
    const event = await ctx.adapter.getEvent({
      calendarProviderId: calendar.providerCalendarId,
      providerId: entry.providerId,
    });
    if (event && event.status !== 'cancelled' && overlaps(event, window)) present.push(event);
    else gone.push(entry.providerId);
  }
  await writeCalendar(ctx, calendar.id, 'calendar.sync.recheck', async (tx, current, changes) => {
    if (present.length > 0) {
      await applyProviderBatch(tx, current, present, [], {
        syncRound: current.syncRound,
        changes,
      });
    }
    await markRemovedWhilePending(tx, current, gone);
    return true;
  });
}

/** The sweep after a round's last page, in chunks; then the round is closed. */
async function finishRound(
  ctx: CalendarRunContext,
  calendar: CalendarRow,
): Promise<'done' | 'late' | 'stale'> {
  const round = calendar.syncRound;
  const startedAt = calendar.roundStartedAt!;
  const windowed = ctx.mailbox.provider === 'microsoft';
  const same = (current: CalendarRow) =>
    current.syncRound === round && current.roundStartedAt?.getTime() === startedAt.getTime();
  const unseen = (calendarId: Id<'cal'>) =>
    and(
      eq(events.calendarId, calendarId),
      lt(events.syncRound, round),
      sql`cardinality(${events.pendingFields}) = 0`,
      isNotNull(events.providerEventId),
      // Graph masters are never listed (fetched per round); orphans go separately.
      windowed ? ne(events.kind, 'master') : undefined,
    );
  const window = windowed ? graphSyncWindow(startedAt) : undefined;
  for (;;) {
    if (ctx.late()) return 'late';
    const candidates = await ctx.db
      .select({ id: events.id, providerEventId: events.providerEventId, kind: events.kind })
      .from(events)
      .where(unseen(calendar.id))
      .orderBy(asc(events.id))
      .limit(SWEEP_CHECKS);
    if (candidates.length === 0) break;
    // Re-checked sweep: a row the listing did not return is deleted only once the provider
    // confirms it is gone (or, on Graph, outside the window). A create that landed while the
    // round ran, or a listing that missed a row, keeps it: it is stamped with the round.
    const present: ProviderEvent[] = [];
    const absent = new Set<Id<'cev'>>();
    const presentIds = new Set<Id<'cev'>>();
    for (const row of candidates) {
      const event = await ctx.adapter.getEvent({
        calendarProviderId: calendar.providerCalendarId,
        providerId: row.providerEventId!,
      });
      const live =
        event !== null &&
        (event.status !== 'cancelled' || event.kind === 'cancelled') &&
        overlaps(event, window);
      if (live) {
        present.push(event);
        presentIds.add(row.id);
      } else absent.add(row.id);
    }
    const outcome = await writeCalendar(
      ctx,
      calendar.id,
      'calendar.sync.sweep',
      async (tx, current, changes) => {
        if (!same(current)) return 'stale';
        if (present.length > 0) {
          await applyProviderBatch(tx, current, present, [], { syncRound: round, changes });
          // Stamped by row id too: an answer under another provider id must not leave the
          // candidate unseen (the sweep would ask about it forever).
          await tx
            .update(events)
            .set({ syncRound: round })
            .where(and(inArray(events.id, [...presentIds]), lt(events.syncRound, round)));
        }
        if (absent.size === 0) return true;
        await tx
          .select({ id: events.id })
          .from(events)
          .where(inArray(events.id, [...absent]))
          .orderBy(asc(events.id))
          .for('update');
        // Re-checked under the lock: a command may have made a field pending meanwhile, or
        // the row was seen since.
        const removed = await tx
          .delete(events)
          .where(and(inArray(events.id, [...absent]), unseen(current.id)))
          .returning({ id: events.id, mailboxId: events.mailboxId, revision: events.revision });
        for (const row of removed) pushDelete(changes, row);
        // Rows neither deleted nor stamped (pending meanwhile) leave the candidate set: stamp.
        await tx
          .update(events)
          .set({ syncRound: round })
          .where(and(inArray(events.id, [...absent]), lt(events.syncRound, round)));
        return true;
      },
    );
    if (outcome === null) return 'done';
    if (outcome === 'stale') return 'stale';
  }
  const closed = await writeCalendar(
    ctx,
    calendar.id,
    'calendar.sync.round',
    async (tx, current, changes) => {
      if (!same(current)) return 'stale';
      if (windowed) await deleteOrphanMasters(tx, current, changes);
      await tx
        .update(calendars)
        .set({
          roundStartedAt: null,
          status: 'ready',
          errorCode: null,
          lastSyncedAt: new Date(ctx.now()),
          ...(window ? { windowStart: window.start, windowEnd: window.end } : {}),
          ...(current.status !== 'ready' ? { revision: sql`${calendars.revision} + 1` } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(calendars.id, current.id));
      return true;
    },
  );
  if (closed === 'stale') return 'stale';
  // The stored window may have moved: read-through answers for this calendar are stale.
  ctx.onCalendarChanged?.(calendar.id);
  return 'done';
}

/** Restarts the round after an expired cursor (Google 410, Graph expired delta link). */
async function restartRound(ctx: CalendarRunContext, calendar: CalendarRow): Promise<void> {
  await writeCalendar(ctx, calendar.id, 'calendar.sync.expired', async (tx, current) => {
    if (current.pageCursor !== calendar.pageCursor || current.syncCursor !== calendar.syncCursor) {
      return 'stale';
    }
    await tx
      .update(calendars)
      .set({ syncCursor: null, pageCursor: null, roundStartedAt: null, updatedAt: sql`now()` })
      .where(eq(calendars.id, current.id));
    return true;
  });
}

export interface CalendarRunState {
  /** Series masters referenced this run (Graph fetches each once per round). */
  seriesIds: Set<string>;
}

/**
 * Syncs one calendar until its cursor is current (or the run's time is up). Returns `late` to
 * be called again in the next run.
 */
export async function syncCalendar(
  ctx: CalendarRunContext,
  calendarId: Id<'cal'>,
  state: CalendarRunState,
): Promise<'done' | 'late'> {
  const windowed = ctx.mailbox.provider === 'microsoft';
  let finalPage = false;
  for (let pages = 0; ; pages += 1) {
    if (ctx.late()) return 'late';
    const [calendar] = await ctx.db.select().from(calendars).where(eq(calendars.id, calendarId));
    if (!calendar || calendar.removedAt || calendar.status === 'unavailable') return 'done';
    if (calendar.roundStartedAt && calendar.pageCursor === null && calendar.syncCursor !== null) {
      const outcome = await finishRound(ctx, calendar);
      if (outcome === 'late') return 'late';
      if (outcome === 'done' && finalPage) return 'done';
      continue;
    }
    if (finalPage) return 'done';
    let cursor = calendar.pageCursor ?? calendar.syncCursor;
    if (
      windowed &&
      calendar.pageCursor === null &&
      calendar.roundStartedAt === null &&
      calendar.windowStart !== null &&
      reanchorDue(calendar.windowStart, ctx.now())
    ) {
      cursor = null;
    }
    const roundAt =
      cursor === null ? new Date(ctx.now()) : (calendar.roundStartedAt ?? new Date(ctx.now()));
    const window = windowed ? graphSyncWindow(roundAt) : undefined;
    let page: CalendarSyncResult;
    try {
      page = await ctx.adapter.sync(providerCalendarOf(calendar), cursor, window);
    } catch (error) {
      if (error instanceof ProviderError && error.code === 'cursor_expired') {
        await restartRound(ctx, calendar);
        continue;
      }
      throw error;
    }
    if (
      cursor !== null &&
      !page.more &&
      page.cursor === cursor &&
      page.upserts.length === 0 &&
      page.deletes.length === 0
    ) {
      return 'done'; // Nothing new (a polled calendar not yet due).
    }
    const startsRound =
      cursor === null ||
      (windowed && calendar.pageCursor === null && startedListingRound(cursor, page));
    const round = startsRound ? calendar.syncRound + 1 : calendar.syncRound;
    const upserts = await withEchoKeys(ctx, calendar, page.upserts);
    const parts = batches({ ...page, upserts });
    const recheck: ProviderEventDelete[] = [];
    let stale = false;
    for (let i = 0; i < parts.length; i += 1) {
      const first = i === 0;
      const last = i === parts.length - 1;
      const part = parts[i]!;
      const applied: ApplyResult | Stale | null = await writeCalendar(
        ctx,
        calendar.id,
        'calendar.sync.page',
        async (tx, current, changes) => {
          if (
            current.pageCursor !== calendar.pageCursor ||
            current.syncCursor !== calendar.syncCursor ||
            current.syncRound !== (first ? calendar.syncRound : round)
          ) {
            return 'stale';
          }
          if (first && startsRound) {
            await tx
              .update(calendars)
              .set({ syncRound: round, roundStartedAt: roundAt, updatedAt: sql`now()` })
              .where(eq(calendars.id, current.id));
          }
          const result = await applyProviderBatch(
            tx,
            { ...current, syncRound: round },
            part.upserts,
            part.deletes,
            { syncRound: round, changes },
          );
          if (last) {
            const inRound = startsRound || current.roundStartedAt !== null;
            await tx
              .update(calendars)
              .set(
                page.more
                  ? { pageCursor: page.cursor, updatedAt: sql`now()` }
                  : {
                      syncCursor: page.cursor,
                      pageCursor: null,
                      lastSyncedAt: new Date(ctx.now()),
                      ...(!inRound && current.status !== 'ready'
                        ? {
                            status: 'ready' as const,
                            errorCode: null,
                            revision: sql`${calendars.revision} + 1`,
                          }
                        : {}),
                      updatedAt: sql`now()`,
                    },
              )
              .where(eq(calendars.id, current.id));
          }
          return result;
        },
      );
      if (applied === null) return 'done';
      if (applied === 'stale') {
        stale = true;
        break;
      }
      recheck.push(...applied.recheck);
      for (const id of applied.seriesIds) state.seriesIds.add(id);
    }
    if (stale) continue;
    if (ctx.mailbox.provider === 'imap') await dropVanishedMembers(ctx, calendar.id, page);
    if (recheck.length > 0) await recheckDeletes(ctx, calendar, recheck, window);
    if (!page.more) finalPage = true;
  }
}

/**
 * Graph: fetches each series master once per round (`getSeries`, for the inspector, recurrence
 * display and series edits): masters referenced by members changed this run, and members'
 * masters not stored yet. A master already fetched in the round in progress is not fetched again.
 */
export async function fetchMasters(
  ctx: CalendarRunContext,
  calendarId: Id<'cal'>,
  state: CalendarRunState,
  fetched: Set<string>,
): Promise<'done' | 'late'> {
  if (ctx.mailbox.provider !== 'microsoft') return 'done';
  const [calendar] = await ctx.db.select().from(calendars).where(eq(calendars.id, calendarId));
  if (!calendar || calendar.removedAt) return 'done';
  const missing = await ctx.db
    .selectDistinct({ id: events.providerSeriesId })
    .from(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        isNotNull(events.providerSeriesId),
        ne(events.kind, 'master'),
        sql`not exists (select 1 from ${events} m where m.calendar_id = ${calendar.id}
          and m.kind = 'master' and m.provider_event_id = ${events.providerSeriesId})`,
      ),
    )
    .limit(50);
  const targets = new Set<string>([
    ...state.seriesIds,
    ...missing.map((row) => row.id).filter((id): id is string => id !== null),
  ]);
  if (targets.size === 0) return 'done';
  const masters = await ctx.db
    .select({ providerEventId: events.providerEventId, providerState: events.providerState })
    .from(events)
    .where(
      and(
        eq(events.calendarId, calendar.id),
        eq(events.kind, 'master'),
        inArray(events.providerEventId, [...targets]),
      ),
    );
  const fetchedRound = new Map(
    masters.map((row) => [
      row.providerEventId,
      row.providerState.fetchedRound as number | undefined,
    ]),
  );
  for (const id of targets) {
    if (fetched.has(id)) continue;
    if (calendar.roundStartedAt !== null && fetchedRound.get(id) === calendar.syncRound) continue;
    if (ctx.late()) return 'late';
    fetched.add(id);
    const series = await ctx.adapter.getSeries({
      calendarProviderId: calendar.providerCalendarId,
      providerId: id,
    });
    if (!series) continue;
    await writeCalendar(ctx, calendar.id, 'calendar.sync.series', async (tx, current, changes) => {
      await applySeries(tx, current, series, { syncRound: current.syncRound, changes });
      return true;
    });
  }
  return 'done';
}

/**
 * CalDAV: a resource arrives whole (its event and every override), so a series changed or
 * deleted in this page takes along the stored members it no longer has (an override another
 * client reverted, every member of a deleted series). Rows with pending fields stay.
 */
async function dropVanishedMembers(
  ctx: CalendarRunContext,
  calendarId: Id<'cal'>,
  page: CalendarSyncResult,
): Promise<void> {
  const parents = [
    ...new Set([
      ...page.upserts.filter((e) => !e.seriesProviderId).map((e) => e.providerId),
      ...page.deletes.map((d) => d.providerId),
    ]),
  ];
  if (parents.length === 0) return;
  const kept = page.upserts.filter((e) => e.seriesProviderId).map((e) => e.providerId);
  await writeCalendar(ctx, calendarId, 'calendar.sync.members', async (tx, current, changes) => {
    const vanished = and(
      eq(events.calendarId, current.id),
      inArray(events.providerSeriesId, parents),
      kept.length > 0 ? notInArray(events.providerEventId, kept) : undefined,
      isNotNull(events.providerEventId),
      sql`cardinality(${events.pendingFields}) = 0`,
    );
    const rows = await tx
      .select({ id: events.id })
      .from(events)
      .where(vanished)
      .orderBy(asc(events.id))
      .for('update');
    if (rows.length === 0) return true;
    const removed = await tx
      .delete(events)
      .where(
        and(
          inArray(
            events.id,
            rows.map((row) => row.id),
          ),
          vanished,
        ),
      )
      .returning({ id: events.id, mailboxId: events.mailboxId, revision: events.revision });
    for (const row of removed) pushDelete(changes, row);
    return true;
  });
}

/** Deletes rows whose removal waited for a pending op that has since settled. */
export async function settleRemovals(
  ctx: CalendarRunContext,
  calendarId: Id<'cal'>,
): Promise<void> {
  await writeCalendar(ctx, calendarId, 'calendar.sync.settle', async (tx, current, changes) => {
    await deleteSettledRemovals(tx, current, changes);
    return true;
  });
}
