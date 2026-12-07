// SPDX-License-Identifier: AGPL-3.0-only

// The `calendar` server module: Google Calendar, Outlook Calendar and CalDAV sync, the instance
// read model, provider write-back, invitations, reminders and the availability read API.
import type { MigrationModule } from '@cophrase/db';
import { fileURLToPath } from 'node:url';

export const CALENDAR_MODULE_ID = 'calendar';
export const CALENDAR_SCHEMA = 'calendar';

/**
 * The module's migrations (schema `calendar`, after `mail`). The server module passes the same
 * folder as `migrations: { schema, folder }` with `requires.modules: ['mail']`.
 */
export const calendarMigrations: MigrationModule = {
  id: CALENDAR_MODULE_ID,
  migrationsFolder: fileURLToPath(new URL('./migrations', import.meta.url)),
  requires: ['mail'],
};

export {
  createCalendarModule,
  type CalendarComposition,
  type CalendarReader,
  type CalendarModuleOptions,
} from './module.ts';
export { availability } from './availability/index.ts';
export {
  calendarContext,
  threadCalendarContext,
  type CalendarContextInput,
} from './context/index.ts';
export {
  calendarEntities,
  calendarEntity,
  calendarEventEntity,
  canEdit,
  toCalendar,
  toCalendarEvent,
} from './entities.ts';
export { ExpansionCache, ReadThroughCache } from './read/cache.ts';
export {
  calendarEventDetail,
  descriptionSanitizerFrom,
  type CalendarHtmlSanitizer,
  type DescriptionSanitizer,
} from './read/event.ts';
export {
  calendarInstances,
  readInstances,
  readThroughId,
  type InstanceItem,
  type ProviderReader,
  type ReadDeps,
} from './read/instances.ts';
export {
  CALENDAR_SYNC_ACTOR,
  applyProviderBatch,
  mergeProvider,
  providerValues,
} from './reconcile.ts';
export {
  CalendarStopped,
  cancelQueuedOps,
  holdAccount,
  recomputePendingFields,
} from './sync/account.ts';
export { CalendarAccessLost, type CalendarAdapterSettings } from './sync/adapter.ts';
export { CALENDAR_SYNC_INTERVAL_MS, createCalendarSync, type CalendarSync } from './sync/job.ts';
export { calendarCommands, type UndoRecord } from './commands/index.ts';
export {
  createCalendarWriteback,
  GIVE_UP_AFTER_MS,
  LeaseLost,
  STALE_AFTER_MS,
  type CalendarWriteback,
  type CalendarWritebackOptions,
  type WritebackLease,
  type WritebackRunResult,
} from './writeback/job.ts';
export {
  CALENDAR_WRITEBACK_ACTOR,
  DUE_MS,
  MEETING_DUE_MS,
  pendingOpCount,
} from './writeback/outbox.ts';
export { calendarPurgeHook, onServicesChanged } from './sync/purge.ts';
export * from './ics/index.ts';
export * from './invites/index.ts';
export {
  calendarPreferenceEntity,
  defaultPreference,
  setCalendarPreference,
  toCalendarPreference,
} from './preferences/index.ts';
export { defaultCalendar } from './preferences/default-calendar.ts';
export {
  createCalendarReminders,
  ensureReminders,
  ensureRemindersTx,
  MISSED_GRACE_MS,
  REMINDER_HORIZON_MS,
  REMINDER_LOG_RETENTION_MS,
  REMINDER_RECHECK_MS,
  type CalendarReminders,
  type CalendarRemindersOptions,
  type ReminderRunResult,
} from './reminders/job.ts';
