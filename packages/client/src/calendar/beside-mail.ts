// SPDX-License-Identifier: AGPL-3.0-only

// Calendar beside mail: the invitations feed, the reads the mail screens make (invite card,
// thread context, default calendar, "Connect calendar"), and the pure logic behind the Today
// panel, the invite card and "Schedule meeting".
import {
  CALENDAR_COMMANDS,
  CALENDAR_ENTITIES,
  CalendarContext,
  CalendarInvite,
  CalendarInviteDetail,
  OAuthStartResponse,
  isAllDay,
  type CalendarEvent,
  type CalendarInstance,
  type CalendarPreference,
  type Address,
  type EventTime,
  type InviteRefusal,
  type RsvpResponse,
} from '@cophrase/contracts';
import { idSchema, type Id } from '@cophrase/ids';
import { z } from 'zod';
import { queryString, type ApiClient } from '../api.ts';
import { mailboxScopes } from '../mail/collections.ts';
import { createSyncedCollection, type SyncedCollection } from '../sync/synced-collection.ts';
import { dayKey, fromFloating, startOfDay, toFloating, DAY_MS } from './zone.ts';

export type CalendarInviteCollection = SyncedCollection<CalendarInvite, Id<'civ'>>;

/** Invitations read from mail (`calendar_invite`, scope mailbox), keyed by invite id. */
export function createCalendarInviteCollection(
  api: ApiClient,
  { prefix = 'calendar', gcTime }: { prefix?: string; gcTime?: number } = {},
): CalendarInviteCollection {
  return createSyncedCollection<CalendarInvite, Id<'civ'>>({
    id: `${prefix}-invite`,
    api,
    entity: CALENDAR_ENTITIES.calendarInvite,
    scopes: async () => mailboxScopes(await api.session.get()),
    parse: (data) => CalendarInvite.parse(data),
    getKey: (row) => row.id,
    resyncOnUnknownScope: 'mailbox',
    ...(gcTime === undefined ? {} : { gcTime }),
  });
}

const DefaultCalendarResponse = z.object({ calendarId: idSchema('cal').nullable() });

export interface BesideMailApi {
  /** `GET /v1/calendar/invites/:id`: the card (provider event, state and actions). */
  invite(id: Id<'civ'>): Promise<CalendarInviteDetail>;
  /** `GET /v1/calendar/context?threadId=`: events related to a thread. */
  context(threadId: Id<'thr'>): Promise<CalendarContext>;
  /** `GET /v1/calendar/default-calendar`: where new events go (null: none writable). */
  defaultCalendar(): Promise<Id<'cal'> | null>;
  /**
   * `POST /v1/mail/mailboxes/:id/oauth/calendar/start`: "Connect calendar" for an account whose
   * grant lacks calendar (an incremental consent bound to that account).
   */
  connectCalendar(
    mailboxId: Id<'mbx'>,
    client: 'web' | 'desktop',
    redirectUri?: string,
  ): Promise<z.infer<typeof OAuthStartResponse>>;
}

export function createBesideMailApi(api: ApiClient): BesideMailApi {
  return {
    invite: (id) => api.request(CalendarInviteDetail, 'GET', `/v1/calendar/invites/${id}`),
    context: (threadId) =>
      api.request(CalendarContext, 'GET', `/v1/calendar/context${queryString({ threadId })}`),
    defaultCalendar: async () =>
      (await api.request(DefaultCalendarResponse, 'GET', '/v1/calendar/default-calendar'))
        .calendarId,
    connectCalendar: (mailboxId, client, redirectUri) =>
      api.request(
        OAuthStartResponse,
        'POST',
        `/v1/mail/mailboxes/${mailboxId}/oauth/calendar/start`,
        {
          client,
          ...(redirectUri ? { redirectUri } : {}),
        },
      ),
  };
}

/** The commands the invite card sends (state sets; only ever on the user's click). */
export const inviteCommands = {
  respond: (inviteId: Id<'civ'>, response: RsvpResponse) => ({
    type: CALENDAR_COMMANDS.respondToInvite,
    payload: { inviteId, response },
  }),
  add: (inviteId: Id<'civ'>, calendarId: Id<'cal'>) => ({
    type: CALENDAR_COMMANDS.addInvite,
    payload: { inviteId, calendarId },
  }),
  remove: (eventId: Id<'cev'>) => ({
    type: CALENDAR_COMMANDS.removeEvent,
    payload: { eventId },
  }),
};

// ---------------------------------------------------------------------------------------------
// Today's agenda

export interface AgendaItem {
  instance: CalendarInstance;
  /** Floating wall-clock ms in the display zone. */
  start: number;
  end: number;
  allDay: boolean;
  /** Started and not ended at `now`. */
  current: boolean;
  /** Ended before `now`. */
  past: boolean;
}

