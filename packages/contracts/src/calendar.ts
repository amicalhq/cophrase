// SPDX-License-Identifier: Apache-2.0

// Calendar contracts: calendars, events, instances,
// per-calendar preferences, invitations, commands, and the context and availability reads.
//
// Times are `{ instant, timeZone }` for timed events (an ISO instant plus the event's own IANA
// zone, null when the provider's zone is unknown) or `{ date }` for all-day events (exclusive end
// date, never shifted by a zone). Recurrence is carried as RFC 5545 lines (`RRULE:`, `RDATE:`,
// `EXDATE:`); no recurrence library types appear here.
import { idSchema } from '@cophrase/ids';
import { z } from 'zod';
import { CheckInTime } from './home.ts';
import { CalendarMethod } from './mail.ts';

export const CALENDAR_ENTITIES = {
  /** Scope `mailbox`. */
  calendar: 'calendar',
  /** Scope `mailbox`. Description and series details come from `GET /v1/calendar/events/:id`. */
  calendarEvent: 'calendar_event',
  /** Scope `user`; entity id: the calendar id. */
  calendarPreference: 'calendar_preference',
  /** Scope `mailbox`. */
  calendarInvite: 'calendar_invite',
} as const;

export const CALENDAR_COMMANDS = {
  createEvent: 'calendar.event.create',
  updateEvent: 'calendar.event.update',
  deleteEvent: 'calendar.event.delete',
  respond: 'calendar.event.respond',
  /** An attendee removes their own copy. */
  removeEvent: 'calendar.event.remove',
  undo: 'calendar.command.undo',
  setPreference: 'calendar.preference.set',
  /** Answer an invitation from the message (linked event, else iMIP REPLY). */
  respondToInvite: 'calendar.invite.respond',
  /** "Add to calendar" for an invitation without a linked event. */
  addInvite: 'calendar.invite.add',
  /** Calendars at the provider (`capabilities.calendarManage`). */
  createCalendar: 'calendar.calendar.create',
  renameCalendar: 'calendar.calendar.rename',
  deleteCalendar: 'calendar.calendar.delete',
} as const;

// ---------------------------------------------------------------------------------------------
// Shared shapes

/** `YYYY-MM-DD`. */
export const CalendarDate = z.iso.date();
/** An IANA zone name such as `Europe/London`; validated against the runtime's zone data on use. */
export const IanaTimeZone = z.string().min(1).max(64);

export const EventTime = z.union([
  z.strictObject({ instant: z.iso.datetime({ offset: true }), timeZone: IanaTimeZone.nullable() }),
  z.strictObject({ date: CalendarDate }),
]);
export type EventTime = z.infer<typeof EventTime>;

/** Whether an `EventTime` is an all-day date. */
export function isAllDay(time: EventTime): time is { date: string } {
  return 'date' in time;
}

/** RFC 5545 recurrence lines; at most this many per event. */
export const MAX_RECURRENCE_LINES = 20;
export const RecurrenceLine = z
  .string()
  .max(2000)
  .regex(/^(RRULE|RDATE|EXDATE|EXRULE)[;:]/, 'Expected an RRULE, RDATE, EXDATE or EXRULE line');

export const MAX_ATTENDEES = 500;

export const EVENT_RESPONSES = ['needsAction', 'accepted', 'tentative', 'declined'] as const;
export const EventResponse = z.enum(EVENT_RESPONSES);
export type EventResponse = z.infer<typeof EventResponse>;

/** The answers a user can give (`needsAction` is the provider's "not answered"). */
export const RSVP_RESPONSES = ['accepted', 'tentative', 'declined'] as const;
export const RsvpResponse = z.enum(RSVP_RESPONSES);
export type RsvpResponse = z.infer<typeof RsvpResponse>;

export const ConferenceProvider = z.enum(['meet', 'teams']);
export type ConferenceProvider = z.infer<typeof ConferenceProvider>;

