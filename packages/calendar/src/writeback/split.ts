// SPDX-License-Identifier: AGPL-3.0-only

// The "this and following" saga (`split` ops), in two persisted steps:
//
// Step 1 creates the new series from the split point (idempotent like any create: Google's
// chosen id, Graph's `CoPhraseEventId` search) and carries the old series' later changes onto it:
// each carried exception is found on the new series by its original start, linked to its
// placeholder row first, and patched only where it still differs (read before replay); on Graph
// the cancelled occurrences are deleted. `step = 1` is committed under the lease afterwards.
// Step 2 truncates the old series (`UNTIL`, Graph `range.endDate`), which drops its post-split
// exceptions at the provider; it re-reads and re-sends on a stale etag.
//
// A crash anywhere repeats the current step, which changes nothing twice: between the steps
// both series exist briefly (duplicates show), but no occurrence or exception is lost. A
// permanent refusal deletes the new series (for a meeting that emails its attendees a
// cancellation, which the failure notice covers) and reverts locally; the compensation is
// persisted first, so a retry finishes it instead of redoing the split.
import type { EventTime } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import type { Id } from '@cophrase/ids';
import type { ChangeBuffer } from '@cophrase/mail';
import { ProviderError } from '@cophrase/mail-providers';
import type {
  GraphPatternedRecurrence,
  ProviderEvent,
  ProviderEventTime,
} from '@cophrase/mail-providers/calendar';
import { eq, inArray, or, sql } from 'drizzle-orm';
import type { CalendarRow, EventRow } from '../entities.ts';
import { providerValues, pushDelete } from '../reconcile.ts';
import { eventOps, events } from '../schema.ts';
import { recomputePendingFields } from '../sync/account.ts';
import { truncateGraphRecurrence } from '../time/index.ts';
import {
  adapterPattern,
  columnsFor,
  differingFields,
  providerPatch,
  type FieldMap,
} from './fields.ts';
import type { OpRun, Outcome } from './job.ts';
import { classify, fillOpTargets, providerInput } from './job.ts';
import {
  baseOf,
  lockEvents,
  payloadOf,
  pushUpsert,
  restoreRows,
  type OpRow,
  type SplitPlan,
} from './outbox.ts';

function providerTime(time: EventTime): ProviderEventTime {
  return 'date' in time ? { date: time.date } : { instant: time.instant, zone: time.timeZone };
}

interface SplitState extends SplitPlan {
  /** Set once a permanent refusal started undoing the new series. */
  compensating?: { code: string };
}

