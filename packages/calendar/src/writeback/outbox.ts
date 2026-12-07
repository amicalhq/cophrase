// SPDX-License-Identifier: AGPL-3.0-only

// The calendar write-back outbox (`calendar.event_ops`): how a command's local change becomes a
// queued op, and how ops coalesce, cancel and restore.
//
// INVARIANT (as in mail's write-back outbox; checked by the write-back tests after every step): a
// field of an event is pending iff a queued or in-flight op whose `event_id` is that event lists it
// in `fields`. Every function here keeps it inside the caller's transaction by recomputing
// `pending_fields` from the ops (`recomputePendingFields`) after it adds, changes or drops one.
//
// - Ops of one event reach the provider in `seq` order; a new intent coalesces into the event's
//   last op when that op is still queued (an update or respond into the same kind, any update
//   into a queued create): last intent wins, and a field set back to the op's base leaves the op
//   (an op left without fields is dropped). So an undo inside the due delay never reaches the
//   provider. In-flight ops are never changed; a new intent queues behind them.
// - An op's base is what the provider holds before it: the local value when no queued op targets
//   the field (an in-flight op's target is what the provider will hold), else the queued op's
//   own base, which coalescing keeps.
// - A delete drops the event's queued ops (kept in its `base.restore` with the deleted rows, so an
//   undo inside the delay or a refused delete restores both); a delete of an event whose create
//   was never sent drops the create and the row, and nothing reaches the provider.
//
// Lock order (every writer): calendar.account_states (FOR UPDATE here: the op sequence) →
// calendar.calendars → calendar.events (ascending id) → calendar.event_ops → jobs (advisory
// key lock) → the change log, which the command appends after its handler returns.
import { organizationScope } from '@cophrase/db';
import type {
  CalendarEventField,
  ConferenceProvider,
  EventResponse,
  EventTime,
  SendUpdates,
} from '@cophrase/contracts';
import type { Executor, Transaction, ScopeOrganizationId } from '@cophrase/db';
import { newId, type Id } from '@cophrase/ids';
import { CALENDAR_JOBS, ensureKeyedJobTx, type ChangeBuffer } from '@cophrase/mail';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { ENTITY, toCalendarEvent, type CalendarRow, type EventRow } from '../entities.ts';
import { pushDelete } from '../reconcile.ts';
import { accountStates, eventOps, events } from '../schema.ts';
import { recomputePendingFields } from '../sync/account.ts';
import { columnsFor, equalValue, valueOf, type FieldMap } from './fields.ts';
import type { CalendarMailboxProvider } from '../sync/providers.ts';

export type OpRow = typeof eventOps.$inferSelect;
export type OpKind = OpRow['kind'];

/** Due delay of an op (the undo toast covers it). */
export const DUE_MS = 2_000;
/** Due delay when the provider will email attendees: an undo inside it emails nobody. */
export const MEETING_DUE_MS = 10_000;

/** A queued op coalescing further edits is sent at most this long after it was first queued. */
export const MAX_POSTPONE_MS = 30_000;

/** Change-log actor for write-back completions and reverts. */
export const CALENDAR_WRITEBACK_ACTOR = 'system:calendar-writeback';

/** A "this occurrence" op on a Google occurrence that has no row of its own yet. */
export interface OccurrenceTarget {
  masterId: Id<'cev'>;
  masterProviderId: string;
  originalStart: EventTime;
}

/** The "this and following" plan, computed at command time (see split.ts). */
export interface SplitPlan {
  newEventId: Id<'cev'>;
  /** Google: the chosen id of the new series. */
  newProviderEventId: string | null;
  /** The new series as created. */
  values: FieldMap;
  /** Exceptions recreated on the new series, with their placeholder rows (Google). */
  carried: Array<{ originalStart: EventTime; values: FieldMap; placeholderId: Id<'cev'> | null }>;
  /** Graph: occurrences of the new series to delete once it exists. */
  cancelledOnNew: EventTime[];
  /** The old series' truncated recurrence. */
  truncated: string[];
  /** Graph: the old series' new inclusive end date. */
  lastDateBeforeSplit: string;
}

export interface OpPayload {
  /** create and update targets; respond's `response`. */
  values?: FieldMap;
  conference?: ConferenceProvider;
  /** Organizer's cancellation message. */
  comment?: string;
  sendResponse?: boolean;
  target?: OccurrenceTarget;
  split?: SplitPlan;
  /** Respond: the `sendResponse` of the answer the event held before (Graph replays). */
  previousSendResponse?: boolean;
}

/** An event row as stored in an op (dates as ISO strings). */
export type RowSnapshot = Record<string, unknown>;