export interface TodayWindow {
  /** Instants (ms) of today's midnight and the next one in the display zone. */
  from: number;
  to: number;
  /** Floating ms of today's midnight. */
  day: number;
  /** `YYYY-MM-DD` of today in the display zone. */
  date: string;
}

/** Today in the display zone, as an instant window for the instances read. */
export function todayWindow(nowInstant: number, timeZone: string): TodayWindow {
  const day = startOfDay(toFloating(nowInstant, timeZone));
  return {
    from: fromFloating(day, timeZone),
    to: fromFloating(day + DAY_MS, timeZone),
    day,
    date: dayKey(day),
  };
}

const floatingOf = (time: EventTime, timeZone: string) =>
  isAllDay(time)
    ? Date.parse(`${time.date}T00:00:00Z`)
    : toFloating(Date.parse(time.instant), timeZone);

export interface AgendaOptions {
  timeZone: string;
  /** Floating "now" in the display zone. */
  now: number;
  /** Today's midnight (floating). */
  day: number;
  /** The calendar's preference, or undefined for the defaults (visible, in Today). */
  preferenceOf: (
    calendarId: Id<'cal'>,
  ) => Pick<CalendarPreference, 'visible' | 'includeInToday'> | undefined;
  showDeclined: boolean;
  showWorkingLocation: boolean;
}

/**
 * Today's agenda: calendars the user shows and keeps in Today, without cancelled instances,
 * declined ones (unless shown) and working locations (unless shown); all-day first, then by
 * start. A calendar without a preference row uses the defaults (visible, in Today).
 */
export function todayAgenda(
  instances: readonly CalendarInstance[],
  options: AgendaOptions,
): AgendaItem[] {
  const dayEnd = options.day + DAY_MS;
  const items: AgendaItem[] = [];
  for (const instance of instances) {
    const preference = options.preferenceOf(instance.calendarId);
    if (preference && (!preference.visible || !preference.includeInToday)) continue;
    if (instance.status === 'cancelled') continue;
    if (!options.showDeclined && instance.selfResponse === 'declined') continue;
    if (!options.showWorkingLocation && instance.eventType === 'workingLocation') continue;
    const allDay = isAllDay(instance.start);
    const start = floatingOf(instance.start, options.timeZone);
    const end = Math.max(start, floatingOf(instance.end, options.timeZone));
    // Instances overlapping today only (a window answer can carry neighbours).
    if (!(start < dayEnd && (end > options.day || (end === start && start >= options.day))))
      continue;
    items.push({
      instance,
      start,
      end,
      allDay,
      current: !allDay && start <= options.now && options.now < end,
      past: !allDay && end <= options.now,
    });
  }
  return items.sort(
    (a, b) =>
      Number(b.allDay) - Number(a.allDay) ||
      a.start - b.start ||
      a.end - b.end ||
      a.instance.instanceKey.localeCompare(b.instance.instanceKey),
  );
}

/** The first timed item that has not ended (the "next up" highlight). */
export function nextUp(items: readonly AgendaItem[]): AgendaItem | undefined {
  return items.find((item) => !item.allDay && !item.past);
}

/** `/calendar?event=<instanceKey>&date=<YYYY-MM-DD>` (the agreed link format). */
export function calendarLink(
  instance: Pick<CalendarInstance, 'instanceKey' | 'start'>,
  timeZone: string,
): { event: string; date: string } {
  return {
    event: instance.instanceKey,
    date: dayKey(startOfDay(floatingOf(instance.start, timeZone))),
  };
}

/** A join URL is offered only from the conference data (the server allowlists hosts). */
export function joinUrlOf(instance: Pick<CalendarInstance, 'conference'>): string | null {
  return instance.conference?.joinUrl ?? null;
}

// ---------------------------------------------------------------------------------------------
// Invite card

export type InviteTone = 'default' | 'muted';

export interface InviteCardModel {
  /** "Invitation", "Updated invitation", "Cancelled", ... */
  heading: string;
  /** What the card shows: the provider's event when linked, else the invite's own fields. */
  title: string;
  start: EventTime | null;
  end: EventTime | null;
  location: string | null;
  organizer: string | null;
  /** RSVP buttons, and the current answer. */
  rsvp: { response: CalendarEvent['selfResponse'] } | null;
  /** Why RSVP is not offered, shown instead of the buttons. */
  rsvpNote: string | null;
  remove: boolean;
  addToCalendar: boolean;
  /** The linked event (for "Open in calendar"). */
  eventId: Id<'cev'> | null;
  cancelled: boolean;
  tone: InviteTone;
}