async function savePlan(run: OpRun, plan: SplitState, step?: number): Promise<void> {
  const { op } = run.claimed;
  await run.tx(async (tx) => {
    const [current] = await tx
      .select({ payload: eventOps.payload })
      .from(eventOps)
      .where(eq(eventOps.id, op.id));
    await tx
      .update(eventOps)
      .set({
        payload: { ...(current?.payload ?? op.payload), split: plan },
        ...(step !== undefined ? { step } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(eventOps.id, op.id));
  });
  (op.payload as { split?: SplitState }).split = plan;
  if (step !== undefined) op.step = step;
}

/** Deletes the new series at the provider (if it exists), then answers the refusal. */
async function compensate(run: OpRun, plan: SplitState, code: string): Promise<Outcome> {
  if (!plan.compensating) await savePlan(run, { ...plan, compensating: { code } });
  const { op } = run.claimed;
  const providerId =
    plan.newProviderEventId ??
    (
      await run.call((adapter) =>
        adapter.findByClientId(run.calendar.providerCalendarId, plan.newEventId),
      )
    )?.providerId;
  if (providerId) {
    await run.call((adapter) =>
      adapter.delete(run.refOf(providerId), { sendUpdates: op.sendUpdates ?? 'none' }),
    );
  }
  return { status: 'fail', code: plan.compensating?.code ?? code };
}

export async function runSplit(run: OpRun): Promise<Outcome> {
  const { op } = run.claimed;
  const payload = payloadOf(op);
  let plan = payload.split as SplitState;
  if (plan.compensating) return compensate(run, plan, plan.compensating.code);
  const graph = run.mailbox.provider === 'microsoft';
  let outcome: Outcome;
  try {
    if (op.step === 0) plan = await stepOne(run, plan);
    outcome = await stepTwo(run, plan, graph);
  } catch (error) {
    const classified = classify(error);
    // A 404 thrown mid-saga (the calendar went) is a refusal too: compensate.
    if (classified?.status === 'gone') outcome = { status: 'fail', code: 'not_found' };
    else if (classified?.status === 'fail') outcome = classified;
    else throw error;
  }
  // Every refusal, thrown or answered, takes the new series away again.
  return outcome.status === 'fail' ? compensate(run, plan, outcome.code) : outcome;
}

async function stepOne(run: OpRun, plan: SplitState): Promise<SplitState> {
  const { op } = run.claimed;
  const payload = payloadOf(op);
  const sendUpdates = op.sendUpdates ?? 'none';
  const inserted = await run.call((adapter) =>
    adapter.insert(run.calendar.providerCalendarId, providerInput(plan.values), {
      clientId: plan.newEventId,
      ...(plan.newProviderEventId ? { providerEventId: plan.newProviderEventId } : {}),
      sendUpdates,
      ...(payload.conference ? { conference: payload.conference } : {}),
      conferenceRequestId: op.id,
    }),
  );
  const master = inserted.event;
  await run.tx(
    async (tx, changes) => {
      // A change queued on the new series meanwhile (even a delete of it) targets it now.
      await fillOpTargets(tx, plan.newEventId, master.providerId);
      await run.settleRow(tx, changes, plan.newEventId, master);
    },
    [plan.newEventId],
  );
  const masterRef = run.refOf(master.providerId);
  for (const carried of plan.carried) {
    const instance = await run.call((adapter) =>
      adapter.resolveInstance(masterRef, providerTime(carried.originalStart)),
    );
    if (!instance) {
      if (carried.placeholderId) await dropPlaceholder(run, carried.placeholderId);
      continue;
    }
    if (carried.placeholderId) {
      const placeholderId = carried.placeholderId;
      await run.tx(
        (tx, changes) => run.link(tx, changes, placeholderId, instance.providerId),
        [placeholderId],
      );
    }
    const fields = Object.keys(carried.values) as (keyof FieldMap)[];
    const differing = differingFields(fields, carried.values, providerValues(instance), {
      graph: run.mailbox.provider === 'microsoft',
    });
    if (differing.length === 0) continue;
    const values = Object.fromEntries(differing.map((f) => [f, carried.values[f]])) as FieldMap;
    const patched = await run.call((adapter) =>
      adapter.patch(
        run.refOf(instance.providerId),
        providerPatch(values, { start: carried.originalStart }),
        {
          sendUpdates,
        },
      ),
    );
    if (patched.status === 'ok' && carried.placeholderId) {
      const placeholderId = carried.placeholderId;
      await run.tx(
        async (tx, changes) => {
          // The placeholder, or the row that adopted it when linking.
          const [row] = await tx
            .select({ id: events.id })
            .from(events)
            .where(
              sql`${events.calendarId} = ${run.calendar.id} and ${events.providerEventId} = ${patched.event.providerId}`,
            );
          await run.settleRow(tx, changes, row?.id ?? placeholderId, patched.event);
        },
        [placeholderId],
      );
    }
  }
  for (const time of plan.cancelledOnNew) {
    const instance = await run.call((adapter) =>
      adapter.resolveInstance(masterRef, providerTime(time)),
    );
    if (!instance) continue;
    await run.call((adapter) =>
      adapter.delete(run.refOf(instance.providerId), { sendUpdates: 'none' }),
    );
  }
  const next: SplitState = { ...plan, newProviderEventId: master.providerId };
  await savePlan(run, next, 1);
  return next;
}

async function dropPlaceholder(run: OpRun, placeholderId: Id<'cev'>): Promise<void> {
  await run.tx(
    async (tx, changes) => {
      const [row] = await tx.select().from(events).where(eq(events.id, placeholderId));
      if (!row || row.providerEventId !== null) return;
      await tx.delete(events).where(eq(events.id, row.id));
      pushDelete(changes, row);
    },
    [placeholderId],
  );
}

async function stepTwo(run: OpRun, plan: SplitState, graph: boolean): Promise<Outcome> {
  const { op, recovering } = run.claimed;
  const [master] = await run.db.select().from(events).where(eq(events.id, op.eventId));
  const providerId = master?.providerEventId ?? op.providerEventId;
  if (!providerId) return { status: 'done', event: null };
  const ref = run.refOf(providerId);
  const state = (master?.providerState ?? {}) as { graphRecurrence?: unknown };
  const graphRecurrence: GraphPatternedRecurrence | null =
    graph && state.graphRecurrence
      ? adapterPattern(
          truncateGraphRecurrence(state.graphRecurrence as never, plan.lastDateBeforeSplit),
        )
      : null;
  if (graph && !graphRecurrence) return { status: 'fail', code: 'series_not_editable' };
  const truncated: FieldMap = { recurrence: plan.truncated };
  const start = master
    ? master.startDate !== null
      ? ({ date: master.startDate } as EventTime)
      : ({ instant: master.startAt!.toISOString(), timeZone: master.timeZone } as EventTime)
    : ({ date: '1970-01-01' } as EventTime);
  let current: ProviderEvent | null = null;
  let etag: string | null = master?.etag ?? null;
  if (recovering || !etag) {
    current = await run.call((adapter) => adapter.getEvent(ref));
    if (!current) return { status: 'done', event: null };
  }
  for (let round = 0; round < 4; round += 1) {
    if (current) {
      const differs = differingFields(['recurrence'], truncated, providerValues(current), {
        graph,
      });
      if (differs.length === 0) return { status: 'done', event: current };
      // The stale rule: the old series' rule changed elsewhere since the split was planned and
      // the command is older than 10 minutes: the provider wins and the split is undone.
      const base: FieldMap = { recurrence: baseOf(op).values?.recurrence ?? null };
      const changedElsewhere =
        differingFields(['recurrence'], base, providerValues(current), { graph }).length > 0;
      if (changedElsewhere && run.claimed.ageMs >= run.staleAfterMs) {
        return { status: 'fail', code: 'conflict' };
      }
      etag = current.etag;
    }
    const outcome = await run.call((adapter) =>
      adapter.patch(ref, providerPatch(truncated, { start, graphRecurrence }), {
        ...(etag ? { ifMatch: etag } : {}),
        sendUpdates: op.sendUpdates ?? 'none',
      }),
    );
    if (outcome.status === 'ok') return { status: 'done', event: outcome.event };
    // The old series was deleted meanwhile: nothing left to truncate.
    if (outcome.status === 'gone') return { status: 'done', event: null };
    current = await run.call((adapter) => adapter.getEvent(ref));
    if (!current) return { status: 'done', event: null };
  }
  throw new ProviderError('provider', 'calendar split: the old series kept changing');
}

/**
 * Undoes a split's local changes (undo while queued, or a refusal): the new series' rows go
 * (also any sync stored for it), the rows the split removed come back, and the old series gets
 * its recurrence back.
 */
export async function revertSplit(
  tx: Transaction,
  changes: ChangeBuffer,
  op: OpRow,
  master: EventRow,
  calendar: CalendarRow,
): Promise<void> {
  const plan = payloadOf(op).split!;
  const created = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      or(
        inArray(events.id, [
          plan.newEventId,
          ...plan.carried.map((c) => c.placeholderId).filter((id): id is Id<'cev'> => id !== null),
        ]),
        plan.newProviderEventId
          ? sql`${events.calendarId} = ${calendar.id} and ${events.providerSeriesId} = ${plan.newProviderEventId}`
          : undefined,
      ),
    );
  const rows = await lockEvents(
    tx,
    created.map((row) => row.id),
  );
  if (rows.length > 0) {
    await tx.delete(eventOps).where(
      inArray(
        eventOps.eventId,
        rows.map((r) => r.id),
      ),
    );
    await tx.delete(events).where(
      inArray(
        events.id,
        rows.map((r) => r.id),
      ),
    );
    for (const row of rows) pushDelete(changes, row);
  }
  const base = baseOf(op);
  if (base.restore) await restoreRows(tx, base.restore, calendar, changes);
  await tx
    .update(events)
    .set({
      ...columnsFor(master, { recurrence: base.values?.recurrence ?? null }),
      revision: sql`${events.revision} + 1`,
      updatedAt: sql`now()`,
    })
    .where(eq(events.id, master.id));
  await recomputePendingFields(tx, [master.id]);
  const [updated] = await tx.select().from(events).where(eq(events.id, master.id));
  if (updated) pushUpsert(changes, updated, calendar);
}