export const EventReminder = z.object({
  method: z.enum(['popup', 'email']),
  /** Minutes before the start (up to four weeks). */
  minutes: z
    .number()
    .int()
    .min(0)
    .max(4 * 7 * 24 * 60),
});
export type EventReminder = z.infer<typeof EventReminder>;

export const EventReminders = z.object({
  /** Use the calendar's default reminders (Google); Graph events always carry their own. */
  useDefault: z.boolean(),
  overrides: z.array(EventReminder).max(5),
});
export type EventReminders = z.infer<typeof EventReminders>;

export const CalendarAccessRole = z.enum(['owner', 'writer', 'reader', 'freeBusyReader']);
export type CalendarAccessRole = z.infer<typeof CalendarAccessRole>;

/** Stored provider rows: Google masters are expanded on read; Graph stores occurrences. */
export const CALENDAR_EVENT_KINDS = [
  'single',
  'master',
  'exception',
  'occurrence',
  /** A cancelled occurrence of a series. */
  'cancelled',
] as const;
export const CalendarEventKind = z.enum(CALENDAR_EVENT_KINDS);
export type CalendarEventKind = z.infer<typeof CalendarEventKind>;

/** Google `eventType`; Graph events are always `default`. */
export const CALENDAR_EVENT_TYPES = [
  'default',
  'focusTime',
  'outOfOffice',
  'workingLocation',
  'birthday',
  'fromGmail',
] as const;
export const CalendarEventType = z.enum(CALENDAR_EVENT_TYPES);
export type CalendarEventType = z.infer<typeof CalendarEventType>;

export const EventStatus = z.enum(['confirmed', 'tentative', 'cancelled']);
export const EventVisibility = z.enum(['default', 'public', 'private', 'confidential']);
export const EventTransparency = z.enum(['opaque', 'transparent']);

/** Fields a command can change; `pendingFields` lists those with a queued or in-flight op. */
export const CALENDAR_EVENT_FIELDS = [
  'summary',
  'location',
  'description',
  'start',
  'end',
  'recurrence',
  'attendees',
  'reminders',
  'visibility',
  'transparency',
  'conference',
  'response',
] as const;
export const CalendarEventField = z.enum(CALENDAR_EVENT_FIELDS);
export type CalendarEventField = z.infer<typeof CalendarEventField>;

export const EventPerson = z.object({
  email: z.string().max(320),
  name: z.string().max(200).nullable(),
  /** The mailbox's own address. */
  self: z.boolean(),
});
export type EventPerson = z.infer<typeof EventPerson>;

export const EventAttendee = EventPerson.extend({
  response: EventResponse,
  optional: z.boolean(),
  organizer: z.boolean(),
  /** A room or other resource. */
  resource: z.boolean(),
  comment: z.string().max(1000).nullable(),
});
export type EventAttendee = z.infer<typeof EventAttendee>;

const HttpsUrl = z.url({ protocol: /^https$/, hostname: z.regexes.domain });

export const EventConference = z.object({
  provider: z.enum(['meet', 'teams', 'other']),
  /** Join URL from `conferenceData`/`onlineMeeting`, or an allowlisted host in the event text. */
  joinUrl: HttpsUrl.nullable(),
  /** Google Meet creation still `pending` at the provider. */
  pending: z.boolean(),
});
export type EventConference = z.infer<typeof EventConference>;

/** `<eventId>` for singles, `<eventId>:<original start as UTC ISO or date>` for occurrences. */
export const InstanceKey = z
  .string()
  .max(80)
  .regex(
    /^cev_[0-9a-z]{26}(:(\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z))?$/,
    'Expected an instance key',
  );
export type InstanceKey = z.infer<typeof InstanceKey>;

/** Event color palette keys; `@cophrase/theme` holds their light and dark values. */
export const EVENT_COLOR_KEYS = [
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'violet',
  'pink',
  'gray',
] as const;
export const EventColorKey = z.enum(EVENT_COLOR_KEYS);
export type EventColorKey = z.infer<typeof EventColorKey>;