const HEADINGS: Record<CalendarInviteDetail['state'], string> = {
  invitation: 'Invitation',
  updated: 'Updated invitation',
  cancelled: 'Event cancelled',
  reply: 'Reply to your event',
  counter: 'New time proposed',
  published: 'Event',
  unreadable: 'Invitation (could not be read)',
};

const REFUSAL_TEXT: Record<InviteRefusal, string> = {
  unverified: 'This invitation could not be verified, so it can’t be answered from here.',
  unreadable: 'This invitation could not be read.',
  not_a_request: 'Nothing to answer.',
  not_invited: 'You are not among the guests of this invitation.',
  cancelled: 'This event was cancelled.',
  cannot_send: 'Answer it in your calendar: this account can’t send a reply from here.',
  already_linked: 'It is already on your calendar: answer it there.',
  calendar_not_writable: 'Your calendar for this account is read-only.',
  import_refused: 'Your calendar refused to add it.',
};

/**
 * Whether a message shows its invitation card: only a verified invite does. An unverified one
 * shows nothing (no card, no warning); the message itself, with the organizer's own buttons and
 * its `.ics` attachment, still offers the invitation.
 */
export function inviteCardShown(invite: Pick<CalendarInvite, 'verified'>): boolean {
  return invite.verified;
}

export function refusalText(refusal: InviteRefusal): string {
  return REFUSAL_TEXT[refusal];
}

/**
 * What the card shows and offers, straight from the server's decisions: RSVP only when
 * `actions.respond` names a route, Remove and "Add to calendar" only when the server offers
 * them (it never does for an unverified invite), and the provider's event over the mail's
 * content whenever an event is linked. Only verified invites get a card (`inviteCardShown`);
 * the unverified handling here is defence in depth.
 */
export function inviteCardModel(detail: CalendarInviteDetail): InviteCardModel {
  const { invite, event, state, actions } = detail;
  const source = event ?? null;
  const person = source?.organizer ?? invite.organizer;
  const cancelled = invite.verified && state === 'cancelled';
  // A linked event holds the answer; otherwise the one sent by mail from here, else the mail's.
  const response = source ? source.selfResponse : (invite.repliedResponse ?? invite.selfResponse);
  const offerRsvp = actions.respond !== null && state !== 'reply' && state !== 'unreadable';
  // Defence in depth (the server already decides so): an unverified invite never reads as
  // updated or cancelled and never offers Remove or "Add to calendar".
  const shownState =
    !invite.verified && (state === 'updated' || state === 'cancelled') ? 'invitation' : state;
  const refusal =
    !invite.verified && actions.respondRefusal === 'cancelled'
      ? 'unverified'
      : actions.respondRefusal;
  return {
    heading: HEADINGS[shownState],
    title: (source?.summary ?? invite.summary) || '(No title)',
    start: source?.start ?? invite.start,
    end: source?.end ?? invite.end,
    location: source ? source.location : invite.location,
    organizer: person ? (person.name ?? person.email) : null,
    rsvp: offerRsvp ? { response } : null,
    rsvpNote:
      offerRsvp || state === 'reply' || state === 'unreadable' || cancelled
        ? null
        : refusal
          ? REFUSAL_TEXT[refusal]
          : null,
    remove: invite.verified && actions.remove,
    addToCalendar: invite.verified && actions.addToCalendar,
    eventId: event?.id ?? invite.eventId,
    cancelled,
    tone: cancelled || state === 'unreadable' ? 'muted' : 'default',
  };
}

// ---------------------------------------------------------------------------------------------
// Schedule meeting

export interface MeetingSeed {
  title: string;
  attendees: { email: string; name?: string }[];
}

const REPLY_PREFIX = /^\s*((re|fw|fwd|aw|wg|sv|antw|tr)\s*(\[\d+\])?\s*:\s*)+/i;

/** A meeting from a thread: its subject without reply prefixes, everyone but the user. */
export function meetingFromThread(
  subject: string,
  messages: readonly { from: Address | null; to: Address[]; cc: Address[] }[],
  myAddresses: ReadonlySet<string>,
): MeetingSeed {
  const seen = new Map<string, { email: string; name?: string }>();
  for (const message of messages) {
    for (const person of [message.from, ...message.to, ...message.cc]) {
      if (!person?.email) continue;
      const key = person.email.trim().toLowerCase();
      if (!key || myAddresses.has(key) || seen.has(key)) continue;
      seen.set(key, { email: person.email.trim(), ...(person.name ? { name: person.name } : {}) });
    }
  }
  return { title: subject.replace(REPLY_PREFIX, '').trim(), attendees: [...seen.values()] };
}
