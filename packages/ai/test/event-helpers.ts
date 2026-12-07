// SPDX-License-Identifier: AGPL-3.0-only

// A scripted calendar for event-relative schedule tests: single events and weekly series expanded
// in their own zone (croner, so a series keeps its local time across DST), moved and cancelled
// occurrences, declines and edits. It answers the two reads the AI module uses with the calendar
// module's shapes and key rules: an occurrence's key is `<masterId>:<original start ISO>`, a moved
// occurrence is listed under its exception row's id with the master's key, a cancelled one is
// left out of the list and reads as `cancelled` by key.
import type {
  CalendarEvent,
  CalendarEventDetail,
  CalendarInstance,
  EventAttendee,
  EventTime,
} from '@cophrase/contracts';
import { newId, type Id } from '@cophrase/ids';
import { Cron } from 'croner';
import type { SkillCalendar } from '../src/skills/index.ts';

export const SELF_EMAIL = 'me@example.test';
const MINUTE = 60_000;

export interface EventSpec {
  summary: string;
  /** Attendees besides the user (emails). */
  attendees?: string[];
  /** Minutes. */
  duration?: number;
  selfResponse?: EventAttendee['response'] | null;
  calendarId?: Id<'cal'>;
  eventType?: CalendarInstance['eventType'];
  busyOnly?: boolean;
  /** The instance list hides the guest list (attendee count 0); the detail has it. */
  hiddenGuests?: boolean;
  description?: string;
  /** Attendees that are rooms. */
  rooms?: string[];
}

interface Single extends EventSpec {
  kind: 'single';
  id: Id<'cev'>;
  start: string | { date: string };
  status: 'confirmed' | 'cancelled';
}

interface Series extends EventSpec {
  kind: 'series';
  id: Id<'cev'>;
  /** croner pattern of the occurrences' local times. */
  pattern: string;
  zone: string;
  /** First occurrence at or after this instant. */
  from: string;
  count: number;
  exceptions: Map<string, { id: Id<'cev'>; start: string; summary?: string }>;
  cancelled: Set<string>;
}

const DEFAULT_CALENDAR = 'cal_01jc0000000000000000000000' as Id<'cal'>;
const MAILBOX = 'mbx_01jc0000000000000000000000' as Id<'mbx'>;

export class FakeEventCalendar implements SkillCalendar {
  private readonly events = new Map<Id<'cev'>, Single | Series>();
  readonly reads = { instances: 0, details: 0 };
  /** Throw on the next reads (a calendar error). */
  failing = false;

  reset(): void {
    this.events.clear();
    this.reads.instances = 0;
    this.reads.details = 0;
    this.failing = false;
    this.onDetail = null;
  }

  addEvent(spec: EventSpec & { start: string | { date: string } }): Id<'cev'> {
    const id = newId('cev');
    this.events.set(id, { ...spec, kind: 'single', id, status: 'confirmed' });
    return id;
  }

  /** A series at `localTime` (HH:MM) on the given croner weekday field, in `zone`. */
  addSeries(
    spec: EventSpec & {
      localTime: string;
      weekdays: string;
      zone: string;
      from: string;
      count: number;
    },
  ): Id<'cev'> {
    const id = newId('cev');
    const [h, m] = spec.localTime.split(':').map(Number);
    this.events.set(id, {
      ...spec,
      kind: 'series',
      id,
      pattern: `${m} ${h} * * ${spec.weekdays}`,
      exceptions: new Map(),
      cancelled: new Set(),
    });
    return id;
  }

  /** The original starts of a series (ISO). */
  occurrences(seriesId: Id<'cev'>): string[] {
    const series = this.events.get(seriesId);
    if (series?.kind !== 'series') throw new Error('not a series');
    const cron = new Cron(series.pattern, { timezone: series.zone, paused: true });
    return cron
      .nextRuns(series.count, new Date(Date.parse(series.from) - 1000))
      .map((d) => d.toISOString());
  }

  moveOccurrence(seriesId: Id<'cev'>, original: string, start: string): Id<'cev'> {
    const series = this.series(seriesId);
    const id = newId('cev');
    series.exceptions.set(new Date(original).toISOString(), { id, start });
    return id;
  }

  cancelOccurrence(seriesId: Id<'cev'>, original: string): void {
    this.series(seriesId).cancelled.add(new Date(original).toISOString());
  }

