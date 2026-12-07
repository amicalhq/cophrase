// SPDX-License-Identifier: AGPL-3.0-only

// Calendar tables in the `calendar` Postgres schema. Value sets are text with CHECK constraints,
// and every TypeID column has a CHECK on its prefix, so the module's migration is generated from
// this file. Sync cursors live on `calendars`, not in `mail.sync_states` (its `folder_id`
// references labels).
import {
  CALENDAR_EVENT_FIELDS,
  CALENDAR_EVENT_KINDS,
  CALENDAR_EVENT_TYPES,
  CALENDAR_METHODS,
  EVENT_COLOR_KEYS,
  EVENT_RESPONSES,
  RSVP_RESPONSES,
  type CalendarEventField,
  type CalendarEventKind,
  type CalendarEventType,
  type CalendarMethod,
  type ConferenceProvider,
  type EventAttendee,
  type EventColorKey,
  type EventConference,
  type EventPerson,
  type EventReminder,
  type EventReminders,
  type EventResponse,
  type RsvpResponse,
} from '@cophrase/contracts';
import { commands, idColumn, idRef, typeIdColumn } from '@cophrase/db';
import { mailboxes, messages } from '@cophrase/mail/schema';
import { sql, type SQL } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const calendarSchema = pgSchema('calendar');

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow();
const revision = () => bigint('revision', { mode: 'number' }).notNull().default(0);
const instant = (name: string) => timestamp(name, { withTimezone: true });

function inList(values: readonly string[]): SQL {
  return sql.raw(values.map((value) => `'${value}'`).join(', '));
}

export const ACCESS_ROLES = ['owner', 'writer', 'reader', 'freeBusyReader'] as const;
export const CALENDAR_STATUSES = ['syncing', 'ready', 'unavailable', 'error'] as const;
export const EVENT_STATUSES = ['confirmed', 'tentative', 'cancelled'] as const;
export const VISIBILITIES = ['default', 'public', 'private', 'confidential'] as const;
export const TRANSPARENCIES = ['opaque', 'transparent'] as const;
export const DESCRIPTION_TYPES = ['html', 'text'] as const;
export const ACCOUNT_SYNC_STATUSES = ['idle', 'syncing', 'error'] as const;
export const WRITEBACK_PAUSE_REASONS = ['auth_revoked'] as const;
export const EVENT_OP_KINDS = [
  'create',
  'update',
  'delete',
  /** Graph organizer cancel (with a message to attendees). */
  'cancel',
  'respond',
  /** An attendee removes their own copy. */
  'remove',
  /** "This and following": step 1 creates the new series, step 2 truncates the old one. */
  'split',
] as const;
export const EVENT_OP_SCOPES = ['this', 'following', 'all'] as const;
export const EVENT_OP_STATES = ['queued', 'in_flight'] as const;
export const SEND_UPDATES = ['all', 'none'] as const;
export const NOTIFICATION_MODES = ['provider', 'off'] as const;
export const INVITE_STATES = ['parsed', 'unreadable'] as const;

