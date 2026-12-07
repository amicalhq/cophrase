// SPDX-License-Identifier: AGPL-3.0-only

// Calendar for the fake server, enough for clients to build against before the real module
// lands: a primary calendar per Google and Outlook mailbox, seeded events (a daily series, a
// meeting with guests, an all-day event), the `calendar`, `calendar_event`, `calendar_preference`
// and `calendar_invite` feeds, `GET /v1/calendar/instances` and `GET /v1/calendar/events/:id`,
// and every calendar command, accepted and echoed at once with `pendingFields` set (`settle()`
// plays the provider's echo). Expansion is simplified: `FREQ=DAILY` and `FREQ=WEEKLY` rules with
// `INTERVAL`, `COUNT` and `UNTIL`, in UTC; any other rule shows its first instance only
// (`seriesEditable: false`). Targets and refusals follow the server's commands: "this" on a
// series needs the occurrence in `instanceKey`, a member whose series is gone allows only "this",
// an update "this and following" splits the series (UNTIL on the old one, a new series from the
// occurrence), and a delete "this and following" is refused (`series_not_editable`: end the
// series instead). Refusals carry the calendar code in `details.reason`. Not a reference
// implementation.
import {
  CALENDAR_COMMANDS,
  CALENDAR_ENTITIES,
  CalendarInstancesQuery,
  CalendarUndoPayload,
  CreateCalendarEventPayload,
  DeleteCalendarEventPayload,
  RemoveCalendarEventPayload,
  RespondCalendarEventPayload,
  SetCalendarPreferencePayload,
  CreateCalendarPayload,
  RenameCalendarPayload,
  DeleteCalendarPayload,
  UpdateCalendarEventPayload,
  isAllDay,
  type Calendar,
  type CalendarEvent,
  type CalendarEventCommandResult,
  type CalendarEventDetail,
  type CalendarEventField,
  type CalendarEventPatch,
  type CalendarInstance,
  type CalendarInstancesResponse,
  type CalendarInvite,
  type CalendarPreference,
  type CalendarUndoResult,
  type CommandResponse,
  type ErrorCode,
  type EventAttendee,
  type EventTime,
  type MailProvider,
  type Message,
  AddInviteToCalendarPayload,
  RespondToInvitePayload,
  type AddInviteToCalendarResult,
  type CreateCalendarResult,
  type CalendarContext,
  type CalendarInviteDetail,
  type InviteRefusal,
  type InviteRsvpRoute,
  type RespondToInviteResult,
  type ScopeType,
  type TransportResponse,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';

export interface CalendarHost {
  organizationId: Id<'org'>;
  userId: Id<'usr'>;
  append(change: {
    scopeType: ScopeType;
    scopeId: string;
    entity: string;
    entityId: string;
    op: 'upsert' | 'delete';
    revision: number;
    data?: unknown;
    commandId?: Id<'cmd'>;
  }): string;
  mailboxes(): {
    id: Id<'mbx'>;
    address: string;
    provider?: MailProvider;
    /** Absent: mail and calendar. */
    services?: readonly string[];
    send?: boolean | undefined;
    /** The full calendar scope (`capabilities.calendarManage`). */
    calendarManage?: boolean;
  }[];
  clock(): number;
  /** A thread's messages (the thread context route). */
  threadMessages?(threadId: Id<'thr'>): Message[] | undefined;
  /** A stored user setting value (`calendar` for the default calendar). */
  setting?(key: 'calendar'): unknown;
}

export interface FakeCalendarOptions {
  /** Seed sample events around the server's clock. Default true. */
  seedEvents?: boolean;
}

type Respond = (status: number, body: unknown) => TransportResponse;

const DAY_MS = 86_400_000;
const EVENT_FIELDS_OF_PATCH: Record<keyof CalendarEventPatch, CalendarEventField> = {
  summary: 'summary',
  location: 'location',
  description: 'description',
  start: 'start',
  end: 'end',
  recurrence: 'recurrence',
  attendees: 'attendees',
  reminders: 'reminders',
  visibility: 'visibility',
  transparency: 'transparency',
};

/** Milliseconds of an event time (all-day dates at UTC midnight). */
function msOf(time: EventTime): number {
  return isAllDay(time) ? Date.parse(`${time.date}T00:00:00Z`) : Date.parse(time.instant);
}

function shift(time: EventTime, ms: number): EventTime {
  if (isAllDay(time)) {
    return { date: new Date(msOf(time) + ms).toISOString().slice(0, 10) };
  }
  return { instant: new Date(msOf(time) + ms).toISOString(), timeZone: time.timeZone };
}

/** The UTC ISO or date form instance keys use. */
function keyOf(time: EventTime): string {
  return isAllDay(time) ? time.date : new Date(msOf(time)).toISOString();
}

interface SimpleRule {
  stepMs: number;
  count: number | null;
  until: number | null;
}

/** DAILY/WEEKLY with INTERVAL, COUNT, UNTIL only; anything else is not expanded here. */
function simpleRule(recurrence: readonly string[] | null): SimpleRule | null {
  if (!recurrence || recurrence.length !== 1) return null;
  const line = recurrence[0]!;
  if (!line.startsWith('RRULE:')) return null;
  const parts = new Map(
    line
      .slice(6)
      .split(';')
      .map((part) => part.split('=') as [string, string]),
  );
  const freq = parts.get('FREQ');
  const known = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL']);
  if ((freq !== 'DAILY' && freq !== 'WEEKLY') || [...parts.keys()].some((k) => !known.has(k))) {
    return null;
  }
  const interval = Number(parts.get('INTERVAL') ?? 1);
  const untilRaw = parts.get('UNTIL');
  const until = untilRaw
    ? Date.parse(
        untilRaw.replace(
          /^(\d{4})(\d{2})(\d{2})(T(\d{2})(\d{2})(\d{2})Z?)?$/,
          (_m, y, mo, d, t, h, mi, s) =>
            t ? `${y}-${mo}-${d}T${h}:${mi}:${s}Z` : `${y}-${mo}-${d}T23:59:59Z`,
        ),
      )
    : null;
  return {
    stepMs: (freq === 'DAILY' ? 1 : 7) * DAY_MS * Math.max(1, interval),
    count: parts.has('COUNT') ? Number(parts.get('COUNT')) : null,
    until: until !== null && Number.isFinite(until) ? until : null,
  };
}

export class FakeCalendar {
  readonly #host: CalendarHost;
  readonly #options: FakeCalendarOptions;
  readonly #calendars = new Map<Id<'cal'>, Calendar>();
  readonly #events = new Map<Id<'cev'>, CalendarEvent>();
  /** The last revision each event id had on the feed, deletes included. */
  readonly #revisions = new Map<Id<'cev'>, number>();
  readonly #descriptions = new Map<Id<'cev'>, string | null>();
  readonly #preferences = new Map<Id<'cal'>, CalendarPreference>();
  readonly #invites = new Map<Id<'civ'>, CalendarInvite>();
  readonly #seeded = new Set<Id<'mbx'>>();
  /** Pre-images per command, for undo. */
  readonly #undo = new Map<Id<'cmd'>, Array<{ id: Id<'cev'>; before: CalendarEvent | null }>>();

  constructor(host: CalendarHost, options: FakeCalendarOptions = {}) {
    this.#host = host;
    this.#options = options;
  }

  // ---- Seed and inspection -------------------------------------------------------------------

  #seed(): void {
    for (const mailbox of this.#host.mailboxes()) {
      if (this.#seeded.has(mailbox.id)) continue;
      if (mailbox.provider !== 'gmail' && mailbox.provider !== 'microsoft') continue;
      if (mailbox.services && !mailbox.services.includes('calendar')) continue;
      this.#seeded.add(mailbox.id);
      const google = mailbox.provider === 'gmail';
      const calendar: Calendar = {
        id: newId('cal'),
        mailboxId: mailbox.id,
        providerCalendarId: google ? mailbox.address : `AAMk-${mailbox.id}`,
        name: google ? mailbox.address : 'Calendar',
        providerColor: google ? '#9fc6e7' : null,
        timeZone: 'UTC',
        accessRole: 'owner',
        isPrimary: true,
        conferenceTypes: [google ? 'meet' : 'teams'],
        defaultReminders: google ? [{ method: 'popup', minutes: 10 }] : [],
        status: 'ready',
        errorCode: null,
        revision: 1,
      };
      this.#calendars.set(calendar.id, calendar);
      if (this.#options.seedEvents === false) continue;
      const midnight = Math.floor(this.#host.clock() / DAY_MS) * DAY_MS;
      const at = (days: number, hours: number) =>
        ({
          instant: new Date(midnight + days * DAY_MS + hours * 3_600_000).toISOString(),
          timeZone: 'UTC',
        }) as const;
      if (!google) {
        // Outlook gets its own events, so a calendar shown twice is a bug, not seed data.
        this.seedEvent(calendar.id, {
          summary: '1:1 with Kim',
          start: at(0, 11),
          end: at(0, 11.5),
          recurrence: ['RRULE:FREQ=WEEKLY;COUNT=10'],
        });
        this.seedEvent(calendar.id, {
          summary: 'Budget review',
          start: at(1, 16),
          end: at(1, 17),
          organizer: { email: 'lee@example.test', name: 'Lee', self: false },
          attendees: [
            this.#attendee('lee@example.test', 'Lee', 'accepted', { organizer: true }),
            this.#attendee(mailbox.address, null, 'needsAction', { self: true }),
          ],
          selfResponse: 'needsAction',
          canEdit: false,
        });
        this.seedEvent(calendar.id, {
          summary: 'Company holiday',
          start: { date: new Date(midnight + 2 * DAY_MS).toISOString().slice(0, 10) },
          end: { date: new Date(midnight + 3 * DAY_MS).toISOString().slice(0, 10) },
          transparency: 'transparent',
        });
        continue;
      }
      this.seedEvent(calendar.id, {
        summary: 'Standup',
        start: at(0, 9),
        end: at(0, 9.25),
        recurrence: ['RRULE:FREQ=DAILY;COUNT=30'],
      });
      this.seedEvent(calendar.id, {
        summary: 'Design review',
        location: 'Room 4',
        start: at(1, 14),
        end: at(1, 15),
        organizer: { email: 'ana@example.test', name: 'Ana', self: false },
        attendees: [
          this.#attendee('ana@example.test', 'Ana', 'accepted', { organizer: true }),
          this.#attendee(mailbox.address, null, 'needsAction', { self: true }),
        ],
        selfResponse: 'needsAction',
        canEdit: false,
      });
      this.seedEvent(calendar.id, {
        summary: 'Offsite',
        start: { date: new Date(midnight + 3 * DAY_MS).toISOString().slice(0, 10) },
        end: { date: new Date(midnight + 4 * DAY_MS).toISOString().slice(0, 10) },
        transparency: 'transparent',
      });
    }
  }

  #attendee(
    email: string,
    name: string | null,
    response: EventAttendee['response'],
    flags: { self?: boolean; organizer?: boolean } = {},
  ): EventAttendee {
    return {
      email,
      name,
      self: flags.self ?? false,
      response,
      optional: false,
      organizer: flags.organizer ?? false,
      resource: false,
      comment: null,
    };
  }

  get calendars(): Calendar[] {
    this.#seed();
    return [...this.#calendars.values()];
  }

  get events(): CalendarEvent[] {
    this.#seed();
    return [...this.#events.values()];
  }

  event(id: Id<'cev'>): CalendarEvent | undefined {
    return this.#events.get(id);
  }

  /** Adds an event as if synced from the provider (no change appended unless `emit`). */
  seedEvent(
    calendarId: Id<'cal'>,
    fields: Partial<CalendarEvent> & Pick<CalendarEvent, 'summary' | 'start' | 'end'>,
    { description = null, emit = false }: { description?: string | null; emit?: boolean } = {},
  ): CalendarEvent {
    const calendar = this.#calendars.get(calendarId);
    if (!calendar) throw new Error(`No calendar ${calendarId}`);
    const self = this.#host.mailboxes().find((box) => box.id === calendar.mailboxId)?.address ?? '';
    const event: CalendarEvent = {
      id: newId('cev'),
      calendarId,
      mailboxId: calendar.mailboxId,
      kind: fields.recurrence ? 'master' : 'single',
      eventType: 'default',
      providerEventId: `p-${Math.random().toString(36).slice(2, 12)}`,
      icalUid: null,
      status: 'confirmed',
      location: null,
      recurrence: null,
      recurringEventId: null,
      originalStart: null,
      organizer: { email: self, name: null, self: true },
      attendees: [],
      selfResponse: null,
      conference: null,
      reminders: { useDefault: true, overrides: [] },
      visibility: 'default',
      transparency: 'opaque',
      providerDraft: false,
      canEdit: true,
      pendingFields: [],
      revision: 1,
      ...fields,
    };
    this.#descriptions.set(event.id, description);
    if (emit) {
      this.#put(event);
    } else {
      this.#events.set(event.id, event);
      this.#revisions.set(event.id, event.revision);
    }
    return this.#events.get(event.id)!;
  }

  /** Seeds an invitation row for a message (the invite card), appended to the feed. */
  seedInvite(
    invite: Omit<CalendarInvite, 'id' | 'revision' | 'repliedResponse'> &
      Partial<Pick<CalendarInvite, 'repliedResponse'>>,
  ): CalendarInvite {
    const row: CalendarInvite = { repliedResponse: null, ...invite, id: newId('civ'), revision: 1 };
    this.#invites.set(row.id, row);
    this.#host.append({
      scopeType: 'mailbox',
      scopeId: row.mailboxId,
      entity: CALENDAR_ENTITIES.calendarInvite,
      entityId: row.id,
      op: 'upsert',
      revision: row.revision,
      data: row,
    });
    return row;
  }

  /** The provider's echo: clears pending fields (all events, or one) and assigns provider ids. */
  settle(eventId?: Id<'cev'>): void {
    for (const event of [...this.#events.values()]) {
      if (eventId && event.id !== eventId) continue;
      if (event.pendingFields.length === 0 && event.providerEventId !== null) continue;
      this.#put({
        ...event,
        pendingFields: [],
        providerEventId: event.providerEventId ?? `p-${event.id.slice(4, 14)}`,
        revision: event.revision + 1,
      });
    }
  }

  /** The provider cancelled an event (Graph `isCancelled`: the row stays, status cancelled). */
  cancelAtProvider(eventId: Id<'cev'>): void {
    const event = this.#events.get(eventId);
    if (!event) throw new Error(`No event ${eventId}`);
    this.#put({ ...event, status: 'cancelled', revision: event.revision + 1 });
  }

  /** The stored preference of a calendar (undefined: the defaults). */
  preference(calendarId: Id<'cal'>): CalendarPreference | undefined {
    return this.#preferences.get(calendarId);
  }

  get invites(): CalendarInvite[] {
    return [...this.#invites.values()];
  }

  /** iMIP replies queued by `calendar.invite.respond` (what the send pipeline would send). */
  readonly imipReplies: Array<{ inviteId: Id<'civ'>; response: string; draftId: Id<'drf'> }> = [];

  /**
   * After `mail.mailbox.set_services`: calendar off purges the account's calendars and events
   * (deletes on the feed); on reads them again. Returns the last seq appended, if any.
   */
  servicesChanged(mailboxId: Id<'mbx'>): string | undefined {
    const box = this.#host.mailboxes().find((m) => m.id === mailboxId);
    const on = box !== undefined && (!box.services || box.services.includes('calendar'));
    let seq: string | undefined;
    if (!on) {
      for (const event of [...this.#events.values()]) {
        if (event.mailboxId === mailboxId) seq = this.#drop(event);
      }
      for (const calendar of [...this.#calendars.values()]) {
        if (calendar.mailboxId !== mailboxId) continue;
        this.#calendars.delete(calendar.id);
        this.#preferences.delete(calendar.id);
        seq = this.#host.append({
          scopeType: 'mailbox',
          scopeId: mailboxId,
          entity: CALENDAR_ENTITIES.calendar,
          entityId: calendar.id,
          op: 'delete',
          revision: calendar.revision + 1,
        });
      }
      this.#seeded.delete(mailboxId);
      return seq;
    }
    if (this.#seeded.has(mailboxId)) return undefined;
    this.#seed();
    for (const calendar of this.#calendars.values()) {
      if (calendar.mailboxId !== mailboxId) continue;
      seq = this.#host.append({
        scopeType: 'mailbox',
        scopeId: mailboxId,
        entity: CALENDAR_ENTITIES.calendar,
        entityId: calendar.id,
        op: 'upsert',
        revision: calendar.revision,
        data: calendar,
      });
    }
    for (const event of this.#events.values()) {
      if (event.mailboxId === mailboxId) seq = this.#put(event);
    }
    return seq;
  }

  // ---- Invites (the card) ----------------------------------------------------------------------

  /** The linked event in the invite's mailbox: same iCalendar UID (as the server links). */
  #linked(invite: CalendarInvite): CalendarEvent | null {
    if (invite.state !== 'parsed' || !invite.uid) return null;
    if (invite.eventId) {
      const byId = this.#events.get(invite.eventId);
      if (byId) return byId;
    }
    return (
      this.events.find(
        (e) =>
          e.mailboxId === invite.mailboxId &&
          e.icalUid === invite.uid &&
          (e.kind === 'single' || e.kind === 'master'),
      ) ?? null
    );
  }

  /** As the server's `decideInvite` and `inviteDetail`. */
  inviteDetail(id: Id<'civ'>): CalendarInviteDetail | undefined {
    this.#seed();
    const invite = this.#invites.get(id);
    if (!invite) return undefined;
    const linked = this.#linked(invite);
    const shown: CalendarInvite = { ...invite, eventId: linked?.id ?? null };
    const actions = {
      respond: null as InviteRsvpRoute | null,
      respondRefusal: null as InviteRefusal | null,
    };
    if (invite.state !== 'parsed') {
      return {
        invite: shown,
        event: null,
        state: 'unreadable',
        actions: {
          respond: null,
          respondRefusal: 'unreadable',
          remove: false,
          addToCalendar: false,
        },
      };
    }
    const providerCancelled = linked !== null && linked.status === 'cancelled';
    const same = (a: { email: string } | null, b: { email: string } | null) =>
      a !== null && b !== null && a.email.toLowerCase() === b.email.toLowerCase();
    const hasEarlier = [...this.#invites.values()].some(
      (other) =>
        other.id !== invite.id &&
        other.mailboxId === invite.mailboxId &&
        other.uid === invite.uid &&
        other.method === 'REQUEST' &&
        other.sequence < invite.sequence &&
        same(other.organizer, invite.organizer),
    );
    let state: CalendarInviteDetail['state'] = 'invitation';
    if (invite.method === 'REPLY') state = 'reply';
    else if (invite.method === 'COUNTER') state = 'counter';
    else if (invite.method === 'PUBLISH') state = 'published';
    else if (invite.verified && providerCancelled) state = 'cancelled';
    else if (invite.verified && linked && invite.method === 'REQUEST' && hasEarlier)
      state = 'updated';
    const remove = state === 'cancelled' && linked !== null && linked.organizer?.self !== true;
    const box = this.#host.mailboxes().find((m) => m.id === invite.mailboxId);
    const canImip = box?.provider === 'gmail' || (box?.provider === 'imap' && box.send === true);
    if (invite.method !== 'REQUEST') actions.respondRefusal = 'not_a_request';
    else if (linked) {
      if (providerCancelled) actions.respondRefusal = 'cancelled';
      else if (linked.selfResponse === null || linked.organizer?.self === true)
        actions.respondRefusal = 'not_invited';
      else actions.respond = 'event';
    } else if (!invite.verified) actions.respondRefusal = 'unverified';
    else if (invite.selfResponse === null) actions.respondRefusal = 'not_invited';
    else if (!canImip) actions.respondRefusal = 'cannot_send';
    else actions.respond = 'imip';
    const writable = this.calendars.some(
      (c) => c.accessRole === 'owner' || c.accessRole === 'writer',
    );
    return {
      invite: shown,
      event: linked,
      state,
      actions: {
        ...actions,
        remove,
        addToCalendar:
          invite.verified && invite.method === 'REQUEST' && linked === null && writable,
      },
    };
  }

  /** `GET /v1/calendar/context`: the thread's invite UIDs, then participants within −7/+14 days. */
  context(threadId: Id<'thr'>): CalendarContext | undefined {
    const messages = this.#host.threadMessages?.(threadId);
    if (!messages) return undefined;
    const messageIds = new Set(messages.map((m) => m.id));
    const uids = new Set(
      [...this.#invites.values()]
        .filter((invite) => messageIds.has(invite.messageId) && invite.uid)
        .map((invite) => invite.uid!),
    );
    const own = new Set(this.#host.mailboxes().map((m) => m.address.toLowerCase()));
    const people = new Set<string>();
    for (const message of messages) {
      for (const person of [message.from, ...message.to, ...message.cc]) {
        const email = person?.email.toLowerCase();
        if (email && !own.has(email)) people.add(email);
      }
    }
    const now = this.#host.clock();
    const window = this.instances(now - 7 * DAY_MS, now + 14 * DAY_MS);
    const items: CalendarContext['items'] = [];
    const seen = new Set<string>();
    for (const instance of window) {
      const event = this.#events.get(instance.eventId);
      const master = event?.recurringEventId ? this.#events.get(event.recurringEventId) : event;
      if (master?.icalUid && uids.has(master.icalUid) && !seen.has(master.id)) {
        seen.add(master.id);
        items.push({ match: 'invite', instance });
      }
    }
    for (const instance of window) {
      if (items.length >= 5) break;
      const event = this.#events.get(instance.eventId);
      if (!event || seen.has(event.id) || instance.status === 'cancelled') continue;
      const emails = [event.organizer, ...event.attendees]
        .map((p) => p?.email.toLowerCase())
        .filter((email): email is string => Boolean(email));
      if (emails.some((email) => people.has(email))) {
        seen.add(event.id);
        items.push({ match: 'participants', instance });
      }
    }
    return { items };
  }

  /** `GET /v1/calendar/default-calendar`: the setting while writable, else the first writable primary. */
  defaultCalendarId(): Id<'cal'> | null {
    const writable = this.calendars.filter(
      (c) => c.accessRole === 'owner' || c.accessRole === 'writer',
    );
    const chosen = (this.#host.setting?.('calendar') as { defaultCalendarId?: string } | undefined)
      ?.defaultCalendarId;
    const set = writable.find((c) => c.id === chosen);
    return (set ?? writable.find((c) => c.isPrimary))?.id ?? null;
  }

  /**
   * The next revision for an event id: one more than any revision it ever had, tombstones
   * included, so an undone delete comes back newer than its delete and clients apply it.
   */
  #nextRevision(id: Id<'cev'>, at: number): number {
    const next = Math.max(at, (this.#revisions.get(id) ?? 0) + 1);
    this.#revisions.set(id, next);
    return next;
  }

  #put(event: CalendarEvent, commandId?: Id<'cmd'>): string {
    const row = { ...event, revision: this.#nextRevision(event.id, event.revision) };
    this.#events.set(row.id, row);
    return this.#host.append({
      scopeType: 'mailbox',
      scopeId: row.mailboxId,
      entity: CALENDAR_ENTITIES.calendarEvent,
      entityId: row.id,
      op: 'upsert',
      revision: row.revision,
      data: row,
      ...(commandId ? { commandId } : {}),
    });
  }

  #drop(event: CalendarEvent, commandId?: Id<'cmd'>): string {
    this.#events.delete(event.id);
    return this.#host.append({
      scopeType: 'mailbox',
      scopeId: event.mailboxId,
      entity: CALENDAR_ENTITIES.calendarEvent,
      entityId: event.id,
      op: 'delete',
      revision: this.#nextRevision(event.id, event.revision + 1),
      ...(commandId ? { commandId } : {}),
    });
  }

  // ---- Snapshots -----------------------------------------------------------------------------

  snapshotRows(entity: string, scopeType: string, scopeId: string) {
    const rows = <T extends { revision: number }>(list: T[], id: (row: T) => string) =>
      list.map((row) => ({ entityId: id(row), revision: row.revision, data: row }));
    switch (entity) {
      case CALENDAR_ENTITIES.calendar:
        return scopeType === 'mailbox'
          ? rows(
              this.calendars.filter((row) => row.mailboxId === scopeId),
              (row) => row.id,
            )
          : [];
      case CALENDAR_ENTITIES.calendarEvent:
        return scopeType === 'mailbox'
          ? rows(
              this.events.filter((row) => row.mailboxId === scopeId),
              (row) => row.id,
            )
          : [];
      case CALENDAR_ENTITIES.calendarInvite:
        return scopeType === 'mailbox'
          ? rows(
              [...this.#invites.values()].filter((row) => row.mailboxId === scopeId),
              (row) => row.id,
            )
          : [];
      case CALENDAR_ENTITIES.calendarPreference:
        return scopeType === 'user' && scopeId === this.#host.userId
          ? rows([...this.#preferences.values()], (row) => row.calendarId)
          : [];
      default:
        return undefined;
    }
  }

  // ---- Instances -----------------------------------------------------------------------------

  #instance(event: CalendarEvent, extra: Partial<CalendarInstance> = {}): CalendarInstance {
    const calendar = this.#calendars.get(event.calendarId);
    return {
      instanceKey: event.id,
      eventId: event.id,
      calendarId: event.calendarId,
      mailboxId: event.mailboxId,
      eventType: event.eventType,
      status: event.status,
      summary: event.summary,
      location: event.location,
      start: event.start,
      end: event.end,
      originalStart: event.originalStart,
      recurring: event.recurringEventId !== null,
      seriesEditable: true,
      organizer: event.organizer,
      selfResponse: event.selfResponse,
      attendeeCount: event.attendees.length,
      conference: event.conference,
      transparency: event.transparency,
      visibility: event.visibility,
      busyOnly: calendar?.accessRole === 'freeBusyReader',
      readThrough: false,
      canEdit: event.canEdit,
      pendingFields: event.pendingFields,
      revision: event.revision,
      ...extra,
    };
  }

  instances(from: number, to: number, calendarIds?: readonly Id<'cal'>[]): CalendarInstance[] {
    this.#seed();
    const wanted = (event: CalendarEvent) =>
      !calendarIds || calendarIds.length === 0 || calendarIds.includes(event.calendarId);
    const overlaps = (start: EventTime, end: EventTime) => msOf(start) < to && msOf(end) > from;
    const result: CalendarInstance[] = [];
    const events = this.events.filter(wanted);
    for (const event of events) {
      if (event.kind === 'single' && overlaps(event.start, event.end)) {
        result.push(this.#instance(event));
      }
      // An exception whose series is gone is shown on its own, keyed as the server keys it
      // (`<series id>:<original start>`, still `recurring`); only "this" can change it.
      const orphan =
        event.kind === 'exception' &&
        (event.recurringEventId === null || !this.#events.has(event.recurringEventId));
      if (orphan && overlaps(event.start, event.end)) {
        result.push(
          this.#instance(event, {
            instanceKey: event.originalStart
              ? `${event.recurringEventId ?? event.id}:${keyOf(event.originalStart)}`
              : event.id,
            recurring: true,
          }),
        );
      }
      if (event.kind !== 'master') continue;
      const members = events.filter((e) => e.recurringEventId === event.id && e.originalStart);
      const replaced = new Map(members.map((e) => [keyOf(e.originalStart!), e]));
      const rule = simpleRule(event.recurrence);
      const length = msOf(event.end) - msOf(event.start);
      const limit = rule ? (rule.count ?? Number.POSITIVE_INFINITY) : 1;
      for (let n = 0; n < limit; n += 1) {
        const startMs = msOf(event.start) + n * (rule?.stepMs ?? 0);
        if (startMs >= to || (rule?.until !== null && rule && startMs > rule.until)) break;
        const start = shift(event.start, n * (rule?.stepMs ?? 0));
        const end = shift(start, length);
        const key = keyOf(start);
        const member = replaced.get(key);
        if (member?.kind === 'cancelled') continue;
        const shown = member ?? event;
        const showStart = member ? member.start : start;
        const showEnd = member ? member.end : end;
        if (!overlaps(showStart, showEnd)) continue;
        result.push(
          this.#instance(shown, {
            instanceKey: `${event.id}:${key}`,
            eventId: shown.id,
            start: showStart,
            end: showEnd,
            originalStart: start,
            recurring: true,
            seriesEditable: rule !== null,
          }),
        );
      }
    }
    return result.sort((a, b) => msOf(a.start) - msOf(b.start));
  }

  // ---- Routes --------------------------------------------------------------------------------

  handle(method: string, url: URL, respond: Respond): TransportResponse | undefined {
    if (method !== 'GET' || !url.pathname.startsWith('/v1/calendar/')) return undefined;
    if (url.pathname === '/v1/calendar/instances') {
      const p = CalendarInstancesQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!p.success) return respond(400, { code: 'bad_request', message: 'Invalid query' });
      const response: CalendarInstancesResponse = {
        instances: this.instances(
          Date.parse(p.data.from),
          Date.parse(p.data.to),
          p.data.calendarIds,
        ),
        partial: false,
      };
      return respond(200, response);
    }
    const inviteMatch = /^\/v1\/calendar\/invites\/(civ_[0-9a-z]{26})$/.exec(url.pathname);
    if (inviteMatch) {
      const found = this.inviteDetail(inviteMatch[1] as Id<'civ'>);
      return found
        ? respond(200, found)
        : respond(404, { code: 'not_found', message: 'Invitation not found' });
    }
    if (url.pathname === '/v1/calendar/context') {
      const threadId = url.searchParams.get('threadId') ?? '';
      const found = /^thr_[0-9a-z]{26}$/.test(threadId)
        ? this.context(threadId as Id<'thr'>)
        : undefined;
      return found
        ? respond(200, found)
        : respond(404, { code: 'not_found', message: 'Thread not found' });
    }
    if (url.pathname === '/v1/calendar/default-calendar') {
      this.#seed();
      return respond(200, { calendarId: this.defaultCalendarId() });
    }
    const detail = /^\/v1\/calendar\/events\/(cev_[0-9a-z]{26})$/.exec(url.pathname);
    if (detail) {
      this.#seed();
      const event = this.#events.get(detail[1] as Id<'cev'>);
      if (!event) return respond(404, { code: 'not_found', message: 'No such event' });
      const series = event.recurringEventId
        ? (this.#events.get(event.recurringEventId) ?? null)
        : null;
      const master = event.kind === 'master' ? event : series;
      const text = this.#descriptions.get(event.id) ?? null;
      const response: CalendarEventDetail = {
        event,
        descriptionHtml: text === null ? null : `<p>${escapeHtml(text)}</p>`,
        descriptionText: text,
        descriptionFormatted: false,
        series,
        seriesEditable: master ? simpleRule(master.recurrence) !== null : true,
      };
      return respond(200, response);
    }
    return undefined;
  }

  // ---- Commands ------------------------------------------------------------------------------

  command(command: { id: Id<'cmd'>; type: string; payload: unknown }): CommandResponse | undefined {
    const types: readonly string[] = Object.values(CALENDAR_COMMANDS);
    if (!types.includes(command.type)) return undefined;
    this.#seed();
    /** A refusal; `reason` is the calendar error code (`details.reason`, as the server sends it). */
    const reject = (code: ErrorCode, message: string, reason?: string): CommandResponse => ({
      id: command.id,
      status: 'rejected',
      error: { code, message, ...(reason ? { details: { reason } } : {}) },
    });
    const preimages: Array<{ id: Id<'cev'>; before: CalendarEvent | null }> = [];
    let seq: string | undefined;
    const put = (event: CalendarEvent) => {
      preimages.push({ id: event.id, before: this.#events.get(event.id) ?? null });
      seq = this.#put(event, command.id);
    };
    const drop = (event: CalendarEvent) => {
      preimages.push({ id: event.id, before: event });
      seq = this.#drop(event, command.id);
    };
    const applied = (result: unknown): CommandResponse => {
      if (preimages.length > 0) this.#undo.set(command.id, preimages);
      return { id: command.id, status: 'applied', ...(seq ? { seq } : {}), result };
    };
    const eventResult = (
      eventId: Id<'cev'>,
      instanceKey: string | null,
      emailsGuests: boolean,
    ): CalendarEventCommandResult => ({
      eventId,
      instanceKey,
      opIds: [newId('ceo')],
      dueInSeconds: emailsGuests ? 10 : 2,
      undoable: true,
    });
    const pending = (event: CalendarEvent, fields: readonly CalendarEventField[]) => [
      ...new Set([...event.pendingFields, ...fields]),
    ];
    /** The row a "this" change lands on: the occurrence's exception, made from the master. */
    const occurrence = (master: CalendarEvent, instanceKey: string): CalendarEvent | null => {
      const original = instanceKey.slice(instanceKey.indexOf(':') + 1);
      const existing = this.events.find(
        (e) =>
          e.recurringEventId === master.id &&
          e.originalStart &&
          keyOf(e.originalStart) === original,
      );
      if (existing) return existing;
      const originalStart: EventTime = /T/.test(original)
        ? { instant: original, timeZone: isAllDay(master.start) ? null : master.start.timeZone }
        : { date: original };
      const length = msOf(master.end) - msOf(master.start);
      return {
        ...master,
        id: newId('cev'),
        kind: 'exception',
        providerEventId: null,
        recurrence: null,
        recurringEventId: master.id,
        originalStart,
        start: originalStart,
        end: shift(originalStart, length),
        pendingFields: [],
        revision: 0,
      };
    };
    /**
     * The row a command changes, as the server resolves it: "all" on a member is its series;
     * "this" on a series needs the occurrence's original start in `instanceKey`; a member whose
     * series is gone allows only "this"; "following" is a split of the series.
     */
    type Target =
      | { row: CalendarEvent }
      | { split: { master: CalendarEvent; original: string } }
      | { refused: CommandResponse };
    const target = (eventId: Id<'cev'>, scope: string, instanceKey: string | undefined): Target => {
      const event = this.#events.get(eventId);
      if (!event) return { refused: reject('not_found', 'Event not found', 'not_found') };
      const at = instanceKey?.indexOf(':') ?? -1;
      const original = instanceKey && at >= 0 ? instanceKey.slice(at + 1) : null;
      if (event.kind === 'single') return { row: event };
      if (original === null && scope !== 'all') {
        if (event.kind === 'master') {
          return {
            refused: reject('bad_request', 'Which occurrence? instanceKey has no original start'),
          };
        }
        return { row: event };
      }
      const master =
        event.kind === 'master'
          ? event
          : event.recurringEventId
            ? this.#events.get(event.recurringEventId)
            : undefined;
      const unavailable = () =>
        reject('bad_request', 'The series is not available here', 'series_not_editable');
      if (scope === 'all') return master ? { row: master } : { refused: unavailable() };
      if (!master) {
        return scope === 'this' && event.kind !== 'master'
          ? { row: event }
          : { refused: unavailable() };
      }
      if (scope === 'following') return { split: { master, original: original! } };
      const member = event.kind !== 'master' ? event : occurrence(master, instanceKey!);
      if (!member || member.kind === 'cancelled') {
        return { refused: reject('not_found', 'Occurrence not found', 'not_found') };
      }
      return { row: member };
    };

    /** The patch's fields applied to a row (attendees reset to unanswered). */
    const patched = (event: CalendarEvent, patch: CalendarEventPatch): CalendarEvent => {
      const { description, attendees, ...rest } = patch;
      if (description !== undefined) this.#descriptions.set(event.id, description);
      return {
        ...event,
        ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)),
        ...(attendees
          ? {
              attendees: attendees.map((a) =>
                this.#attendee(a.email, a.name ?? null, 'needsAction'),
              ),
            }
          : {}),
        kind: rest.recurrence === null && event.kind === 'master' ? 'single' : event.kind,
        pendingFields: pending(
          event,
          (Object.keys(patch) as Array<keyof CalendarEventPatch>).map(
            (k) => EVENT_FIELDS_OF_PATCH[k],
          ),
        ),
        revision: event.revision + 1,
      };
    };

    /**
     * "This and following": the old series ends before the occurrence (UNTIL), a new series
     * starts there with the patch applied. At the first occurrence the whole series changes.
     */
    const split = (
      master: CalendarEvent,
      original: string,
      patch: CalendarEventPatch,
    ): { event: CalendarEvent; instanceKey: string | null } | CommandResponse => {
      const rule = simpleRule(master.recurrence);
      if (!rule) return reject('bad_request', 'Series not editable here', 'series_not_editable');
      const originalStart: EventTime = /T/.test(original)
        ? { instant: original, timeZone: isAllDay(master.start) ? null : master.start.timeZone }
        : { date: original };
      const before = Math.round((msOf(originalStart) - msOf(master.start)) / rule.stepMs);
      if (before <= 0) {
        const whole = patched(master, patch);
        put(whole);
        return { event: whole, instanceKey: null };
      }
      const parts = master
        .recurrence![0]!.slice(6)
        .split(';')
        .filter((part) => !/^(COUNT|UNTIL)=/.test(part));
      const until = new Date(msOf(originalStart) - 1000)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, '');
      put({
        ...master,
        recurrence: [`RRULE:${[...parts, `UNTIL=${until}`].join(';')}`],
        pendingFields: pending(master, ['recurrence']),
        revision: master.revision + 1,
      });
      const tail =
        rule.count !== null
          ? [`COUNT=${rule.count - before}`]
          : master.recurrence![0]!.match(/UNTIL=[^;]+/)
            ? [master.recurrence![0]!.match(/UNTIL=[^;]+/)![0]]
            : [];
      const length = msOf(master.end) - msOf(master.start);
      const start = patch.start ?? originalStart;
      const created: CalendarEvent = {
        ...patched(master, patch),
        id: newId('cev'),
        providerEventId: null,
        start,
        end: patch.end ?? shift(start, length),
        recurrence: [`RRULE:${[...parts, ...tail].join(';')}`],
        revision: 1,
      };
      this.#descriptions.set(created.id, this.#descriptions.get(master.id) ?? null);
      put(created);
      return { event: created, instanceKey: `${created.id}:${keyOf(created.start)}` };
    };

    switch (command.type) {
      case CALENDAR_COMMANDS.createEvent: {
        const p = CreateCalendarEventPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const calendar = this.#calendars.get(p.data.calendarId);
        if (!calendar) return reject('not_found', 'No such calendar');
        if (calendar.accessRole !== 'owner' && calendar.accessRole !== 'writer') {
          return reject('forbidden', 'This calendar is read-only', 'read_only');
        }
        if (this.#events.has(p.data.id)) return reject('conflict', 'Event exists');
        const { fields } = p.data;
        const self =
          this.#host.mailboxes().find((box) => box.id === calendar.mailboxId)?.address ?? '';
        const attendees = (fields.attendees ?? []).map((a) =>
          this.#attendee(a.email, a.name ?? null, 'needsAction'),
        );
        const event: CalendarEvent = {
          id: p.data.id,
          calendarId: calendar.id,
          mailboxId: calendar.mailboxId,
          kind: fields.recurrence ? 'master' : 'single',
          eventType: 'default',
          providerEventId: null,
          icalUid: null,
          status: 'confirmed',
          summary: fields.summary,
          location: fields.location ?? null,
          start: fields.start,
          end: fields.end,
          recurrence: fields.recurrence ?? null,
          recurringEventId: null,
          originalStart: null,
          organizer: { email: self, name: null, self: true },
          attendees,
          selfResponse: null,
          conference: p.data.conference
            ? { provider: p.data.conference, joinUrl: null, pending: true }
            : null,
          reminders: fields.reminders ?? { useDefault: true, overrides: [] },
          visibility: fields.visibility ?? 'default',
          transparency: fields.transparency ?? 'opaque',
          providerDraft: false,
          canEdit: true,
          pendingFields: [
            ...(Object.keys(fields) as Array<keyof CalendarEventPatch>).map(
              (key) => EVENT_FIELDS_OF_PATCH[key],
            ),
            ...(p.data.conference ? (['conference'] as const) : []),
          ],
          revision: 1,
        };
        this.#descriptions.set(event.id, fields.description ?? null);
        put(event);
        return applied(
          eventResult(event.id, null, attendees.length > 0 && p.data.sendUpdates !== 'none'),
        );
      }
      case CALENDAR_COMMANDS.updateEvent: {
        const p = UpdateCalendarEventPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const found = target(p.data.eventId, p.data.scope, p.data.instanceKey);
        if ('refused' in found) return found.refused;
        const { patch } = p.data;
        const member = 'row' in found && found.row.kind !== 'single' && found.row.kind !== 'master';
        if (member && patch.recurrence !== undefined) {
          return reject('bad_request', 'An occurrence cannot repeat', 'invalid_recurrence');
        }
        if ('split' in found) {
          if (!found.split.master.canEdit) return reject('forbidden', 'Read-only', 'read_only');
          const out = split(found.split.master, found.split.original, patch);
          if ('status' in out) return out;
          return applied(
            eventResult(
              out.event.id,
              out.instanceKey,
              out.event.attendees.length > 0 && p.data.sendUpdates !== 'none',
            ),
          );
        }
        const event = found.row;
        if (!event.canEdit) return reject('forbidden', 'Read-only', 'read_only');
        put(patched(event, patch));
        return applied(
          eventResult(
            event.id,
            p.data.instanceKey ?? null,
            event.attendees.length > 0 && p.data.sendUpdates !== 'none',
          ),
        );
      }
      case CALENDAR_COMMANDS.deleteEvent: {
        const p = DeleteCalendarEventPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        if (p.data.scope === 'following') {
          return reject(
            'bad_request',
            'Delete "this and following" by editing the series end',
            'series_not_editable',
          );
        }
        const found = target(p.data.eventId, p.data.scope, p.data.instanceKey);
        if ('refused' in found) return found.refused;
        if (!('row' in found)) return reject('bad_request', 'Invalid scope');
        const event = found.row;
        if (!event.canEdit) return reject('forbidden', 'Read-only', 'read_only');
        if (event.kind === 'exception' || (p.data.scope === 'this' && event.recurringEventId)) {
          // One occurrence: a cancelled member keeps it out of the series.
          put({ ...event, kind: 'cancelled', status: 'cancelled', revision: event.revision + 1 });
        } else {
          for (const member of this.events.filter((e) => e.recurringEventId === event.id)) {
            drop(member);
          }
          drop(event);
        }
        return applied(
          eventResult(
            event.id,
            p.data.instanceKey ?? null,
            event.attendees.length > 0 && p.data.sendUpdates !== 'none',
          ),
        );
      }
      case CALENDAR_COMMANDS.respond: {
        const p = RespondCalendarEventPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const found = target(p.data.eventId, p.data.scope, p.data.instanceKey);
        if ('refused' in found) return found.refused;
        if (!('row' in found)) return reject('bad_request', 'Invalid scope');
        const event = found.row;
        if (!event.attendees.some((a) => a.self)) {
          return reject('forbidden', 'Only an invited attendee can respond', 'read_only');
        }
        put({
          ...event,
          selfResponse: p.data.response,
          attendees: event.attendees.map((a) =>
            a.self ? { ...a, response: p.data.response, comment: p.data.comment ?? null } : a,
          ),
          pendingFields: pending(event, ['response']),
          revision: event.revision + 1,
        });
        return applied(eventResult(event.id, p.data.instanceKey ?? null, p.data.sendResponse));
      }
      case CALENDAR_COMMANDS.removeEvent: {
        const p = RemoveCalendarEventPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const event = this.#events.get(p.data.eventId);
        if (!event) return reject('not_found', 'No such event');
        drop(event);
        return applied(eventResult(event.id, null, false));
      }
      case CALENDAR_COMMANDS.undo: {
        const p = CalendarUndoPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const result: CalendarUndoResult = { undone: 0, skipped: [] };
        for (const commandId of p.data.commandIds) {
          const images = this.#undo.get(commandId);
          if (!images) {
            result.skipped.push({ commandId, reason: 'not_found' });
            continue;
          }
          this.#undo.delete(commandId);
          for (const { id, before } of [...images].reverse()) {
            const current = this.#events.get(id);
            if (before) {
              // `#put` numbers it past every revision the id had, its delete included.
              seq = this.#put(
                { ...before, revision: (current?.revision ?? before.revision) + 1 },
                command.id,
              );
            } else if (current) {
              seq = this.#drop(current, command.id);
            }
          }
          result.undone += 1;
        }
        return { id: command.id, status: 'applied', ...(seq ? { seq } : {}), result };
      }
      case CALENDAR_COMMANDS.respondToInvite: {
        const p = RespondToInvitePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const card = this.inviteDetail(p.data.inviteId);
        if (!card) return reject('not_found', 'Invitation not found');
        if (card.actions.respond === 'event' && card.event) {
          // The linked event's own respond, under this command's id (so undo of this id works).
          const event = card.event;
          const response = this.command({
            id: command.id,
            type: CALENDAR_COMMANDS.respond,
            payload: {
              eventId: event.id,
              scope: event.kind === 'single' || event.kind === 'master' ? 'all' : 'this',
              ...(event.recurringEventId && event.originalStart
                ? { instanceKey: `${event.recurringEventId}:${keyOf(event.originalStart)}` }
                : {}),
              response: p.data.response,
              sendResponse: p.data.sendResponse ?? true,
              ...(p.data.comment ? { comment: p.data.comment } : {}),
            },
          });
          if (!response || response.status !== 'applied') return response;
          const result: RespondToInviteResult = {
            route: 'event',
            event: response.result as CalendarEventCommandResult,
            draftId: null,
          };
          return { ...response, result };
        }
        if (card.actions.respond === 'imip') {
          const draftId = newId('drf');
          this.imipReplies.push({ inviteId: p.data.inviteId, response: p.data.response, draftId });
          // As the server: the answer sent stays on the invite, on the feed.
          const stored = this.#invites.get(p.data.inviteId)!;
          const replied: CalendarInvite = {
            ...stored,
            repliedResponse: p.data.response,
            revision: stored.revision + 1,
          };
          this.#invites.set(replied.id, replied);
          const seq = this.#host.append({
            scopeType: 'mailbox',
            scopeId: replied.mailboxId,
            entity: CALENDAR_ENTITIES.calendarInvite,
            entityId: replied.id,
            op: 'upsert',
            revision: replied.revision,
            data: replied,
            commandId: command.id,
          });
          const result: RespondToInviteResult = { route: 'imip', event: null, draftId };
          return { id: command.id, status: 'applied', seq, result };
        }
        const reason = card.actions.respondRefusal ?? 'not_a_request';
        return reject('conflict', 'This invitation cannot be answered here', reason);
      }
      case CALENDAR_COMMANDS.addInvite: {
        const p = AddInviteToCalendarPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const card = this.inviteDetail(p.data.inviteId);
        if (!card) return reject('not_found', 'Invitation not found');
        const { invite } = card;
        if (invite.state !== 'parsed') return reject('conflict', 'Unreadable', 'unreadable');
        if (invite.method !== 'REQUEST')
          return reject('conflict', 'Not a request', 'not_a_request');
        if (!invite.verified) return reject('conflict', 'Not verified', 'unverified');
        if (card.event) return reject('conflict', 'Already on a calendar', 'already_linked');
        const calendar = this.#calendars.get(p.data.calendarId);
        if (!calendar || (calendar.accessRole !== 'owner' && calendar.accessRole !== 'writer'))
          return reject('forbidden', 'That calendar cannot be written', 'calendar_not_writable');
        if (!invite.start || !invite.end)
          return reject('conflict', 'The invitation has no time', 'import_refused');
        const event = this.seedEvent(calendar.id, {
          summary: invite.summary ?? 'Invitation',
          location: invite.location,
          start: invite.start,
          end: invite.end,
          icalUid: invite.uid,
          organizer: invite.organizer,
          // A plain copy: no attendees, so nobody is emailed.
          attendees: [],
          canEdit: true,
        });
        seq = this.#put(event, command.id);
        if (invite.mailboxId === calendar.mailboxId) {
          const linked: CalendarInvite = {
            ...invite,
            eventId: event.id,
            revision: invite.revision + 1,
          };
          this.#invites.set(linked.id, linked);
          seq = this.#host.append({
            scopeType: 'mailbox',
            scopeId: linked.mailboxId,
            entity: CALENDAR_ENTITIES.calendarInvite,
            entityId: linked.id,
            op: 'upsert',
            revision: linked.revision,
            data: linked,
            commandId: command.id,
          });
        }
        const result: AddInviteToCalendarResult = {
          calendarId: calendar.id,
          providerEventId: event.providerEventId ?? event.id,
          created: true,
        };
        return { id: command.id, status: 'applied', seq, result };
      }
      case CALENDAR_COMMANDS.setPreference: {
        const p = SetCalendarPreferencePayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const calendar = this.#calendars.get(p.data.calendarId);
        if (!calendar) return reject('not_found', 'No such calendar');
        const current = this.#preferences.get(calendar.id) ?? {
          calendarId: calendar.id,
          userId: this.#host.userId,
          visible: true,
          color: null,
          notifications: 'provider' as const,
          includeInToday: true,
          useForAvailability: calendar.accessRole === 'owner',
          revision: 0,
        };
        const { calendarId: _calendarId, ...changes } = p.data;
        const next: CalendarPreference = {
          ...current,
          ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)),
          revision: current.revision + 1,
        };
        this.#preferences.set(calendar.id, next);
        seq = this.#host.append({
          scopeType: 'user',
          scopeId: this.#host.userId,
          entity: CALENDAR_ENTITIES.calendarPreference,
          entityId: calendar.id,
          op: 'upsert',
          revision: next.revision,
          data: next,
          commandId: command.id,
        });
        return { id: command.id, status: 'applied', seq, result: next };
      }
      case CALENDAR_COMMANDS.createCalendar: {
        const p = CreateCalendarPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const box = this.#host.mailboxes().find((m) => m.id === p.data.mailboxId);
        if (!box || (box.provider !== 'gmail' && box.provider !== 'microsoft')) {
          return reject('not_found', 'Account not found');
        }
        if (box.calendarManage === false) {
          return reject(
            'capability_unavailable',
            'Calendar access was not granted',
            'no_write_access',
          );
        }
        const google = box.provider === 'gmail';
        const id = newId('cal');
        const calendar: Calendar = {
          id,
          mailboxId: box.id,
          providerCalendarId: google ? `${id}@group.calendar.google.com` : `AAMk-${id}`,
          name: p.data.name,
          providerColor: null,
          timeZone: 'UTC',
          accessRole: 'owner',
          isPrimary: false,
          conferenceTypes: [google ? 'meet' : 'teams'],
          defaultReminders: [],
          status: 'ready',
          errorCode: null,
          revision: 1,
        };
        this.#calendars.set(id, calendar);
        seq = this.#appendCalendar(calendar, command.id);
        const result: CreateCalendarResult = {
          mailboxId: box.id,
          providerCalendarId: calendar.providerCalendarId,
        };
        return { id: command.id, status: 'applied', seq, result };
      }
      case CALENDAR_COMMANDS.renameCalendar: {
        const p = RenameCalendarPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const calendar = this.#calendars.get(p.data.calendarId);
        if (!calendar) return reject('not_found', 'Calendar not found');
        if (calendar.accessRole !== 'owner') {
          return reject('forbidden', 'Only the owner can rename it', 'read_only');
        }
        const next = { ...calendar, name: p.data.name, revision: calendar.revision + 1 };
        this.#calendars.set(calendar.id, next);
        seq = this.#appendCalendar(next, command.id);
        return { id: command.id, status: 'applied', seq, result: { calendarId: calendar.id } };
      }
      case CALENDAR_COMMANDS.deleteCalendar: {
        const p = DeleteCalendarPayload.safeParse(command.payload);
        if (!p.success) return reject('bad_request', 'Invalid payload');
        const calendar = this.#calendars.get(p.data.calendarId);
        if (!calendar) return reject('not_found', 'Calendar not found');
        if (calendar.accessRole !== 'owner' || calendar.isPrimary) {
          return reject('forbidden', 'This calendar cannot be deleted', 'read_only');
        }
        for (const event of [...this.#events.values()]) {
          if (event.calendarId === calendar.id) this.#drop(event);
        }
        this.#calendars.delete(calendar.id);
        this.#preferences.delete(calendar.id);
        seq = this.#host.append({
          scopeType: 'mailbox',
          scopeId: calendar.mailboxId,
          entity: CALENDAR_ENTITIES.calendar,
          entityId: calendar.id,
          op: 'delete',
          revision: calendar.revision + 1,
          commandId: command.id,
        });
        return { id: command.id, status: 'applied', seq, result: { calendarId: calendar.id } };
      }
      default:
        return undefined;
    }
  }

  #appendCalendar(calendar: Calendar, commandId: Id<'cmd'>): string {
    return this.#host.append({
      scopeType: 'mailbox',
      scopeId: calendar.mailboxId,
      entity: CALENDAR_ENTITIES.calendar,
      entityId: calendar.id,
      op: 'upsert',
      revision: calendar.revision,
      data: calendar,
      commandId,
    });
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