  move(id: Id<'cev'>, start: string | { date: string }): void {
    const event = this.single(id);
    event.start = start;
  }

  cancel(id: Id<'cev'>): void {
    this.single(id).status = 'cancelled';
  }

  respond(id: Id<'cev'>, response: EventAttendee['response']): void {
    const event = this.events.get(id)!;
    event.selfResponse = response;
  }

  remove(id: Id<'cev'>): void {
    this.events.delete(id);
  }

  private series(id: Id<'cev'>): Series {
    const series = this.events.get(id);
    if (series?.kind !== 'series') throw new Error('not a series');
    return series;
  }

  private single(id: Id<'cev'>): Single {
    const event = this.events.get(id);
    if (event?.kind !== 'single') throw new Error('not a single event');
    return event;
  }

  /** Every instance: [eventId, instanceKey, start, row fields]. */
  private all(): { instance: CalendarInstance; detail: CalendarEventDetail }[] {
    const out: { instance: CalendarInstance; detail: CalendarEventDetail }[] = [];
    for (const event of this.events.values()) {
      if (event.kind === 'single') {
        const detail = detailOf(event, event.id, timeOf(event.start), event.status, null);
        out.push({ instance: instanceOf(detail, event, event.id), detail });
        continue;
      }
      for (const original of this.occurrences(event.id)) {
        if (event.cancelled.has(original)) continue;
        const key = `${event.id}:${original}`;
        const exception = event.exceptions.get(original);
        const detail = exception
          ? detailOf(event, exception.id, timeOf(exception.start), 'confirmed', original, event)
          : detailOf(event, event.id, timeOf(original), 'confirmed', original, event);
        out.push({ instance: instanceOf(detail, event, key), detail });
      }
    }
    return out;
  }

  instances(
    _ctx: { organizationId: Id<'org'>; userId: Id<'usr'> },
    range: { from: Date; to: Date },
  ): Promise<readonly CalendarInstance[]> {
    this.reads.instances += 1;
    if (this.failing) return Promise.reject(new Error('calendar unavailable'));
    const from = range.from.getTime();
    const to = range.to.getTime();
    return Promise.resolve(
      this.all()
        .map(({ instance }) => instance)
        .filter((instance) => startOf(instance.start) < to && endOf(instance.end) > from),
    );
  }

  availability(): Promise<never> {
    return Promise.reject(new Error('not scripted'));
  }

  event(
    _ctx: { organizationId: Id<'org'>; userId: Id<'usr'> },
    eventId: Id<'cev'>,
    instanceKey: string,
  ): Promise<CalendarEventDetail | null> {
    this.reads.details += 1;
    if (this.onDetail) return this.onDetail(eventId).then(() => this.detail(eventId, instanceKey));
    return this.detail(eventId, instanceKey);
  }

  /** Called before each detail read (tests hook races into it). */
  onDetail: ((eventId: Id<'cev'>) => Promise<void>) | null = null;

  private detail(eventId: Id<'cev'>, instanceKey: string): Promise<CalendarEventDetail | null> {
    if (this.failing) return Promise.reject(new Error('calendar unavailable'));
    const event = this.events.get(eventId);
    // A single event (or a cancelled single, which reads as cancelled).
    if (event?.kind === 'single') {
      if (instanceKey !== eventId) return Promise.resolve(null);
      return Promise.resolve(detailOf(event, event.id, timeOf(event.start), event.status, null));
    }
    // An exception row by its own id, or anything by the master's id.
    for (const series of this.events.values()) {
      if (series.kind !== 'series') continue;
      const colon = instanceKey.indexOf(':');
      if (colon < 0 || instanceKey.slice(0, colon) !== series.id) continue;
      const original = new Date(instanceKey.slice(colon + 1)).toISOString();
      const exception = series.exceptions.get(original);
      if (eventId !== series.id && exception?.id !== eventId) continue;
      if (!this.occurrences(series.id).includes(original)) return Promise.resolve(null);
      if (series.cancelled.has(original)) {
        return Promise.resolve(
          detailOf(series, series.id, timeOf(original), 'cancelled', original, series),
        );
      }
      if (exception) {
        return Promise.resolve(
          detailOf(series, exception.id, timeOf(exception.start), 'confirmed', original, series),
        );
      }
      return Promise.resolve(
        detailOf(series, series.id, timeOf(original), 'confirmed', original, series),
      );
    }
    return Promise.resolve(null);
  }
}