/** Codes safe to show (refusals and write-back failures); never provider messages. */
export const CALENDAR_ERROR_CODES = [
  /** The grant has no calendar write scope ("Connect calendar"). */
  'no_write_access',
  'reconnect_required',
  /** Calendar access role, organizer rule or `eventType` refuses the change. */
  'read_only',
  'not_organizer',
  'calendar_unavailable',
  'not_found',
  'invalid_recurrence',
  /** "This and following" on a series this client cannot expand. */
  'series_not_editable',
  /** The provider's value changed and won (stale rule). */
  'conflict',
  'conference_unavailable',
  /** A later command changed it (undo). */
  'superseded',
  /** The provider already emailed attendees; undo is not offered. */
  'already_sent',
  'failed',
] as const;
export const CalendarErrorCode = z.enum(CALENDAR_ERROR_CODES);
export type CalendarErrorCode = z.infer<typeof CalendarErrorCode>;

// ---------------------------------------------------------------------------------------------
// Entities

export const CalendarSyncStatus = z.enum(['syncing', 'ready', 'unavailable', 'error']);

export const Calendar = z.object({
  id: idSchema('cal'),
  mailboxId: idSchema('mbx'),
  providerCalendarId: z.string(),
  name: z.string(),
  /** As the provider gives it (Google `backgroundColor`, Graph `hexColor`); mapped to a palette key for display. */
  providerColor: z.string().nullable(),
  timeZone: IanaTimeZone.nullable(),
  accessRole: CalendarAccessRole,
  isPrimary: z.boolean(),
  /** Conference types new events on this calendar can get. */
  conferenceTypes: z.array(ConferenceProvider),
  defaultReminders: z.array(EventReminder),
  status: CalendarSyncStatus,
  /** Last error code, never a provider message. */
  errorCode: z.string().max(64).nullable(),
  revision: z.number().int().nonnegative(),
});
export type Calendar = z.infer<typeof Calendar>;

export const CalendarEvent = z.object({
  id: idSchema('cev'),
  calendarId: idSchema('cal'),
  mailboxId: idSchema('mbx'),
  kind: CalendarEventKind,
  eventType: CalendarEventType,
  /** Null for a Graph create not yet accepted by the provider. */
  providerEventId: z.string().nullable(),
  icalUid: z.string().nullable(),
  status: EventStatus,
  summary: z.string(),
  location: z.string().nullable(),
  start: EventTime,
  end: EventTime,
  /** Masters only (Google); RFC 5545 lines. */
  recurrence: z.array(z.string()).nullable(),
  /** The series master's local id (exceptions, occurrences and cancelled occurrences). */
  recurringEventId: idSchema('cev').nullable(),
  /** The occurrence's start in the unchanged series. */
  originalStart: EventTime.nullable(),
  organizer: EventPerson.nullable(),
  attendees: z.array(EventAttendee).max(MAX_ATTENDEES),
  /** The user's own response; null when they are not an attendee. */
  selfResponse: EventResponse.nullable(),
  conference: EventConference.nullable(),
  reminders: EventReminders,
  visibility: EventVisibility,
  transparency: EventTransparency,
  /** Unsent Outlook changes (Graph `isDraft`): shown with a marker, not editable. */
  providerDraft: z.boolean(),
  canEdit: z.boolean(),
  pendingFields: z.array(CalendarEventField),
  revision: z.number().int().nonnegative(),
});
export type CalendarEvent = z.infer<typeof CalendarEvent>;

