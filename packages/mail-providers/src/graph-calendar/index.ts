// SPDX-License-Identifier: AGPL-3.0-only

export {
  GRAPH_SECONDARY_POLL_MS,
  GRAPH_WINDOW_FUTURE_DAYS,
  GRAPH_WINDOW_PAST_DAYS,
  createGraphCalendarAdapter,
  DELTA_UNSUPPORTED_CODES,
  graphSyncWindow,
  startedListingRound,
  wasRemovedOnDecline,
} from './adapter.ts';
export type { GraphCalendarAdapter, GraphCalendarAdapterOptions } from './adapter.ts';
export {
  DEFAULT_GRAPH_CALENDAR_BASE_URL,
  DEFAULT_GRAPH_CALENDAR_RETRY,
  UTC_TIMEZONE_PREFER,
  graphRefusalOf,
} from './http.ts';
export type { GraphCalendarRetryPolicy } from './http.ts';
export {
  CLIENT_ID_PROPERTY_ID,
  CLIENT_ID_PROPERTY_NAME,
  cancelledOccurrenceTime,
  fromGraphTime,
  toGraphTime,
} from './mapping.ts';
export { GRAPH_CUSTOM_ZONE, resolveGraphZone } from './zones.ts';
export type { GraphZoneResolver } from './zones.ts';