export interface OpBase {
  /** Provider values before the change, per field. */
  values?: FieldMap;
  /** Delete, remove and split: rows and dropped ops to put back on undo or refusal. */
  restore?: {
    rows: RowSnapshot[];
    ops: RowSnapshot[];
    /** A row the command made for the op (a Google occurrence's placeholder): it goes on undo. */
    placeholder?: Id<'cev'>;
  };
}

export const payloadOf = (op: Pick<OpRow, 'payload'>) => op.payload as OpPayload;
export const baseOf = (op: Pick<OpRow, 'base'>) => op.base as OpBase;

const DATE_COLUMNS = [
  'startAt',
  'endAt',
  'originalStartAt',
  'seriesEndAt',
  'providerUpdatedAt',
  'createdAt',
  'updatedAt',
  'commandAt',
  'dueAt',
] as const;

export function snapshot(row: Record<string, unknown>): RowSnapshot {
  const out: RowSnapshot = { ...row };
  for (const key of DATE_COLUMNS) {
    const value = out[key];
    if (value instanceof Date) out[key] = value.toISOString();
  }
  return out;
}

export function revive<T>(value: RowSnapshot): T {
  const out: Record<string, unknown> = { ...value };
  for (const key of DATE_COLUMNS) {
    const v = out[key];
    if (typeof v === 'string') out[key] = new Date(v);
  }
  return out as T;
}