/** `GET /v1/calendar/events/:id`. */
export const CalendarEventDetail = z.object({
  event: CalendarEvent,
  /** Sanitized with the `calendar` profile (text, links, basic formatting; no images). */
  descriptionHtml: z.string().nullable(),
  descriptionText: z.string().nullable(),
  /** Editing as plain text would drop formatting (the editor asks first). */
  descriptionFormatted: z.boolean(),
  /** For series members: the master, when known. */
  series: CalendarEvent.nullable(),
  /** False when the series cannot be expanded or edited here ("Repeats (shown in …)"). */
  seriesEditable: z.boolean(),
});
export type CalendarEventDetail = z.infer<typeof CalendarEventDetail>;

/** Per user and calendar; local only, backed up. */
export const CalendarPreference = z.object({
  calendarId: idSchema('cal'),
  userId: idSchema('usr'),
  visible: z.boolean(),
  /** Null: the provider color mapped to the nearest palette key. */
  color: EventColorKey.nullable(),
  notifications: z.enum(['provider', 'off']),
  includeInToday: z.boolean(),
  /** Default on for calendars the user owns, off for subscribed ones. */
  useForAvailability: z.boolean(),
  revision: z.number().int().nonnegative(),
});
export type CalendarPreference = z.infer<typeof CalendarPreference>;

export const INVITE_UNVERIFIED_REASONS = [
  /** The message's From did not authenticate. */
  'unauthenticated_from',
  /** The ICS `ORGANIZER` is not the message's From or Sender (RFC 6047 section 3). */
  'organizer_not_sender',
  /** The organizer differs from the linked event's stored organizer. */
  'organizer_mismatch',
] as const;

export const CalendarInvite = z.object({
  id: idSchema('civ'),
  mailboxId: idSchema('mbx'),
  messageId: idSchema('msg'),
  /** `unreadable`: parse failed or a limit was exceeded; shown as "Invitation (could not be read)". */
  state: z.enum(['parsed', 'unreadable']),
  method: CalendarMethod,
  uid: z.string().max(1000).nullable(),
  /** `RECURRENCE-ID` as an instant or date, for a single occurrence. */
  recurrenceId: z.string().max(64).nullable(),
  sequence: z.number().int().nonnegative(),
  dtstamp: z.string().nullable(),
  organizer: EventPerson.nullable(),
  summary: z.string().nullable(),
  location: z.string().nullable(),
  start: EventTime.nullable(),
  end: EventTime.nullable(),
  attendees: z.array(EventAttendee).max(MAX_ATTENDEES),
  /** The user's `PARTSTAT` in the invite. */
  selfResponse: EventResponse.nullable(),
  /**
   * The answer the user sent from here by mail (`calendar.invite.respond` as an iMIP REPLY);
   * null until they answer. An answer through the linked event is that event's `selfResponse`.
   */
  repliedResponse: RsvpResponse.nullable(),
  verified: z.boolean(),
  unverifiedReasons: z.array(z.enum(INVITE_UNVERIFIED_REASONS)),
  /** The linked event in this mailbox's calendars, when found. */
  eventId: idSchema('cev').nullable(),
  revision: z.number().int().nonnegative(),
});
export type CalendarInvite = z.infer<typeof CalendarInvite>;

/**
 * What an invitation card shows. `updated` and `cancelled` come from the linked event at the
 * provider (never from the mail) and only for verified invites: `updated` when an earlier
 * invite of the same UID exists in the mailbox, `cancelled` when the provider's event is
 * cancelled. A forged CANCEL shows as `invitation` with the unverified warning.
 */
export const INVITE_CARD_STATES = [
  'invitation',
  'updated',
  'cancelled',
  /** Someone answered the user's own meeting. */
  'reply',
  'counter',
  'published',
  'unreadable',
] as const;
export const InviteCardState = z.enum(INVITE_CARD_STATES);

/** How an answer is sent: through the linked event, or as an iMIP REPLY by mail. */
export const InviteRsvpRoute = z.enum(['event', 'imip']);
export type InviteRsvpRoute = z.infer<typeof InviteRsvpRoute>;

