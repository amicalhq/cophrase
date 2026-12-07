// SPDX-License-Identifier: AGPL-3.0-only

// "This and following" at command time: plans the series split (time/split.ts), applies it
// locally and queues the two-step `split` op the write-back job runs (writeback/split.ts).
//
// Locally, at once: the old series is truncated (its `recurrence` is pending under the op), its
// rows at and after the split point go (kept in the op's `base.restore`), and the new series
// appears with the edit applied: a master with the new recurrence and, on Google, placeholder
// rows for the exceptions carried over (linked to the provider's instances in step 1). Graph
// stores occurrences only from sync, so the new series' occurrences appear once step 1 stored
// them (or the next sync).
import type { EventTime } from '@cophrase/contracts';
import type { Transaction } from '@cophrase/db';
import { newId } from '@cophrase/ids';
import type { CalendarRow, EventRow } from '../entities.ts';
import { endOf, originalStartOf, startOf } from '../entities.ts';
import { events } from '../schema.ts';
import { splitSeries, type EventTimeLike } from '../time/index.ts';
import { columnsFor, graphPatternOf, valuesOf, type FieldMap } from '../writeback/fields.ts';
import {
  isMeeting,
  emailsAttendees,
  type Outbox,
  type SplitPlan,
  type StagedOp,
} from '../writeback/outbox.ts';
import { refuse } from './context.ts';
import { ownProviderEventId, type CalendarMailboxProvider } from '../sync/providers.ts';

const SERIES_FIELDS = [
  'summary',
  'location',
  'description',
  'attendees',
  'reminders',
  'visibility',
  'transparency',
] as const;

function toEventTime(time: EventTimeLike, zone: string | null): EventTime {
  if ('date' in time) return { date: time.date };
  const instant =
    time.instant instanceof Date
      ? time.instant.toISOString()
      : new Date(time.instant).toISOString();
  return { instant, timeZone: time.timeZone ?? zone };
}

/** The time `length` after `start`, in its kind (the new series' end). */
function after(start: EventTime, length: number): EventTime {
  if ('date' in start) {
    const date = new Date(Date.parse(`${start.date}T00:00:00Z`) + length)
      .toISOString()
      .slice(0, 10);
    return { date };
  }
  return {
    instant: new Date(Date.parse(start.instant) + length).toISOString(),
    timeZone: start.timeZone,
  };
}

function lengthOf(start: EventTime, end: EventTime): number {
  const ms = (t: EventTime) =>
    'date' in t ? Date.parse(`${t.date}T00:00:00Z`) : Date.parse(t.instant);
  return ms(end) - ms(start);
}

function keyOf(time: EventTime | null): string | null {
  if (!time) return null;
  return 'date' in time ? time.date : new Date(time.instant).toISOString();
}

export interface SplitStaged {
  /** The edit turned out to cover the whole series (split at the first occurrence). */
  whole: boolean;
  staged: StagedOp;
  newEventId: EventRow['id'] | null;
  newInstanceKey: string | null;
}

/**
 * Plans and stages a split of `master` at `originalStart`. `members` are the series' rows
 * (locked). Returns `whole: true` (and stages nothing) when the split is at the first remaining
 * occurrence: the caller edits the whole series instead.
 */
