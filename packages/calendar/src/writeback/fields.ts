// SPDX-License-Identifier: AGPL-3.0-only

// Field values of the write-back outbox. Every command field (`CALENDAR_EVENT_FIELDS`) has a
// JSON value read from an event row's columns (or from a provider event's mapped values, which
// use the same column names), written back to columns, compared, and turned into the provider
// patch the adapters take. Ops store target values in `payload.values` and the provider's values
// before the change in `base.values`, both keyed by field.
import type {
  CalendarEventField,
  EventAttendee,
  EventConference,
  EventReminders,
  EventResponse,
  EventTime,
} from '@cophrase/contracts';
import type {
  GraphPatternedRecurrence,
  ProviderEventPatch,
  ProviderEventTime,
} from '@cophrase/mail-providers/calendar';
import type { EventRow } from '../entities.ts';
import { seriesEnd } from '../reconcile.ts';
import { instantToZoned, rruleToGraph } from '../time/index.ts';
import { formatDate } from '../time/local.ts';

export interface DescriptionValue {
  content: string;
  type: 'html' | 'text';
}

export interface FieldValues {
  summary: string;
  location: string | null;
  description: DescriptionValue | null;
  start: EventTime;
  end: EventTime;
  recurrence: string[] | null;
  attendees: EventAttendee[];
  reminders: EventReminders;
  visibility: EventRow['visibility'];
  transparency: EventRow['transparency'];
  conference: EventConference | null;
  response: EventResponse | null;
}

export type FieldMap = Partial<{ [F in CalendarEventField]: FieldValues[F] }>;

/** The columns a field value is read from (an event row or a provider event's mapped values). */
export type FieldColumns = Pick<
  EventRow,
  | 'summary'
  | 'location'
  | 'description'
  | 'descriptionType'
  | 'startAt'
  | 'endAt'
  | 'startDate'
  | 'endDate'
  | 'timeZone'
  | 'recurrence'
  | 'attendees'
  | 'reminders'
  | 'visibility'
  | 'transparency'
  | 'conference'
  | 'selfResponse'
>;

function startTime(cols: FieldColumns): EventTime {
  return cols.startDate !== null
    ? { date: cols.startDate }
    : { instant: cols.startAt!.toISOString(), timeZone: cols.timeZone };
}

function endTime(cols: FieldColumns): EventTime {
  return cols.endDate !== null
    ? { date: cols.endDate }
    : { instant: cols.endAt!.toISOString(), timeZone: cols.timeZone };
}

/** A field's value in the given columns. */
export function valueOf<F extends CalendarEventField>(
  cols: FieldColumns,
  field: F,
): FieldValues[F] {
  const values: { [K in CalendarEventField]: () => FieldValues[K] } = {
    summary: () => cols.summary,
    location: () => cols.location,
    description: () =>
      cols.description === null
        ? null
        : { content: cols.description, type: cols.descriptionType ?? 'text' },
    start: () => startTime(cols),
    end: () => endTime(cols),
    recurrence: () => (cols.recurrence ? [...cols.recurrence] : null),
    attendees: () => cols.attendees.map((a) => ({ ...a })),
    reminders: () => ({
      useDefault: cols.reminders.useDefault,
      overrides: cols.reminders.overrides.map((r) => ({ ...r })),
    }),
    visibility: () => cols.visibility,
    transparency: () => cols.transparency,
    conference: () => (cols.conference ? { ...cols.conference } : null),
    response: () => cols.selfResponse,
  };
  return values[field]();
}

export function valuesOf(cols: FieldColumns, fields: readonly CalendarEventField[]): FieldMap {
  const out: Record<string, unknown> = {};
  for (const field of fields) out[field] = valueOf(cols, field);
  return out;
}

type ColumnUpdate = Partial<
  Pick<
    EventRow,
    | 'summary'
    | 'location'
    | 'description'
    | 'descriptionType'
    | 'startAt'
    | 'endAt'
    | 'startDate'
    | 'endDate'
    | 'timeZone'
    | 'providerTimeZone'
    | 'recurrence'
    | 'seriesEndAt'
    | 'attendees'
    | 'reminders'
    | 'visibility'
    | 'transparency'
    | 'conference'
    | 'selfResponse'
  >
>;

/**
 * Column updates that give `row` the values in `map` (a local edit, a revert or an undo). A new
 * response also updates the self attendee's entry; a new recurrence or start recomputes the
 * series end.
 */