/** Why an invite cannot be answered or added here; "Open in your calendar" is offered instead. */
export const INVITE_REFUSALS = [
  /** No answer by mail or import for an unverified invite. */
  'unverified',
  'unreadable',
  /** Only REQUESTs are answered or added. */
  'not_a_request',
  /** The user is not among the invite's attendees. */
  'not_invited',
  'cancelled',
  /** The mailbox cannot send an iMIP REPLY (Graph, or no send access). */
  'cannot_send',
  /** The invite is already on a calendar (answer it there). */
  'already_linked',
  'calendar_not_writable',
  /** The provider refused the import (an event with this UID exists or was deleted). */
  'import_refused',
] as const;
export const InviteRefusal = z.enum(INVITE_REFUSALS);
export type InviteRefusal = z.infer<typeof InviteRefusal>;

/** `GET /v1/calendar/invites/:id`. */
export const CalendarInviteDetail = z.object({
  invite: CalendarInvite,
  /** The linked event as the provider has it: what "Updated" shows (not the ICS content). */
  event: CalendarEvent.nullable(),
  state: InviteCardState,
  actions: z.object({
    /** How an answer would be sent; null when none is offered here. */
    respond: InviteRsvpRoute.nullable(),
    respondRefusal: InviteRefusal.nullable(),
    /** The provider's event is cancelled (verified invites only): `calendar.event.remove`. */
    remove: z.boolean(),
    /** No linked event: `calendar.invite.add` into a writable calendar (verified REQUESTs). */
    addToCalendar: z.boolean(),
  }),
});
export type CalendarInviteDetail = z.infer<typeof CalendarInviteDetail>;

/** `calendar.invite.respond`: answer from the message; only ever sent on the user's click. */
export const RespondToInvitePayload = z.strictObject({
  inviteId: idSchema('civ'),
  response: RsvpResponse,
  comment: z.string().max(1000).optional(),
  /** Linked event: tell the organizer (default true). An iMIP REPLY always tells them. */
  sendResponse: z.boolean().optional(),
});
export type RespondToInvitePayload = z.infer<typeof RespondToInvitePayload>;

export const RespondToInviteResult = z.object({
  route: InviteRsvpRoute,
  /** `event`: the respond command's result. */
  event: z.lazy(() => CalendarEventCommandResult).nullable(),
  /** `imip`: the reply queued in the send pipeline (shown in Sent once sent). */
  draftId: idSchema('drf').nullable(),
});
export type RespondToInviteResult = z.infer<typeof RespondToInviteResult>;

/** `calendar.invite.add`: "Add to calendar" for an invite without a linked event. */
export const AddInviteToCalendarPayload = z.strictObject({
  inviteId: idSchema('civ'),
  calendarId: idSchema('cal'),
});
export type AddInviteToCalendarPayload = z.infer<typeof AddInviteToCalendarPayload>;

export const AddInviteToCalendarResult = z.object({
  calendarId: idSchema('cal'),
  providerEventId: z.string(),
  /** False when the event was already there (a repeated click). */
  created: z.boolean(),
});
export type AddInviteToCalendarResult = z.infer<typeof AddInviteToCalendarResult>;

// ---------------------------------------------------------------------------------------------
// Instances (read model)

/** At most this many days per instance window. */
export const MAX_INSTANCE_WINDOW_DAYS = 400;

/** One displayed occurrence or single event in a window. */
export const CalendarInstance = z.object({
  instanceKey: InstanceKey,
  /** The stored row: a single, exception or occurrence, or the master for a local expansion. */
  eventId: idSchema('cev'),
  calendarId: idSchema('cal'),
  mailboxId: idSchema('mbx'),
  eventType: CalendarEventType,
  status: EventStatus,
  summary: z.string(),
  location: z.string().nullable(),
  start: EventTime,
  end: EventTime,
  originalStart: EventTime.nullable(),
  recurring: z.boolean(),
  /** False for a series shown only as its first instance. */
  seriesEditable: z.boolean(),
  organizer: EventPerson.nullable(),
  selfResponse: EventResponse.nullable(),
  attendeeCount: z.number().int().nonnegative(),
  conference: EventConference.nullable(),
  transparency: EventTransparency,
  visibility: EventVisibility,
  /** `freeBusyReader` calendars: a busy block without details. */
  busyOnly: z.boolean(),
  /** Read through from the provider outside the stored window (not on the change feed). */
  readThrough: z.boolean(),
  canEdit: z.boolean(),
  pendingFields: z.array(CalendarEventField),
  revision: z.number().int().nonnegative(),
});
export type CalendarInstance = z.infer<typeof CalendarInstance>;