/** Per mailbox: the calendar list refresh, write-back pause and the op sequence. */
export const accountStates = calendarSchema.table(
  'account_states',
  {
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).primaryKey(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    status: text('status')
      .$type<(typeof ACCOUNT_SYNC_STATUSES)[number]>()
      .notNull()
      .default('idle'),
    /** Last error code, never a provider message. */
    errorCode: text('error_code'),
    /** Last `calendarList`/`/me/calendars` refresh (every 30 minutes). */
    listSyncedAt: instant('list_synced_at'),
    /**
     * A calendar was made, renamed or deleted here: the list is re-read. A list applied from a
     * read made before this was set leaves it set, so the next run lists again (calendars.ts).
     */
    listRequestedAt: instant('list_requested_at'),
    /** Write-back paused (resumes on re-link). */
    writebackPaused: text('writeback_paused').$type<(typeof WRITEBACK_PAUSE_REASONS)[number]>(),
    /** Last `event_ops.seq` handed out for this mailbox. */
    lastOpSeq: bigint('last_op_seq', { mode: 'number' }).notNull().default(0),
    /** Calendar turned off or the scope dropped: rows are being purged in chunks. */
    purgeRequestedAt: instant('purge_requested_at'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check(
      'account_states_status_check',
      sql`${table.status} in (${inList(ACCOUNT_SYNC_STATUSES)})`,
    ),
    check(
      'account_states_writeback_paused_check',
      sql`${table.writebackPaused} in (${inList(WRITEBACK_PAUSE_REASONS)})`,
    ),
    check('account_states_last_op_seq_check', sql`${table.lastOpSeq} >= 0`),
    check('account_states_revision_check', sql`${table.revision} >= 0`),
    check('account_states_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check(
      'account_states_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Provider calendars of a mailbox, with each calendar's sync cursor, round and window. */
export const calendars = calendarSchema.table(
  'calendars',
  {
    id: idColumn('cal'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    providerCalendarId: text('provider_calendar_id').notNull(),
    name: text('name').notNull(),
    /** Google `backgroundColor`, Graph `hexColor`, as given. */
    providerColor: text('provider_color'),
    timeZone: text('time_zone'),
    accessRole: text('access_role').$type<(typeof ACCESS_ROLES)[number]>().notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    conferenceTypes: text('conference_types')
      .array()
      .$type<ConferenceProvider[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    defaultReminders: jsonb('default_reminders').$type<EventReminder[]>().notNull().default([]),
    status: text('status').$type<(typeof CALENDAR_STATUSES)[number]>().notNull().default('syncing'),
    errorCode: text('error_code'),
    /** Incremental cursor: Google sync token, Graph delta link. Null before the first round ends. */
    syncCursor: text('sync_cursor'),
    /** Next page of the round in progress: Google page token, Graph next link. */
    pageCursor: text('page_cursor'),
    /**
     * The current full-listing round. Rows not seen in a completed round (`events.sync_round`
     * lower than this) are swept, never while a field of theirs is pending.
     */
    syncRound: bigint('sync_round', { mode: 'number' }).notNull().default(0),
    /** Set while a full listing runs; cleared when it completes (then the sweep may run). */
    roundStartedAt: instant('round_started_at'),
    /** Graph: the stored window (−180/+365 days), re-anchored monthly. */
    windowStart: instant('window_start'),
    windowEnd: instant('window_end'),
    lastSyncedAt: instant('last_synced_at'),
    /** Missing from the provider's calendar list: queued ops cancelled, rows being purged. */
    removedAt: instant('removed_at'),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('calendars_mailbox_provider_key').on(table.mailboxId, table.providerCalendarId),
    check('calendars_access_role_check', sql`${table.accessRole} in (${inList(ACCESS_ROLES)})`),
    check('calendars_status_check', sql`${table.status} in (${inList(CALENDAR_STATUSES)})`),
    check(
      'calendars_conference_types_check',
      sql`${table.conferenceTypes} <@ array['meet', 'teams']::text[]`,
    ),
    check(
      'calendars_window_check',
      sql`(${table.windowStart} is null) = (${table.windowEnd} is null) and (${table.windowStart} is null or ${table.windowStart} < ${table.windowEnd})`,
    ),
    check('calendars_sync_round_check', sql`${table.syncRound} >= 0`),
    check('calendars_revision_check', sql`${table.revision} >= 0`),
    index('calendars_organization_idx').on(table.organizationId),
    check('calendars_id_typeid_check', sql`${table.id} ~ '^cal_[0-9a-z]{26}$'`),
    check(
      'calendars_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('calendars_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
  ],
);

/**
 * Provider event rows: `single`, `master` (Google, expanded on read), `exception`, `occurrence`
 * (Graph, provider-expanded in the window) and `cancelled` (a cancelled occurrence). Timed rows
 * carry instants; all-day rows dates (exclusive end), never both.
 */
export const events = calendarSchema.table(
  'events',
  {
    id: idColumn('cev'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    calendarId: idRef('calendar_id', 'cal', () => calendars.id, { onDelete: 'cascade' }).notNull(),
    kind: text('kind').$type<CalendarEventKind>().notNull(),
    eventType: text('event_type').$type<CalendarEventType>().notNull().default('default'),
    /** Google: chosen at command time for our creates; Graph: null until the create lands. */
    providerEventId: text('provider_event_id'),
    icalUid: text('ical_uid'),
    status: text('status').$type<(typeof EVENT_STATUSES)[number]>().notNull().default('confirmed'),
    summary: text('summary').notNull().default(''),
    location: text('location'),
    /** Untrusted provider HTML or text; sanitized on read. */
    description: text('description'),
    descriptionType: text('description_type').$type<(typeof DESCRIPTION_TYPES)[number]>(),
    startAt: instant('start_at'),
    endAt: instant('end_at'),
    startDate: date('start_date', { mode: 'string' }),
    /** Exclusive. */
    endDate: date('end_date', { mode: 'string' }),
    /** The event's own IANA zone; null when unknown (Graph custom or unmapped zones). */
    timeZone: text('time_zone'),
    /** The provider's zone name as sent (IANA, Windows or custom). */
    providerTimeZone: text('provider_time_zone'),
    /** Masters: RFC 5545 lines (Graph patterns converted). */
    recurrence: text('recurrence').array(),
    /** The series master's provider id (set before the master row may exist). */
    providerSeriesId: text('provider_series_id'),
    /** The series master's row, once linked. No FK: a master may be swept before its members. */
    recurringEventId: typeIdColumn('recurring_event_id', 'cev'),
    originalStartAt: instant('original_start_at'),
    originalStartDate: date('original_start_date', { mode: 'string' }),
    /**
     * Masters: end of the last occurrence; null for an unbounded series (or not yet computed).
     * Singles and members: null.
     */
    seriesEndAt: instant('series_end_at'),
    organizer: jsonb('organizer').$type<EventPerson>(),
    attendees: jsonb('attendees').$type<EventAttendee[]>().notNull().default([]),
    selfResponse: text('self_response').$type<EventResponse>(),
    conference: jsonb('conference').$type<EventConference>(),
    reminders: jsonb('reminders')
      .$type<EventReminders>()
      .notNull()
      .default({ useDefault: true, overrides: [] }),
    visibility: text('visibility')
      .$type<(typeof VISIBILITIES)[number]>()
      .notNull()
      .default('default'),
    transparency: text('transparency')
      .$type<(typeof TRANSPARENCIES)[number]>()
      .notNull()
      .default('opaque'),
    guestsCanModify: boolean('guests_can_modify').notNull().default(false),
    /** Graph `isDraft`: shown with a marker, not edited. */
    providerDraft: boolean('provider_draft').notNull().default(false),
    /** Google `etag`, Graph `changeKey`: sent at call time for conditional writes. */
    etag: text('etag'),
    providerUpdatedAt: instant('provider_updated_at'),
    /** Graph `CoPhraseEventId` extended property: links our own create's echo. */
    clientId: text('client_id'),
    /** Graph `transactionId`, the second echo key. */
    transactionId: text('transaction_id'),
    /** Fields with a queued or in-flight op; the reconciler ignores provider data for them. */
    pendingFields: text('pending_fields')
      .array()
      .$type<CalendarEventField[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Provider-specific extras (Graph series pattern and cancelled occurrences, refused patches). */
    providerState: jsonb('provider_state').$type<Record<string, unknown>>().notNull().default({}),
    /** The calendar's `sync_round` in which the provider last listed this row. */
    syncRound: bigint('sync_round', { mode: 'number' }).notNull().default(0),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check('events_kind_check', sql`${table.kind} in (${inList(CALENDAR_EVENT_KINDS)})`),
    check('events_event_type_check', sql`${table.eventType} in (${inList(CALENDAR_EVENT_TYPES)})`),
    check('events_status_check', sql`${table.status} in (${inList(EVENT_STATUSES)})`),
    check(
      'events_description_type_check',
      sql`${table.descriptionType} in (${inList(DESCRIPTION_TYPES)})`,
    ),
    check('events_self_response_check', sql`${table.selfResponse} in (${inList(EVENT_RESPONSES)})`),
    check('events_visibility_check', sql`${table.visibility} in (${inList(VISIBILITIES)})`),
    check('events_transparency_check', sql`${table.transparency} in (${inList(TRANSPARENCIES)})`),
    check(
      'events_time_check',
      sql`(${table.startAt} is not null and ${table.endAt} is not null and ${table.startDate} is null and ${table.endDate} is null) or (${table.startAt} is null and ${table.endAt} is null and ${table.startDate} is not null and ${table.endDate} is not null)`,
    ),
    check(
      'events_original_start_check',
      sql`${table.originalStartAt} is null or ${table.originalStartDate} is null`,
    ),
    check(
      'events_pending_fields_check',
      sql`${table.pendingFields} <@ array[${inList(CALENDAR_EVENT_FIELDS)}]::text[]`,
    ),
    check('events_sync_round_check', sql`${table.syncRound} >= 0`),
    check('events_revision_check', sql`${table.revision} >= 0`),
    uniqueIndex('events_calendar_provider_key')
      .on(table.calendarId, table.providerEventId)
      .where(sql`${table.providerEventId} is not null`),
    // Window reads: timed and all-day rows overlapping a range, and masters whose series reaches it.
    index('events_timed_window_idx')
      .on(table.calendarId, table.startAt, table.endAt)
      .where(sql`${table.kind} <> 'master' and ${table.startAt} is not null`),
    index('events_date_window_idx')
      .on(table.calendarId, table.startDate, table.endDate)
      .where(sql`${table.kind} <> 'master' and ${table.startDate} is not null`),
    index('events_series_window_idx')
      .on(table.calendarId, table.seriesEndAt)
      .where(sql`${table.kind} = 'master'`),
    index('events_series_members_idx').on(
      table.calendarId,
      table.providerSeriesId,
      table.originalStartAt,
    ),
    // Window reads: exceptions and cancellations whose original start falls near a range.
    index('events_original_window_idx')
      .on(table.calendarId, table.originalStartAt)
      .where(
        sql`${table.kind} in ('exception', 'cancelled') and ${table.originalStartAt} is not null`,
      ),
    index('events_original_date_window_idx')
      .on(table.calendarId, table.originalStartDate)
      .where(
        sql`${table.kind} in ('exception', 'cancelled') and ${table.originalStartDate} is not null`,
      ),
    index('events_recurring_idx').on(table.recurringEventId),
    index('events_ical_uid_idx').on(table.mailboxId, table.icalUid),
    index('events_client_id_idx')
      .on(table.calendarId, table.clientId)
      .where(sql`${table.clientId} is not null`),
    index('events_pending_idx')
      .on(table.mailboxId)
      .where(sql`cardinality(${table.pendingFields}) > 0`),
    index('events_sync_round_idx').on(table.calendarId, table.syncRound),
    check('events_id_typeid_check', sql`${table.id} ~ '^cev_[0-9a-z]{26}$'`),
    check(
      'events_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('events_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('events_calendar_id_typeid_check', sql`${table.calendarId} ~ '^cal_[0-9a-z]{26}$'`),
    check(
      'events_recurring_event_id_typeid_check',
      sql`${table.recurringEventId} ~ '^cev_[0-9a-z]{26}$'`,
    ),
  ],
);

/** Per user and calendar; local only, backed up. */
export const calendarPreferences = calendarSchema.table(
  'calendar_preferences',
  {
    userId: typeIdColumn('user_id', 'usr').notNull(),
    calendarId: idRef('calendar_id', 'cal', () => calendars.id, { onDelete: 'cascade' }).notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    visible: boolean('visible').notNull().default(true),
    /** A palette key; null maps the provider color to the nearest key. */
    color: text('color').$type<EventColorKey>(),
    notifications: text('notifications')
      .$type<(typeof NOTIFICATION_MODES)[number]>()
      .notNull()
      .default('provider'),
    includeInToday: boolean('include_in_today').notNull().default(true),
    /** Default on for calendars the user owns, off for subscribed ones (set on insert). */
    useForAvailability: boolean('use_for_availability').notNull(),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.calendarId] }),
    check('calendar_preferences_color_check', sql`${table.color} in (${inList(EVENT_COLOR_KEYS)})`),
    check(
      'calendar_preferences_notifications_check',
      sql`${table.notifications} in (${inList(NOTIFICATION_MODES)})`,
    ),
    check('calendar_preferences_revision_check', sql`${table.revision} >= 0`),
    index('calendar_preferences_calendar_idx').on(table.calendarId),
    check('calendar_preferences_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check(
      'calendar_preferences_calendar_id_typeid_check',
      sql`${table.calendarId} ~ '^cal_[0-9a-z]{26}$'`,
    ),
    check(
      'calendar_preferences_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);

/**
 * The provider write-back outbox, ordered per mailbox by `seq`. A field is pending iff a queued
 * or in-flight op targets it. Not backed up (keys on local ids).
 */
export const eventOps = calendarSchema.table(
  'event_ops',
  {
    id: idColumn('ceo'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    calendarId: idRef('calendar_id', 'cal', () => calendars.id, { onDelete: 'cascade' }).notNull(),
    /** The local event (no FK: a delete op outlives its row). */
    eventId: typeIdColumn('event_id', 'cev').notNull(),
    /** The provider event targeted, captured for deletes and splits. */
    providerEventId: text('provider_event_id'),
    /** Per-mailbox order. */
    seq: bigint('seq', { mode: 'number' }).notNull(),
    commandId: idRef('command_id', 'cmd', () => commands.id, { onDelete: 'set null' }),
    /** When the user acted: drives the stale rule (10 minutes). */
    commandAt: instant('command_at').notNull(),
    kind: text('kind').$type<(typeof EVENT_OP_KINDS)[number]>().notNull(),
    instanceKey: text('instance_key'),
    scope: text('scope').$type<(typeof EVENT_OP_SCOPES)[number]>(),
    /** The fields this op changes. */
    fields: text('fields')
      .array()
      .$type<CalendarEventField[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Target values (and options such as the conference request). */
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    /** Provider values before the change, for conflicts, revert and undo. */
    base: jsonb('base').$type<Record<string, unknown>>().notNull().default({}),
    sendUpdates: text('send_updates').$type<(typeof SEND_UPDATES)[number]>(),
    /** Split saga: 0 before step 1, 1 after the new series exists, 2 done. */
    step: integer('step').notNull().default(0),
    state: text('state').$type<(typeof EVENT_OP_STATES)[number]>().notNull().default('queued'),
    /** The job lease that marked the op in flight. */
    leaseToken: text('lease_token'),
    attempts: integer('attempts').notNull().default(0),
    /** 2 s after the command, 10 s when the provider will email attendees. */
    dueAt: instant('due_at').notNull(),
    lastErrorCode: text('last_error_code'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('event_ops_mailbox_seq_key').on(table.mailboxId, table.seq),
    check('event_ops_kind_check', sql`${table.kind} in (${inList(EVENT_OP_KINDS)})`),
    check('event_ops_scope_check', sql`${table.scope} in (${inList(EVENT_OP_SCOPES)})`),
    check('event_ops_state_check', sql`${table.state} in (${inList(EVENT_OP_STATES)})`),
    check('event_ops_send_updates_check', sql`${table.sendUpdates} in (${inList(SEND_UPDATES)})`),
    check(
      'event_ops_fields_check',
      sql`${table.fields} <@ array[${inList(CALENDAR_EVENT_FIELDS)}]::text[]`,
    ),
    check('event_ops_step_check', sql`${table.step} between 0 and 2`),
    check('event_ops_attempts_check', sql`${table.attempts} >= 0`),
    index('event_ops_due_idx')
      .on(table.mailboxId, table.dueAt, table.seq)
      .where(sql`${table.state} = 'queued'`),
    index('event_ops_event_idx').on(table.eventId),
    index('event_ops_calendar_idx').on(table.calendarId),
    index('event_ops_command_idx').on(table.commandId),
    check('event_ops_id_typeid_check', sql`${table.id} ~ '^ceo_[0-9a-z]{26}$'`),
    check(
      'event_ops_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('event_ops_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('event_ops_calendar_id_typeid_check', sql`${table.calendarId} ~ '^cal_[0-9a-z]{26}$'`),
    check('event_ops_event_id_typeid_check', sql`${table.eventId} ~ '^cev_[0-9a-z]{26}$'`),
    check('event_ops_command_id_typeid_check', sql`${table.commandId} ~ '^cmd_[0-9a-z]{26}$'`),
  ],
);

/** Invitations parsed from mail (`text/calendar` parts), linked to the event when found. */
export const invites = calendarSchema.table(
  'invites',
  {
    id: idColumn('civ'),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    mailboxId: idRef('mailbox_id', 'mbx', () => mailboxes.id, { onDelete: 'cascade' }).notNull(),
    messageId: idRef('message_id', 'msg', () => messages.id, { onDelete: 'cascade' }).notNull(),
    state: text('state').$type<(typeof INVITE_STATES)[number]>().notNull(),
    method: text('method').$type<CalendarMethod>().notNull(),
    uid: text('uid'),
    /** `RECURRENCE-ID` as given (instant or date). */
    recurrenceId: text('recurrence_id'),
    sequence: integer('sequence').notNull().default(0),
    dtstamp: instant('dtstamp'),
    organizer: jsonb('organizer').$type<EventPerson>(),
    summary: text('summary'),
    location: text('location'),
    startAt: instant('start_at'),
    endAt: instant('end_at'),
    startDate: date('start_date', { mode: 'string' }),
    endDate: date('end_date', { mode: 'string' }),
    timeZone: text('time_zone'),
    attendees: jsonb('attendees').$type<EventAttendee[]>().notNull().default([]),
    /** The user's `PARTSTAT` in the invite. */
    selfResponse: text('self_response').$type<EventResponse>(),
    /** The answer the user sent from here as an iMIP REPLY (`calendar.invite.respond`). */
    repliedResponse: text('replied_response').$type<RsvpResponse>(),
    verified: boolean('verified').notNull().default(false),
    unverifiedReasons: text('unverified_reasons')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    eventId: idRef('event_id', 'cev', () => events.id, { onDelete: 'set null' }),
    revision: revision(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('invites_message_key').on(table.messageId),
    check('invites_state_check', sql`${table.state} in (${inList(INVITE_STATES)})`),
    check('invites_method_check', sql`${table.method} in (${inList(CALENDAR_METHODS)})`),
    check(
      'invites_self_response_check',
      sql`${table.selfResponse} in (${inList(EVENT_RESPONSES)})`,
    ),
    check(
      'invites_replied_response_check',
      sql`${table.repliedResponse} in (${inList(RSVP_RESPONSES)})`,
    ),
    check('invites_sequence_check', sql`${table.sequence} >= 0`),
    check(
      'invites_unverified_reasons_check',
      sql`${table.unverifiedReasons} <@ array['unauthenticated_from', 'organizer_not_sender', 'organizer_mismatch']::text[]`,
    ),
    check('invites_revision_check', sql`${table.revision} >= 0`),
    index('invites_mailbox_uid_idx').on(table.mailboxId, table.uid),
    index('invites_event_idx').on(table.eventId),
    check('invites_id_typeid_check', sql`${table.id} ~ '^civ_[0-9a-z]{26}$'`),
    check(
      'invites_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
    check('invites_mailbox_id_typeid_check', sql`${table.mailboxId} ~ '^mbx_[0-9a-z]{26}$'`),
    check('invites_message_id_typeid_check', sql`${table.messageId} ~ '^msg_[0-9a-z]{26}$'`),
    check('invites_event_id_typeid_check', sql`${table.eventId} ~ '^cev_[0-9a-z]{26}$'`),
  ],
);

/** Reminders already notified, so each fires exactly once across restarts. Pruned after 2 days. */
export const reminderLog = calendarSchema.table(
  'reminder_log',
  {
    userId: typeIdColumn('user_id', 'usr').notNull(),
    eventId: idRef('event_id', 'cev', () => events.id, { onDelete: 'cascade' }).notNull(),
    instanceStart: instant('instance_start').notNull(),
    offsetMinutes: integer('offset_minutes').notNull(),
    organizationId: typeIdColumn('organization_id', 'org').notNull(),
    notifiedAt: instant('notified_at').notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.eventId, table.instanceStart, table.offsetMinutes],
    }),
    check('reminder_log_offset_check', sql`${table.offsetMinutes} >= 0`),
    index('reminder_log_notified_idx').on(table.notifiedAt),
    check('reminder_log_user_id_typeid_check', sql`${table.userId} ~ '^usr_[0-9a-z]{26}$'`),
    check('reminder_log_event_id_typeid_check', sql`${table.eventId} ~ '^cev_[0-9a-z]{26}$'`),
    check(
      'reminder_log_organization_id_typeid_check',
      sql`${table.organizationId} ~ '^org_[0-9a-z]{26}$'`,
    ),
  ],
);