/** The database clock (due times and the stale rule never read the app's clock). */
export async function dbNow(db: Executor): Promise<Date> {
  const result: unknown = await db.execute(
    sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as ms`,
  );
  const ms = Number((result as { rows: Array<{ ms: number | string }> }).rows[0]?.ms);
  return new Date(ms);
}

/** Someone other than the user is on the event (a meeting). */
export function isMeeting(row: Pick<EventRow, 'attendees'>): boolean {
  return row.attendees.some((a) => !a.self && !a.resource);
}

/** Whether the provider will email attendees for this op (then it waits 10 s). */
export function emailsAttendees(
  provider: CalendarMailboxProvider,
  meeting: boolean,
  sendUpdates: SendUpdates | null,
): boolean {
  if (!meeting) return false;
  // Graph and CalDAV servers (scheduling) email attendees themselves; Google when asked.
  return provider !== 'gmail' || sendUpdates === 'all';
}

export interface OutboxContext {
  mailboxId: Id<'mbx'>;
  organizationId: ScopeOrganizationId;
  provider: CalendarMailboxProvider;
  calendar: CalendarRow;
  commandId: Id<'cmd'> | null;
  /** The database clock at the start of the command. */
  now: Date;
  changes: ChangeBuffer;
}

export interface StagedOp {
  op: OpRow | null;
  /** The op is due in this many seconds (the command result's `dueInSeconds`). */
  dueInSeconds: number;
}

/**
 * Locks a mailbox's account row (creating it when missing) before any event row; refuses when
 * calendar is being purged. Returns the row.
 */
export async function lockAccount(
  tx: Transaction,
  mailbox: { id: Id<'mbx'>; organizationId: Id<'org'> },
) {
  await tx
    .insert(accountStates)
    .values(organizationScope(mailbox.organizationId).values({ mailboxId: mailbox.id }))
    .onConflictDoNothing();
  const [state] = await tx
    .select()
    .from(accountStates)
    .where(eq(accountStates.mailboxId, mailbox.id))
    .for('update');
  return state!;
}

/** Locks event rows in ascending id order (one statement). */
export async function lockEvents(tx: Transaction, ids: readonly Id<'cev'>[]): Promise<EventRow[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  return tx
    .select()
    .from(events)
    .where(inArray(events.id, unique))
    .orderBy(asc(events.id))
    .for('update');
}

/** Locks the ops of the given events, in `seq` order. */
export async function lockOps(tx: Transaction, eventIds: readonly Id<'cev'>[]): Promise<OpRow[]> {
  const unique = [...new Set(eventIds)];
  if (unique.length === 0) return [];
  return tx
    .select()
    .from(eventOps)
    .where(inArray(eventOps.eventId, unique))
    .orderBy(asc(eventOps.seq))
    .for('update');
}

export class Outbox {
  readonly #tx: Transaction;
  readonly #ctx: OutboxContext;
  /** Ops per event (locked by `load`), in seq order. */
  readonly #ops = new Map<Id<'cev'>, OpRow[]>();
  /** Earliest due time of an op staged here. */
  #due: Date | null = null;

  constructor(tx: Transaction, ctx: OutboxContext) {
    this.#tx = tx;
    this.#ctx = ctx;
  }

  get context(): OutboxContext {
    return this.#ctx;
  }

  /** Locks and remembers the ops of these events (after their rows, per the lock order). */
  async load(eventIds: readonly Id<'cev'>[]): Promise<void> {
    const missing = eventIds.filter((id) => !this.#ops.has(id));
    for (const id of missing) this.#ops.set(id, []);
    for (const op of await lockOps(this.#tx, missing)) this.#ops.get(op.eventId)!.push(op);
  }

  ops(eventId: Id<'cev'>): OpRow[] {
    return this.#ops.get(eventId) ?? [];
  }

  /** The event's last op when it is still queued (the one a new intent may coalesce into). */
  lastQueued(eventId: Id<'cev'>): OpRow | undefined {
    const last = this.ops(eventId).at(-1);
    return last?.state === 'queued' ? last : undefined;
  }

  hasInFlight(eventId: Id<'cev'>): boolean {
    return this.ops(eventId).some((op) => op.state === 'in_flight');
  }

  async #nextSeq(): Promise<number> {
    const [row] = await this.#tx
      .update(accountStates)
      .set({ lastOpSeq: sql`${accountStates.lastOpSeq} + 1`, updatedAt: sql`now()` })
      .where(eq(accountStates.mailboxId, this.#ctx.mailboxId))
      .returning({ seq: accountStates.lastOpSeq });
    return row!.seq;
  }

  /** Due time of a new op, or of a queued op `coalescing` a new intent (postponed at most so far). */
  #dueAt(emails: boolean, coalescing?: OpRow): Date {
    let due = new Date(this.#ctx.now.getTime() + (emails ? MEETING_DUE_MS : DUE_MS));
    if (coalescing) {
      // Continuous edits never starve the op: it goes at most MAX_POSTPONE_MS after its first.
      const cap = coalescing.createdAt.getTime() + MAX_POSTPONE_MS;
      if (due.getTime() > cap) due = new Date(Math.max(cap, coalescing.dueAt.getTime()));
    }
    if (!this.#due || due < this.#due) this.#due = due;
    return due;
  }

  /** Appends an op. */
  async insert(input: {
    eventId: Id<'cev'>;
    kind: OpKind;
    fields: CalendarEventField[];
    payload: OpPayload;
    base: OpBase;
    providerEventId?: string | null;
    instanceKey?: string | null;
    scope?: OpRow['scope'];
    sendUpdates?: SendUpdates | null;
    emails: boolean;
    calendarId?: Id<'cal'>;
  }): Promise<StagedOp> {
    const dueAt = this.#dueAt(input.emails);
    const [op] = await this.#tx
      .insert(eventOps)
      .values(
        organizationScope(this.#ctx.organizationId).values({
          id: newId('ceo'),
          mailboxId: this.#ctx.mailboxId,
          calendarId: input.calendarId ?? this.#ctx.calendar.id,
          eventId: input.eventId,
          providerEventId: input.providerEventId ?? null,
          seq: await this.#nextSeq(),
          commandId: this.#ctx.commandId,
          commandAt: this.#ctx.now,
          kind: input.kind,
          instanceKey: input.instanceKey ?? null,
          scope: input.scope ?? null,
          fields: input.fields,
          payload: input.payload as Record<string, unknown>,
          base: input.base as Record<string, unknown>,
          sendUpdates: input.sendUpdates ?? null,
          dueAt,
        }),
      )
      .returning();
    if (!this.#ops.has(input.eventId)) this.#ops.set(input.eventId, []);
    this.#ops.get(input.eventId)!.push(op!);
    return {
      op: op!,
      dueInSeconds: Math.round((dueAt.getTime() - this.#ctx.now.getTime()) / 1000),
    };
  }

  /** Rewrites a queued op (coalescing); drops it when it has nothing left to do. */
  async #rewrite(op: OpRow, change: Partial<OpRow>, emails: boolean): Promise<StagedOp> {
    const fields = change.fields ?? op.fields;
    const payload = (change.payload ?? op.payload) as OpPayload;
    const empty =
      fields.length === 0 && op.kind !== 'create' && op.kind !== 'respond' && !payload.split;
    if (empty) {
      await this.drop(op);
      return { op: null, dueInSeconds: 0 };
    }
    const dueAt = this.#dueAt(emails, op);
    const [updated] = await this.#tx
      .update(eventOps)
      .set({ ...change, dueAt, updatedAt: sql`now()` })
      .where(eq(eventOps.id, op.id))
      .returning();
    const list = this.ops(op.eventId);
    list[list.findIndex((o) => o.id === op.id)] = updated!;
    return {
      op: updated!,
      dueInSeconds: Math.round((dueAt.getTime() - this.#ctx.now.getTime()) / 1000),
    };
  }

  /** Deletes a queued op. */
  async drop(op: OpRow): Promise<void> {
    await this.#tx.delete(eventOps).where(eq(eventOps.id, op.id));
    const list = this.ops(op.eventId);
    const index = list.findIndex((o) => o.id === op.id);
    if (index >= 0) list.splice(index, 1);
  }

  /**
   * Stages field changes of one event row (an update, or changes into a queued create): applies
   * them locally and queues or coalesces the op. `values` holds only fields that change.
   */
  async stageFields(
    row: EventRow,
    values: FieldMap,
    options: {
      sendUpdates: SendUpdates | null;
      emails: boolean;
      instanceKey?: string | null;
      scope?: OpRow['scope'];
      target?: OccurrenceTarget;
      graph?: boolean;
    },
  ): Promise<StagedOp> {
    const fields = Object.keys(values) as CalendarEventField[];
    if (fields.length === 0) return { op: null, dueInSeconds: 0 };
    let staged: StagedOp;
    const last = this.lastQueued(row.id);
    if (last?.kind === 'create') {
      const payload = payloadOf(last);
      staged = await this.#rewrite(
        last,
        {
          fields: [...new Set([...last.fields, ...fields])],
          payload: { ...payload, values: { ...payload.values, ...values } },
          sendUpdates: options.sendUpdates ?? last.sendUpdates,
        },
        options.emails,
      );
    } else if (last?.kind === 'update') {
      const payload = payloadOf(last);
      const base = baseOf(last);
      const targets: FieldMap = { ...payload.values };
      const bases: FieldMap = { ...base.values };
      const kept = new Set(last.fields);
      for (const field of fields) {
        const value = values[field];
        if (kept.has(field)) {
          if (equalValue(field, value, bases[field], { graph: options.graph ?? false })) {
            kept.delete(field);
            delete targets[field];
            delete bases[field];
          } else {
            (targets as Record<string, unknown>)[field] = value;
          }
        } else {
          kept.add(field);
          (targets as Record<string, unknown>)[field] = value;
          (bases as Record<string, unknown>)[field] = valueOf(row, field);
        }
      }
      staged = await this.#rewrite(
        last,
        {
          fields: [...kept],
          payload: { ...payload, values: targets },
          base: { ...base, values: bases },
          sendUpdates: options.sendUpdates ?? last.sendUpdates,
        },
        options.emails,
      );
    } else {
      staged = await this.insert({
        eventId: row.id,
        kind: 'update',
        fields,
        payload: { values, ...(options.target ? { target: options.target } : {}) },
        base: { values: Object.fromEntries(fields.map((f) => [f, valueOf(row, f)])) },
        providerEventId: row.providerEventId,
        instanceKey: options.instanceKey ?? null,
        scope: options.scope ?? 'all',
        sendUpdates: options.sendUpdates,
        emails: options.emails,
      });
    }
    await this.applyLocal(row, values);
    return staged;
  }

  /** Stages the user's response (self attendee), coalescing into a queued respond. */
  async stageResponse(
    row: EventRow,
    response: EventResponse,
    options: {
      comment?: string;
      sendResponse: boolean;
      emails: boolean;
      instanceKey?: string | null;
      scope?: OpRow['scope'];
      target?: OccurrenceTarget;
    },
  ): Promise<StagedOp> {
    const last = this.lastQueued(row.id);
    let staged: StagedOp;
    if (last?.kind === 'respond') {
      const base = baseOf(last).values?.response ?? null;
      if (response === base && options.comment === undefined) {
        await this.drop(last);
        staged = { op: null, dueInSeconds: 0 };
      } else {
        staged = await this.#rewrite(
          last,
          {
            payload: {
              ...payloadOf(last),
              values: { response },
              sendResponse: options.sendResponse,
              ...(options.comment !== undefined ? { comment: options.comment } : {}),
            },
          },
          options.emails,
        );
      }
    } else {
      const previous = (row.providerState as { lastSendResponse?: boolean }).lastSendResponse;
      staged = await this.insert({
        eventId: row.id,
        kind: 'respond',
        fields: ['response'],
        payload: {
          values: { response },
          sendResponse: options.sendResponse,
          ...(options.comment !== undefined ? { comment: options.comment } : {}),
          ...(options.target ? { target: options.target } : {}),
          ...(previous !== undefined ? { previousSendResponse: previous } : {}),
        },
        base: { values: { response: row.selfResponse } },
        providerEventId: row.providerEventId,
        instanceKey: options.instanceKey ?? null,
        scope: options.scope ?? 'all',
        emails: options.emails,
      });
    }
    await this.applyLocal(row, { response });
    return staged;
  }

  /** Writes field values to a row (columns, revision, pending fields) and records the change. */
  async applyLocal(row: EventRow, values: FieldMap): Promise<EventRow> {
    const columns = columnsFor(row, values);
    await this.#tx
      .update(events)
      .set({ ...columns, revision: sql`${events.revision} + 1`, updatedAt: sql`now()` })
      .where(eq(events.id, row.id));
    return this.refresh(row.id);
  }

  /** Recomputes a row's pending fields from its ops and records its change. */
  async refresh(eventId: Id<'cev'>): Promise<EventRow> {
    await recomputePendingFields(this.#tx, [eventId]);
    const [updated] = await this.#tx.select().from(events).where(eq(events.id, eventId));
    pushUpsert(this.#ctx.changes, updated!, this.#ctx.calendar);
    return updated!;
  }

  /**
   * Deletes rows locally for a delete or remove, keeping them and the dropped queued ops of
   * those rows for a restore. Returns the restore record.
   */
  async removeRows(rows: readonly EventRow[]): Promise<NonNullable<OpBase['restore']>> {
    const restore: NonNullable<OpBase['restore']> = { rows: [], ops: [] };
    for (const row of rows) {
      for (const op of [...this.ops(row.id)]) {
        if (op.state !== 'queued') continue;
        restore.ops.push(snapshot(op));
        await this.drop(op);
      }
      restore.rows.push(snapshot(row));
    }
    if (rows.length > 0) {
      await this.#tx.delete(events).where(
        inArray(
          events.id,
          rows.map((row) => row.id),
        ),
      );
      for (const row of rows) pushDelete(this.#ctx.changes, row);
    }
    return restore;
  }

  /** Ensures the write-back job runs when the earliest staged op is due. */
  async schedule(): Promise<void> {
    if (!this.#due) return;
    await ensureKeyedJobTx(
      this.#tx,
      CALENDAR_JOBS.writeback,
      { field: 'mailboxId', value: this.#ctx.mailboxId },
      this.#ctx.organizationId,
      { runAt: this.#due, besideRunning: true },
    );
  }
}

export function pushUpsert(changes: ChangeBuffer, row: EventRow, calendar: CalendarRow): void {
  changes.push({
    scopeType: 'mailbox',
    scopeId: row.mailboxId,
    entity: ENTITY.calendarEvent,
    entityId: row.id,
    op: 'upsert',
    revision: row.revision,
    data: toCalendarEvent(row, calendar),
  });
}

/**
 * Puts back rows and ops a delete removed (undo inside the delay, or a refused delete). Rows
 * come back with a higher revision; ops with their own ids and sequence numbers.
 */
export async function restoreRows(
  tx: Transaction,
  restore: NonNullable<OpBase['restore']>,
  calendar: CalendarRow,
  changes: ChangeBuffer,
): Promise<void> {
  const rows = restore.rows.map((value) => revive<EventRow>(value));
  if (rows.length > 0) {
    // A row a delete turned into a cancelled occurrence (Google) is replaced by its old self.
    await tx.delete(events).where(
      inArray(
        events.id,
        rows.map((row) => row.id),
      ),
    );
    const inserted = await tx
      .insert(events)
      .values(rows.map((row) => ({ ...row, pendingFields: [], revision: row.revision + 2 })))
      .onConflictDoNothing()
      .returning();
    for (const row of inserted) pushUpsert(changes, row, calendar);
  }
  const ops = restore.ops.map((value) => revive<OpRow>(value));
  if (ops.length > 0) {
    await tx
      .insert(eventOps)
      .values(ops.map((op) => ({ ...op, state: 'queued' as const, leaseToken: null })))
      .onConflictDoNothing();
  }
  const ids = rows.map((row) => row.id);
  if (ids.length > 0) {
    await recomputePendingFields(tx, ids);
    const current = await tx.select().from(events).where(inArray(events.id, ids));
    for (const row of current) pushUpsert(changes, row, calendar);
  }
}

/** Calendar changes not yet at the provider (the desktop quit guard's count). */
export async function pendingOpCount(
  db: Executor,
  ctx: { organizationId: ScopeOrganizationId; userId: Id<'usr'> },
): Promise<number> {
  const result: unknown = await db.execute(sql`
    select count(*)::int as n from ${eventOps} o
    join mail.mailboxes m on m.id = o.mailbox_id
    where o.organization_id = ${ctx.organizationId} and m.owner_user_id = ${ctx.userId}`);
  return Number((result as { rows: Array<{ n: number }> }).rows[0]?.n ?? 0);
}