export function columnsFor(
  row: FieldColumns & Pick<EventRow, 'kind'>,
  map: FieldMap,
): ColumnUpdate {
  const out: ColumnUpdate = {};
  if (map.summary !== undefined) out.summary = map.summary;
  if (map.location !== undefined) out.location = map.location;
  if (map.description !== undefined) {
    out.description = map.description?.content ?? null;
    out.descriptionType = map.description?.type ?? null;
  }
  if (map.start !== undefined) {
    if ('date' in map.start) {
      Object.assign(out, { startAt: null, startDate: map.start.date, timeZone: null });
      out.providerTimeZone = null;
    } else {
      out.startAt = new Date(map.start.instant);
      out.startDate = null;
      out.timeZone = map.start.timeZone;
      out.providerTimeZone = map.start.timeZone;
    }
  }
  if (map.end !== undefined) {
    if ('date' in map.end) Object.assign(out, { endAt: null, endDate: map.end.date });
    else Object.assign(out, { endAt: new Date(map.end.instant), endDate: null });
  }
  if (map.recurrence !== undefined) out.recurrence = map.recurrence;
  if (map.attendees !== undefined) out.attendees = map.attendees;
  if (map.reminders !== undefined) out.reminders = map.reminders;
  if (map.visibility !== undefined) out.visibility = map.visibility;
  if (map.transparency !== undefined) out.transparency = map.transparency;
  if (map.conference !== undefined) out.conference = map.conference;
  if (map.response !== undefined) {
    out.selfResponse = map.response;
    const attendees = out.attendees ?? row.attendees;
    if (map.response !== null && attendees.some((a) => a.self)) {
      out.attendees = attendees.map((a) => (a.self ? { ...a, response: map.response! } : a));
    }
  }
  if (row.kind === 'master' && (map.recurrence !== undefined || map.start || map.end)) {
    const merged = { ...row, ...out };
    out.seriesEndAt = seriesEnd(
      merged.recurrence,
      { at: merged.startAt, date: merged.startDate, zone: merged.timeZone, providerZone: null },
      { at: merged.endAt, date: merged.endDate, zone: null, providerZone: null },
    );
  }
  return out;
}

// ---- Equality --------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Plain text of a description (provider HTML loses its tags), whitespace collapsed. */
export function plainText(value: DescriptionValue | null | undefined): string {
  if (!value) return '';
  let text = value.content;
  if (value.type === 'html') {
    text = text
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (entity, name: string) => {
        if (name.startsWith('#x')) return String.fromCodePoint(parseInt(name.slice(2), 16));
        if (name.startsWith('#')) return String.fromCodePoint(Number(name.slice(1)));
        return ENTITIES[name.toLowerCase()] ?? entity;
      });
  }
  return text.replace(/\s+/g, ' ').trim();
}

function timeEqual(a: EventTime, b: EventTime): boolean {
  if ('date' in a || 'date' in b) return 'date' in a && 'date' in b && a.date === b.date;
  if (Date.parse(a.instant) !== Date.parse(b.instant)) return false;
  // A zone the provider did not name (or that did not resolve) matches any.
  return a.timeZone === null || b.timeZone === null || a.timeZone === b.timeZone;
}

/** An RRULE line with its parts in a canonical order and defaults dropped. */
function canonicalRule(line: string): string {
  const colon = line.indexOf(':');
  const name = line.slice(0, colon).toUpperCase();
  const parts = line
    .slice(colon + 1)
    .split(';')
    .filter(Boolean)
    .map((part) => {
      const [key = '', value = ''] = part.toUpperCase().split('=');
      if (key === 'BYDAY') return `${key}=${value.split(',').sort().join(',')}`;
      if (key === 'UNTIL') return `${key}=${value.slice(0, 8)}`;
      return `${key}=${value}`;
    })
    .filter((part) => part !== 'INTERVAL=1' && !part.startsWith('WKST='))
    .sort();
  return `${name}:${parts.join(';')}`;
}

function recurrenceKey(lines: readonly string[] | null, rulesOnly: boolean): string {
  if (!lines) return '';
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (!rulesOnly || /^RRULE[:;]/i.test(line)))
    .map((line) => (/^(RRULE|EXRULE)[:;]/i.test(line) ? canonicalRule(line) : line.toUpperCase()))
    .sort()
    .join('\n');
}

function attendeesKey(attendees: readonly Pick<EventAttendee, 'email' | 'optional'>[]): string {
  return attendees
    .map((a) => `${a.email.trim().toLowerCase()}${a.optional ? '?' : ''}`)
    .sort()
    .join(',');
}

function remindersKey(reminders: EventReminders): string {
  const overrides = reminders.overrides
    .map((r) => `${r.method}:${r.minutes}`)
    .sort()
    .join(',');
  return `${reminders.useDefault}|${overrides}`;
}

export interface EqualOptions {
  /** Graph keeps only the RRULE (cancelled occurrences are kept apart, not as EXDATEs). */
  graph?: boolean;
}

/** Whether two values of a field are the same for the provider. */
export function equalValue<F extends CalendarEventField>(
  field: F,
  a: FieldValues[F] | undefined,
  b: FieldValues[F] | undefined,
  options: EqualOptions = {},
): boolean {
  if (a === undefined || b === undefined) return a === b;
  switch (field) {
    case 'summary':
      return (a as string).trim() === (b as string).trim();
    case 'location':
      return ((a as string | null) ?? '').trim() === ((b as string | null) ?? '').trim();
    case 'description':
      return plainText(a as DescriptionValue | null) === plainText(b as DescriptionValue | null);
    case 'start':
    case 'end':
      return timeEqual(a as EventTime, b as EventTime);
    case 'recurrence':
      return (
        recurrenceKey(a as string[] | null, options.graph ?? false) ===
        recurrenceKey(b as string[] | null, options.graph ?? false)
      );
    case 'attendees':
      return attendeesKey(a as EventAttendee[]) === attendeesKey(b as EventAttendee[]);
    case 'reminders':
      return remindersKey(a as EventReminders) === remindersKey(b as EventReminders);
    case 'conference':
      return (
        ((a as EventConference | null)?.provider ?? null) ===
        ((b as EventConference | null)?.provider ?? null)
      );
    default:
      return a === b;
  }
}

