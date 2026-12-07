// SPDX-License-Identifier: AGPL-3.0-only

// Command input (`CalendarEventFields`, `CalendarEventPatch`) as write-back field values.
import type {
  CalendarEventFields,
  CalendarEventPatch,
  EventAttendee,
  EventTime,
} from '@cophrase/contracts';
import type { EventRow } from '../entities.ts';
import { differingFields, type FieldMap } from '../writeback/fields.ts';
import { refuse } from './context.ts';

type AttendeeInput = NonNullable<CalendarEventFields['attendees']>[number];

/** Attendee inputs as stored attendees: existing entries keep their answers; self is kept. */
export function attendeesFrom(
  input: readonly AttendeeInput[],
  current: readonly EventAttendee[],
  selfAddress: string,
): EventAttendee[] {
  const byEmail = new Map(current.map((a) => [a.email.toLowerCase(), a]));
  const self = selfAddress.toLowerCase();
  const out: EventAttendee[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    const email = entry.email.trim();
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const existing = byEmail.get(key);
    out.push({
      email,
      name: entry.name ?? existing?.name ?? null,
      self: existing?.self ?? key === self,
      response: existing?.response ?? 'needsAction',
      optional: entry.optional ?? false,
      organizer: existing?.organizer ?? false,
      resource: existing?.resource ?? false,
      comment: existing?.comment ?? null,
    });
  }
  // The user's own entry (the organizer's, usually) stays unless they listed it differently.
  for (const entry of current) {
    if (entry.self && !seen.has(entry.email.toLowerCase())) out.push({ ...entry });
  }
  return out;
}

/** A patch as field values (only the fields it names). */
export function patchValues(
  patch: CalendarEventPatch,
  row: EventRow,
  selfAddress: string,
): FieldMap {
  const values: FieldMap = {};
  if (patch.summary !== undefined) values.summary = patch.summary;
  if (patch.location !== undefined) values.location = patch.location || null;
  if (patch.description !== undefined) {
    values.description = patch.description ? { content: patch.description, type: 'text' } : null;
  }
  if (patch.start !== undefined) values.start = patch.start;
  if (patch.end !== undefined) values.end = patch.end;
  if (patch.recurrence !== undefined) {
    values.recurrence = patch.recurrence && patch.recurrence.length > 0 ? patch.recurrence : null;
  }
  if (patch.attendees !== undefined) {
    values.attendees = attendeesFrom(patch.attendees, row.attendees, selfAddress);
  }
  if (patch.reminders !== undefined) values.reminders = patch.reminders;
  if (patch.visibility !== undefined) values.visibility = patch.visibility;
  if (patch.transparency !== undefined) values.transparency = patch.transparency;
  checkTimes(values.start ?? startOf(row), values.end ?? endOf(row));
  return values;
}

/** Only the fields whose value changes. */
export function changedValues(values: FieldMap, row: EventRow, graph: boolean): FieldMap {
  const fields = Object.keys(values) as (keyof FieldMap)[];
  const changed = differingFields(fields, values, row, { graph });
  return Object.fromEntries(changed.map((field) => [field, values[field]]));
}

/** Full event fields of a create. */
export function createValues(fields: CalendarEventFields, selfAddress: string): FieldMap {
  return {
    summary: fields.summary,
    location: fields.location || null,
    description: fields.description ? { content: fields.description, type: 'text' } : null,
    start: fields.start,
    end: fields.end,
    recurrence: fields.recurrence && fields.recurrence.length > 0 ? fields.recurrence : null,
    attendees: attendeesFrom(fields.attendees ?? [], [], selfAddress),
    reminders: fields.reminders ?? { useDefault: true, overrides: [] },
    visibility: fields.visibility ?? 'default',
    transparency: fields.transparency ?? 'opaque',
  };
}

function startOf(row: EventRow): EventTime {
  return row.startDate !== null
    ? { date: row.startDate }
    : { instant: row.startAt!.toISOString(), timeZone: row.timeZone };
}

function endOf(row: EventRow): EventTime {
  return row.endDate !== null
    ? { date: row.endDate }
    : { instant: row.endAt!.toISOString(), timeZone: row.timeZone };
}

/** Start and end of one kind, end after start (a patch of one side checks the other). */
export function checkTimes(start: EventTime, end: EventTime): void {
  const allDay = 'date' in start;
  if (allDay !== 'date' in end) {
    refuse('bad_request', 'failed', 'Start and end must both be dates or both be times');
  }
  const after =
    'date' in start && 'date' in end
      ? end.date > start.date
      : !('date' in start) &&
        !('date' in end) &&
        Date.parse(end.instant) > Date.parse(start.instant);
  if (!after) refuse('bad_request', 'failed', 'End must be after start');
}