function timeOf(start: string | { date: string }): EventTime {
  return typeof start === 'string'
    ? { instant: new Date(start).toISOString(), timeZone: 'UTC' }
    : { date: start.date };
}

function startOf(time: EventTime): number {
  return 'date' in time
    ? Date.parse(`${time.date}T00:00:00Z`) - 14 * 3_600_000
    : Date.parse(time.instant);
}

function endOf(time: EventTime): number {
  return 'date' in time
    ? Date.parse(`${time.date}T00:00:00Z`) + 14 * 3_600_000
    : Date.parse(time.instant);
}

function shift(time: EventTime, minutes: number): EventTime {
  if ('date' in time) {
    const next = new Date(Date.parse(`${time.date}T00:00:00Z`) + 86_400_000);
    return { date: next.toISOString().slice(0, 10) };
  }
  return { ...time, instant: new Date(Date.parse(time.instant) + minutes * MINUTE).toISOString() };
}

function attendeesOf(spec: EventSpec): EventAttendee[] {
  const base = { optional: false, organizer: false, comment: null } as const;
  return [
    ...(spec.selfResponse === null
      ? []
      : [
          {
            ...base,
            email: SELF_EMAIL,
            name: 'Me',
            self: true,
            resource: false,
            response: spec.selfResponse ?? 'accepted',
          },
        ]),
    ...(spec.attendees ?? []).map((email) => ({
      ...base,
      email,
      name: null,
      self: false,
      resource: false,
      response: 'accepted' as const,
    })),
    ...(spec.rooms ?? []).map((email) => ({
      ...base,
      email,
      name: null,
      self: false,
      resource: true,
      response: 'accepted' as const,
    })),
  ];
}

function detailOf(
  spec: EventSpec,
  id: Id<'cev'>,
  start: EventTime,
  status: 'confirmed' | 'cancelled',
  original: string | null,
  series?: Series,
): CalendarEventDetail {
  const event = {
    id,
    calendarId: spec.calendarId ?? DEFAULT_CALENDAR,
    mailboxId: MAILBOX,
    kind: series ? (id === series.id ? 'master' : 'exception') : 'single',
    eventType: spec.eventType ?? 'default',
    providerEventId: `p-${id}`,
    icalUid: null,
    status,
    summary: spec.summary,
    location: null,
    start,
    end: shift(start, spec.duration ?? 30),
    recurrence: null,
    recurringEventId: series && id !== series.id ? series.id : null,
    originalStart: original ? { instant: original, timeZone: 'UTC' } : null,
    organizer: null,
    attendees: attendeesOf(spec),
    selfResponse: spec.selfResponse === null ? null : (spec.selfResponse ?? 'accepted'),
    conference: null,
    reminders: { useDefault: true, overrides: [] },
    visibility: 'default',
    transparency: 'opaque',
    providerDraft: false,
    canEdit: true,
    pendingFields: [],
    revision: 1,
  } as unknown as CalendarEvent;
  return {
    event,
    descriptionHtml: null,
    descriptionText: spec.description ?? null,
    descriptionFormatted: false,
    series: series ? { ...event, id: series.id } : null,
    seriesEditable: true,
  };
}

function instanceOf(
  detail: CalendarEventDetail,
  spec: EventSpec,
  instanceKey: string,
): CalendarInstance {
  const event = detail.event;
  return {
    instanceKey,
    eventId: event.id,
    calendarId: event.calendarId,
    mailboxId: event.mailboxId,
    eventType: event.eventType,
    status: event.status,
    summary: event.summary,
    location: null,
    start: event.start,
    end: event.end,
    originalStart: event.originalStart,
    recurring: event.originalStart !== null,
    seriesEditable: true,
    organizer: null,
    selfResponse: event.selfResponse,
    attendeeCount: spec.hiddenGuests ? 0 : event.attendees.length,
    conference: null,
    transparency: 'opaque',
    visibility: 'default',
    busyOnly: spec.busyOnly ?? false,
    readThrough: false,
    canEdit: true,
    pendingFields: [],
    revision: 1,
  };
}