/** Fields whose target value differs from `current`. `start`/`end` count as one unit. */
export function differingFields(
  fields: readonly CalendarEventField[],
  targets: FieldMap,
  current: FieldColumns,
  options: EqualOptions = {},
): CalendarEventField[] {
  const out = fields.filter(
    (field) => !equalValue(field, targets[field], valueOf(current, field), options),
  );
  if (out.includes('start') !== out.includes('end')) {
    for (const field of ['start', 'end'] as const) {
      if (fields.includes(field) && !out.includes(field)) out.push(field);
    }
  }
  return out;
}

// ---- Provider input ----------------------------------------------------------------------------

function providerTime(time: EventTime): ProviderEventTime {
  return 'date' in time ? { date: time.date } : { instant: time.instant, zone: time.timeZone };
}

/** The recurrence library's (readonly) Graph pattern as the adapter's plain one. */
export function adapterPattern(pattern: unknown): GraphPatternedRecurrence {
  return structuredClone(pattern) as GraphPatternedRecurrence;
}

/** Graph's form of an RRULE anchored at the series start; null outside Graph's subset. */
export function graphPatternOf(
  lines: readonly string[],
  start: EventTime,
): GraphPatternedRecurrence | null {
  const rule = lines.find((line) => /^RRULE[:;]/i.test(line.trim()));
  if (!rule) return null;
  if ('date' in start) {
    const converted = rruleToGraph(rule, {
      allDay: true,
      startDate: start.date,
      startSecondOfDay: 0,
      timeZone: null,
    });
    return converted.ok ? adapterPattern(converted.recurrence) : null;
  }
  const zone = start.timeZone ?? 'UTC';
  const local = instantToZoned(new Date(start.instant), zone);
  const converted = rruleToGraph(rule, {
    allDay: false,
    startDate: formatDate(local),
    startSecondOfDay: local.hour * 3600 + local.minute * 60 + local.second,
    timeZone: zone,
  });
  return converted.ok ? adapterPattern(converted.recurrence) : null;
}

/** Only the RRULE survives on Graph; any other line (RDATE, EXDATE, EXRULE) is refused there. */
export function graphExpressible(lines: readonly string[], start: EventTime): boolean {
  const rules = lines.filter((line) => line.trim().length > 0);
  if (rules.some((line) => !/^RRULE[:;]/i.test(line.trim()))) return false;
  return rules.length === 1 && graphPatternOf(rules, start) !== null;
}

/**
 * The adapter patch for `map`. `start` anchors a recurrence (the target start, else the event's).
 * `graphRecurrence` overrides the converted pattern (a truncated Graph series keeps its own).
 */
export function providerPatch(
  map: FieldMap,
  context: { start: EventTime; graphRecurrence?: GraphPatternedRecurrence | null },
): ProviderEventPatch {
  const patch: ProviderEventPatch = {};
  if (map.summary !== undefined) patch.summary = map.summary;
  if (map.location !== undefined) patch.location = map.location;
  if (map.description !== undefined) {
    patch.description = map.description ? plainTextKeepingLines(map.description) : null;
  }
  if (map.start !== undefined) patch.start = providerTime(map.start);
  if (map.end !== undefined) patch.end = providerTime(map.end);
  if (map.recurrence !== undefined) {
    patch.recurrence = map.recurrence
      ? {
          lines: [...map.recurrence],
          graph:
            context.graphRecurrence !== undefined
              ? context.graphRecurrence
              : graphPatternOf(map.recurrence, map.start ?? context.start),
        }
      : null;
  }
  if (map.attendees !== undefined) {
    patch.attendees = map.attendees
      .filter((a) => !a.resource || a.email.length > 0)
      .map((a) => ({
        email: a.email,
        ...(a.name ? { name: a.name } : {}),
        ...(a.optional ? { optional: true } : {}),
      }));
  }
  if (map.reminders !== undefined) patch.reminders = map.reminders;
  if (map.visibility !== undefined) patch.visibility = map.visibility;
  if (map.transparency !== undefined) patch.transparency = map.transparency;
  return patch;
}

/** A description written back as plain text (HTML loses its tags, keeps line breaks). */
function plainTextKeepingLines(value: DescriptionValue): string {
  if (value.type === 'text') return value.content;
  // A private-use character: not whitespace, so `plainText` keeps it.
  const marker = String.fromCharCode(0xe000);
  return plainText({
    type: 'html',
    content: value.content.replace(/<br\s*\/?>/gi, marker).replace(/<\/(p|div|li)>/gi, marker),
  })
    .split(marker)
    .map((line) => line.trim())
    .join('\n')
    .trim();
}