export async function stageSplit(
  tx: Transaction,
  outbox: Outbox,
  input: {
    master: EventRow;
    members: EventRow[];
    calendar: CalendarRow;
    provider: CalendarMailboxProvider;
    originalStart: EventTime;
    values: FieldMap;
    sendUpdates: 'all' | 'none' | null;
    instanceKey: string;
  },
): Promise<SplitStaged> {
  const { master, members, provider } = input;
  if (!master.recurrence || master.recurrence.length === 0) {
    refuse('bad_request', 'series_not_editable', 'The series cannot be edited here');
  }
  const graph = provider === 'microsoft';
  // Graph truncates the old series from its own pattern (fetched with the master by sync).
  if (graph && !(master.providerState as { graphRecurrence?: unknown }).graphRecurrence) {
    refuse('bad_request', 'series_not_editable', 'The series is not available here yet');
  }
  const exceptions = members
    .filter((row) => row.kind === 'exception' && originalStartOf(row))
    .map((row) => ({ originalStart: originalStartOf(row)!, value: row }));
  const cancelled: EventTimeLike[] = members
    .filter((row) => row.kind === 'cancelled' && originalStartOf(row))
    .map((row) => originalStartOf(row)!);
  if (graph) {
    const state = master.providerState as { cancelledOccurrences?: EventTimeLike[] };
    for (const time of state.cancelledOccurrences ?? []) cancelled.push(time);
  }
  const newRules = input.values.recurrence ?? undefined;
  const result = splitSeries({
    start: startOf(master),
    end: endOf(master),
    recurrence: master.recurrence,
    splitAt: input.originalStart,
    ...(input.values.start ? { newStart: input.values.start } : {}),
    ...(newRules ? { newRules } : {}),
    exceptions,
    cancelled,
  });
  if (result.kind === 'all') {
    return {
      whole: true,
      staged: { op: null, dueInSeconds: 0 },
      newEventId: null,
      newInstanceKey: null,
    };
  }
  if (result.kind === 'error') {
    if (result.reason === 'rule_needs_rewrite') {
      refuse('bad_request', 'rule_needs_rewrite', 'The repeat rule must be edited for this change');
    }
    if (result.reason === 'invalid_recurrence') {
      refuse('bad_request', 'invalid_recurrence', 'The repeat rule is not valid');
    }
    refuse('bad_request', 'series_not_editable', 'The series cannot be split here');
  }

  const zone = master.timeZone;
  const newStart = toEventTime(result.newSeriesStart, zone);
  const length =
    input.values.start && input.values.end
      ? lengthOf(input.values.start, input.values.end)
      : lengthOf(startOf(master), endOf(master));
  const newEnd = after(newStart, length);
  const newRecurrence = [...result.newRecurrence];
  if (graph && !graphPatternOf(newRecurrence, newStart)) {
    refuse('bad_request', 'invalid_recurrence', 'Outlook cannot repeat the new series this way');
  }
  const seriesValues: FieldMap = {
    ...valuesOf(master, SERIES_FIELDS),
    ...Object.fromEntries(
      Object.entries(input.values).filter(
        ([field]) => !['start', 'end', 'recurrence'].includes(field),
      ),
    ),
    start: newStart,
    end: newEnd,
    recurrence: newRecurrence,
  };
  const newEventId = newId('cev');
  const newProviderEventId = ownProviderEventId(provider, newEventId);
  const conference =
    master.conference?.provider === 'meet' &&
    !graph &&
    input.calendar.conferenceTypes.includes('meet')
      ? ('meet' as const)
      : master.conference?.provider === 'teams' &&
          graph &&
          input.calendar.conferenceTypes.includes('teams')
        ? ('teams' as const)
        : null;

  // Old rows at and after the split point go: Google's dropped exceptions and cancellations,
  // Graph's stored occurrences of the old series after it.
  const splitKey = keyOf(input.originalStart)!;
  const splitMs =
    'date' in input.originalStart
      ? Date.parse(`${input.originalStart.date}T00:00:00Z`)
      : Date.parse(input.originalStart.instant);
  const atOrAfter = (row: EventRow) => {
    const original = originalStartOf(row);
    if (!original) return false;
    const ms =
      'date' in original ? Date.parse(`${original.date}T00:00:00Z`) : Date.parse(original.instant);
    return ms >= splitMs || keyOf(original) === splitKey;
  };
  const dropped = members.filter(atOrAfter);
  await outbox.load([master.id, ...dropped.map((row) => row.id)]);
  const restore = await outbox.removeRows(dropped);

  // The new series, locally.
  const template = master;
  const masterColumns = columnsFor({ ...template, kind: 'master' }, seriesValues);
  const [created] = await tx
    .insert(events)
    .values({
      ...template,
      ...masterColumns,
      id: newEventId,
      kind: 'master',
      providerEventId: newProviderEventId,
      clientId: newEventId,
      transactionId: graph ? newEventId : null,
      icalUid: null,
      etag: null,
      providerUpdatedAt: null,
      conference: conference ? { provider: conference, joinUrl: null, pending: true } : null,
      pendingFields: [],
      providerState: {},
      syncRound: 0,
      revision: 1,
      createdAt: undefined,
      updatedAt: undefined,
    } as typeof events.$inferInsert)
    .returning();
  const carried: SplitPlan['carried'] = [];
  for (const item of result.carried) {
    const old = item.value;
    const originalStart = toEventTime(item.originalStart, zone);
    const values: FieldMap = valuesOf(old, [...SERIES_FIELDS, 'start', 'end'] as const);
    let placeholderId: EventRow['id'] | null = null;
    if (!graph) {
      const [placeholder] = await tx
        .insert(events)
        .values({
          ...old,
          id: newId('cev'),
          providerEventId: null,
          providerSeriesId: newProviderEventId,
          recurringEventId: newEventId,
          originalStartAt: 'date' in originalStart ? null : new Date(originalStart.instant),
          originalStartDate: 'date' in originalStart ? originalStart.date : null,
          clientId: null,
          transactionId: null,
          etag: null,
          providerUpdatedAt: null,
          pendingFields: [],
          providerState: {},
          syncRound: 0,
          revision: 1,
          createdAt: undefined,
          updatedAt: undefined,
        } as typeof events.$inferInsert)
        .returning();
      placeholderId = placeholder!.id;
      await outbox.refresh(placeholder!.id);
    }
    carried.push({ originalStart, values, placeholderId });
  }
  await outbox.refresh(created!.id);

  const plan: SplitPlan = {
    newEventId,
    newProviderEventId,
    values: seriesValues,
    carried,
    cancelledOnNew: graph ? result.cancelledOnNewSeries.map((time) => toEventTime(time, zone)) : [],
    truncated: [...result.truncatedRecurrence],
    lastDateBeforeSplit: result.lastDateBeforeSplit,
  };
  const meeting = isMeeting(master);
  const staged = await outbox.insert({
    eventId: master.id,
    kind: 'split',
    fields: ['recurrence'],
    payload: { split: plan, ...(conference ? { conference } : {}) },
    base: { values: { recurrence: master.recurrence }, restore },
    providerEventId: master.providerEventId,
    instanceKey: input.instanceKey,
    scope: 'following',
    sendUpdates: input.sendUpdates,
    emails: emailsAttendees(provider, meeting, input.sendUpdates),
  });
  await outbox.applyLocal(master, { recurrence: plan.truncated });
  return {
    whole: false,
    staged,
    newEventId,
    newInstanceKey: `${newEventId}:${keyOf(newStart)}`,
  };
}
