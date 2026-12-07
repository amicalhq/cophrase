// SPDX-License-Identifier: AGPL-3.0-only

// Recurrence and time: wall-clock ↔ instant conversion, zone resolution, local expansion of
// recurring series, exception overlay, Graph recurrence ↔ RRULE and series-split helpers. Pure
// code: no database, no network. ical.js types do not leave this folder.

export {
  addDays,
  daysBetween,
  formatDate,
  formatLocal,
  isCalendarDate,
  parseDate,
  parseLocal,
  weekdayOf,
  type CalendarDate,
  type LocalDateTime,
} from './local.ts';
export {
  convertZoned,
  instantToZoned,
  isValidTimeZone,
  offsetAt,
  resolveZoned,
  zonedToInstant,
  type ZonedResolution,
  type ZonedStatus,
} from './zoned.ts';
export { resolveTimeZone, type ResolveTimeZoneOptions, type WindowsZoneTable } from './zones.ts';
export { ianaFromWindows, WINDOWS_TO_IANA, WINDOWS_ZONES_SOURCE } from './windows-zones.ts';
export {
  expandSeries,
  MAX_ITERATIONS,
  originalStartKey,
  overlapsWindow,
  type EventTimeLike,
  type ExpandOptions,
  type ExpandResult,
  type ExpandWindow,
  type Occurrence,
  type SeriesInput,
  type UnexpandableReason,
} from './expand.ts';
export { overlayExceptions, type ExceptionInput, type OverlaidInstance } from './overlay.ts';
export {
  graphToRrule,
  matchesGraphPattern,
  rruleToGraph,
  truncateGraphRecurrence,
  type GraphDayOfWeek,
  type GraphPatternedRecurrence,
  type GraphPatternType,
  type GraphRecurrencePattern,
  type GraphRecurrenceRange,
  type GraphSubsetReason,
  type GraphToRruleResult,
  type GraphWeekIndex,
  type RruleToGraphResult,
  type SeriesAnchor,
} from './graph.ts';
export { splitSeries, type SplitException, type SplitInput, type SplitResult } from './split.ts';