const DAY_MS = 24 * 60 * 60 * 1000;
const windowWithin = (value: { from: string; to: string }) => {
  const span = Date.parse(value.to) - Date.parse(value.from);
  return span > 0 && span <= MAX_INSTANCE_WINDOW_DAYS * DAY_MS;
};
const WINDOW_MESSAGE = `Expected from < to, at most ${MAX_INSTANCE_WINDOW_DAYS} days apart`;

const CalendarIdList = z
  .string()
  .max(4000)
  .transform((value) => value.split(',').filter(Boolean))
  .pipe(z.array(idSchema('cal')).max(100));

/** `GET /v1/calendar/instances?from&to&calendarIds`. */
export const CalendarInstancesQuery = z
  .object({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    /** Comma-separated; all visible calendars when omitted. */
    calendarIds: CalendarIdList.optional(),
  })
  .refine(windowWithin, WINDOW_MESSAGE);
export type CalendarInstancesQuery = z.infer<typeof CalendarInstancesQuery>;

export const CalendarInstancesResponse = z.object({
  instances: z.array(CalendarInstance),
  /** Part of the range needed the provider and it could not be reached (offline). */
  partial: z.boolean(),
});
export type CalendarInstancesResponse = z.infer<typeof CalendarInstancesResponse>;

// ---------------------------------------------------------------------------------------------
// Commands (scope `mailbox`, entity `calendar_event`). They set state, never toggle.

const PlainText = (max: number) => z.string().max(max);

export const EventAttendeeInput = z.object({
  email: z.email().max(320),
  name: z.string().max(200).optional(),
  optional: z.boolean().optional(),
});

const sameKind = (start: EventTime | undefined, end: EventTime | undefined) =>
  start === undefined || end === undefined || isAllDay(start) === isAllDay(end);
const endAfterStart = (start: EventTime | undefined, end: EventTime | undefined) => {
  if (start === undefined || end === undefined) return true;
  if (isAllDay(start) && isAllDay(end)) return end.date > start.date;
  if (!isAllDay(start) && !isAllDay(end))
    return Date.parse(end.instant) > Date.parse(start.instant);
  return false;
};

const EventFieldsShape = z.strictObject({
  summary: PlainText(1024),
  location: PlainText(1024).nullable().optional(),
  /** Plain text; URLs are autolinked on display. */
  description: PlainText(16_384).nullable().optional(),
  start: EventTime,
  end: EventTime,
  recurrence: z.array(RecurrenceLine).max(MAX_RECURRENCE_LINES).nullable().optional(),
  attendees: z.array(EventAttendeeInput).max(MAX_ATTENDEES).optional(),
  reminders: EventReminders.optional(),
  visibility: EventVisibility.optional(),
  transparency: EventTransparency.optional(),
});

export const CalendarEventFields = EventFieldsShape.refine(
  (v) => sameKind(v.start, v.end),
  'Start and end must both be dates or both be times',
).refine((v) => endAfterStart(v.start, v.end), 'End must be after start');
export type CalendarEventFields = z.infer<typeof CalendarEventFields>;

export const CalendarEventPatch = EventFieldsShape.partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change')
  .refine((v) => sameKind(v.start, v.end), 'Start and end must both be dates or both be times')
  .refine((v) => endAfterStart(v.start, v.end), 'End must be after start');
