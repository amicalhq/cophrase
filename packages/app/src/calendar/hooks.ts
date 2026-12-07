// SPDX-License-Identifier: AGPL-3.0-only

import {
  accessLabel,
  calendarColor,
  defaultPreference,
  isWritable,
  systemTimeZone,
  toFloating,
  type WindowSnapshot,
} from '@cophrase/client';
import {
  defaultUserSetting,
  type Calendar,
  type CalendarPreference,
  type EventColorKey,
  type Mailbox,
  type UserSettingValue,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { nearestEventColor } from '@cophrase/theme';
import { useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useSession } from '../data.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { useUserSetting } from '../settings.ts';
import { calendarStore } from './store.ts';

export const CALENDAR_DEFAULTS = defaultUserSetting('calendar');

export function useCalendarSettings(): UserSettingValue<'calendar'> {
  return useUserSetting('calendar', CALENDAR_DEFAULTS).value;
}

/** The display zone: the setting, or the device's. */
export function displayZone(settings: UserSettingValue<'calendar'>): string {
  return settings.timeZone === 'system' ? systemTimeZone() : settings.timeZone;
}

/** Floating "now" in the zone, updated every 30 seconds. */
export function useNow(timeZone: string): number {
  const [now, setNow] = useState(() => toFloating(Date.now(), timeZone));
  useEffect(() => {
    setNow(toFloating(Date.now(), timeZone));
    const timer = setInterval(() => setNow(toFloating(Date.now(), timeZone)), 30_000);
    return () => clearInterval(timer);
  }, [timeZone]);
  return now;
}

export interface CalendarEntry {
  calendar: Calendar;
  preference: CalendarPreference | undefined;
  visible: boolean;
  color: EventColorKey;
  mailbox: Mailbox | undefined;
  /** Account label ("Work"). */
  group: string;
  writable: boolean;
  /** Google asks "Send updates to guests?"; Outlook always emails. */
  sendUpdatesChoice: boolean;
  conferenceLabel: string | null;
  accessLabel: string | null;
}

const CONFERENCE_LABELS = { meet: 'Google Meet', teams: 'Microsoft Teams' } as const;

/** Calendars with their preferences and accounts, in account order. */
export function useCalendarEntries(): { entries: CalendarEntry[]; ready: boolean } {
  const store = calendarStore();
  const session = useSession();
  const { entries: mailboxes } = useMailboxes();
  const { data: calendars, isReady } = useLiveQuery({
    query: (q) => q.from({ calendar: store.calendars }),
  });
  const { data: preferences } = useLiveQuery({
    query: (q) => q.from({ preference: store.preferences }),
  });
  const userId = session.data?.user.id;
  const entries = useMemo(() => {
    const prefs = new Map(preferences.map((p) => [p.calendarId, p]));
    const boxes = new Map(mailboxes.map((m, index) => [m.mailbox.id, { ...m, index }]));
    return calendars
      .map((calendar): CalendarEntry & { order: number } => {
        const preference = prefs.get(calendar.id);
        const box = boxes.get(calendar.mailboxId);
        const effective = preference ?? (userId ? defaultPreference(calendar, userId) : undefined);
        const capability = box?.mailbox.capabilities.calendar;
        const conference = calendar.conferenceTypes[0];
        return {
          calendar,
          preference,
          visible: effective?.visible ?? true,
          color: calendarColor(calendar, preference, nearestEventColor),
          mailbox: box?.mailbox,
          group: box?.name ?? calendar.name,
          writable: isWritable(calendar) && capability?.write !== false,
          sendUpdatesChoice: capability?.sendUpdatesChoice ?? box?.mailbox.provider === 'gmail',
          conferenceLabel: conference ? CONFERENCE_LABELS[conference] : null,
          accessLabel: accessLabel(calendar),
          order: box?.index ?? 1000,
        };
      })
      .sort(
        (a, b) =>
          a.order - b.order ||
          Number(b.calendar.isPrimary) - Number(a.calendar.isPrimary) ||
          a.calendar.name.localeCompare(b.calendar.name),
      );
  }, [calendars, preferences, mailboxes, userId]);
  return { entries, ready: isReady };
}

const EMPTY: WindowSnapshot = {
  from: 0,
  to: 0,
  instances: [],
  loading: true,
  partial: false,
  offline: false,
};

/** The visible window's instances (overlay applied); fetches when the window changes. */
export function useInstanceWindow(from: number, to: number): WindowSnapshot {
  const store = calendarStore().instances;
  useEffect(() => store.setWindow(from, to), [store, from, to]);
  return useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getSnapshot() ?? EMPTY,
  );
}

/** Description and series for the inspector. */
export function useEventDetail(eventId: Id<'cev'> | undefined, revision: number | undefined) {
  return useQuery({
    queryKey: ['calendar', 'event', eventId, revision],
    queryFn: () => calendarStore().read.event(eventId!),
    enabled: eventId !== undefined,
    staleTime: 30_000,
    retry: false,
  });
}