export type CalendarEventPatch = z.infer<typeof CalendarEventPatch>;

/** Google: whether attendees are emailed. Graph always emails (`sendUpdatesChoice: false`). */
export const SendUpdates = z.enum(['all', 'none']);
export type SendUpdates = z.infer<typeof SendUpdates>;

export const EditScope = z.enum(['this', 'following', 'all']);
export type EditScope = z.infer<typeof EditScope>;

const needsInstance = (v: { scope: string; instanceKey?: string | undefined }) =>
  v.scope === 'all' || v.instanceKey !== undefined;
const INSTANCE_MESSAGE = 'instanceKey is required for this or following';

export const CreateCalendarEventPayload = z.strictObject({
  /** Client UUIDv7 id; also the provider idempotency key. */
  id: idSchema('cev'),
  calendarId: idSchema('cal'),
  fields: CalendarEventFields,
  conference: ConferenceProvider.optional(),
  sendUpdates: SendUpdates.optional(),
});
export type CreateCalendarEventPayload = z.infer<typeof CreateCalendarEventPayload>;

export const UpdateCalendarEventPayload = z
  .strictObject({
    eventId: idSchema('cev'),
    instanceKey: InstanceKey.optional(),
    scope: EditScope,
    patch: CalendarEventPatch,
    sendUpdates: SendUpdates.optional(),
  })
  .refine(needsInstance, INSTANCE_MESSAGE);
export type UpdateCalendarEventPayload = z.infer<typeof UpdateCalendarEventPayload>;

export const DeleteCalendarEventPayload = z
  .strictObject({
    eventId: idSchema('cev'),
    instanceKey: InstanceKey.optional(),
    scope: EditScope,
    sendUpdates: SendUpdates.optional(),
    /** Organizer's cancellation message (Graph `cancel`). */
    comment: PlainText(1000).optional(),
  })
  .refine(needsInstance, INSTANCE_MESSAGE);
export type DeleteCalendarEventPayload = z.infer<typeof DeleteCalendarEventPayload>;

export const RespondCalendarEventPayload = z
  .strictObject({
    eventId: idSchema('cev'),
    instanceKey: InstanceKey.optional(),
    scope: z.enum(['this', 'all']),
    response: RsvpResponse,
    comment: PlainText(1000).optional(),
    sendResponse: z.boolean(),
  })
  .refine(needsInstance, INSTANCE_MESSAGE);
export type RespondCalendarEventPayload = z.infer<typeof RespondCalendarEventPayload>;

export const RemoveCalendarEventPayload = z.strictObject({ eventId: idSchema('cev') });

export const CalendarUndoPayload = z.strictObject({
  commandIds: z.array(idSchema('cmd')).min(1).max(50),
});

/** `result` of create, update, delete, respond and remove. */
export const CalendarEventCommandResult = z.object({
  /** The event changed; for "this and following", the new series. */
  eventId: idSchema('cev'),
  instanceKey: InstanceKey.nullable(),
  opIds: z.array(idSchema('ceo')),
  /** Seconds until the provider is called (2, or 10 when attendees will be emailed). */
  dueInSeconds: z.number().int().nonnegative(),
  undoable: z.boolean(),
});
export type CalendarEventCommandResult = z.infer<typeof CalendarEventCommandResult>;

export const CalendarUndoResult = z.object({
  undone: z.number().int().nonnegative(),
  skipped: z.array(z.object({ commandId: idSchema('cmd'), reason: CalendarErrorCode })),
});
export type CalendarUndoResult = z.infer<typeof CalendarUndoResult>;

/** Omitted fields keep their value. */
export const SetCalendarPreferencePayload = z
  .strictObject({
    calendarId: idSchema('cal'),
    visible: z.boolean().optional(),
    color: EventColorKey.nullable().optional(),
    notifications: z.enum(['provider', 'off']).optional(),
    includeInToday: z.boolean().optional(),
    useForAvailability: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 1, 'Nothing to change');
export type SetCalendarPreferencePayload = z.infer<typeof SetCalendarPreferencePayload>;

// ---------------------------------------------------------------------------------------------
// Calendar management (`capabilities.calendarManage`). Each command changes the calendar at the
// provider before it answers; the calendar list then refreshes from the provider.

/** The longest calendar name a create or rename accepts. */
export const CALENDAR_NAME_MAX = 200;
export const CalendarName = z.string().trim().min(1).max(CALENDAR_NAME_MAX);

/** `calendar.calendar.create`: a new calendar in the mailbox's account. */
export const CreateCalendarPayload = z.strictObject({
  mailboxId: idSchema('mbx'),
  name: CalendarName,
});
export type CreateCalendarPayload = z.infer<typeof CreateCalendarPayload>;
export const CreateCalendarResult = z.object({
  mailboxId: idSchema('mbx'),
  providerCalendarId: z.string(),
});
export type CreateCalendarResult = z.infer<typeof CreateCalendarResult>;

/** `calendar.calendar.rename`: calendars the user owns. */
export const RenameCalendarPayload = z.strictObject({
  calendarId: idSchema('cal'),
  name: CalendarName,
});
export type RenameCalendarPayload = z.infer<typeof RenameCalendarPayload>;

/**
 * `calendar.calendar.delete`: a calendar the user owns that is not the account's primary one. Its
 * events are deleted at the provider.
 */
export const DeleteCalendarPayload = z.strictObject({ calendarId: idSchema('cal') });
export type DeleteCalendarPayload = z.infer<typeof DeleteCalendarPayload>;

// ---------------------------------------------------------------------------------------------
// Working hours, context and availability (reads for scheduling and the assistant)

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export const Weekday = z.enum(WEEKDAYS);
export type Weekday = z.infer<typeof Weekday>;

export const TimeRange = z
  .object({ start: CheckInTime, end: CheckInTime })
  .refine((v) => v.end > v.start, 'End must be after start');

/** Per weekday, `HH:MM` ranges in the calendar time zone; a missing day has no working hours. */
export const WorkingHours = z.partialRecord(Weekday, z.array(TimeRange).max(6));
export type WorkingHours = z.infer<typeof WorkingHours>;

export const DEFAULT_WORKING_HOURS: WorkingHours = {
  mon: [{ start: '09:00', end: '17:00' }],
  tue: [{ start: '09:00', end: '17:00' }],
  wed: [{ start: '09:00', end: '17:00' }],
  thu: [{ start: '09:00', end: '17:00' }],
  fri: [{ start: '09:00', end: '17:00' }],
};

/** `GET /v1/calendar/context?threadId=`. */
export const CalendarContextQuery = z.object({ threadId: idSchema('thr') });

export const CalendarContextItem = z.object({
  /** `invite`: the thread's invite UID; `participants`: overlapping people within −7/+14 days. */
  match: z.enum(['invite', 'participants']),
  instance: CalendarInstance,
});

export const CalendarContext = z.object({ items: z.array(CalendarContextItem) });
export type CalendarContext = z.infer<typeof CalendarContext>;

/** `GET /v1/calendar/availability?from&to`. */
export const CalendarAvailabilityQuery = z
  .object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })
  .refine(windowWithin, WINDOW_MESSAGE);

export const BusyBlock = z.object({
  start: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  status: z.enum(['busy', 'tentative', 'oof']),
  eventId: idSchema('cev').optional(),
});
export type BusyBlock = z.infer<typeof BusyBlock>;

export const CalendarAvailability = z.object({
  timeZone: IanaTimeZone,
  workingHours: WorkingHours,
  busy: z.array(BusyBlock),
  /** Part of the range was outside stored data and the provider could not be reached. */
  partial: z.boolean(),
});
export type CalendarAvailability = z.infer<typeof CalendarAvailability>;
