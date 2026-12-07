// SPDX-License-Identifier: AGPL-3.0-only

// Today's agenda: the events of the current day in the display zone, as Home's next-event card
// shows them.
import { fromFloating, nextUp, startOfDay, todayAgenda, todayWindow } from '@cophrase/client';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { besideMail } from './beside-mail.ts';
import { displayZone, useCalendarEntries, useCalendarSettings, useNow } from './hooks.ts';

/** Today's agenda in the display zone (Home's next event). */
export function useTodayAgenda() {
  const settings = useCalendarSettings();
  const zone = displayZone(settings);
  const now = useNow(zone);
  const day = startOfDay(now);
  // Recomputed when the day turns over (`day` changes) or the zone does.
  const range = useMemo(() => todayWindow(fromFloating(day, zone) + 1, zone), [zone, day]);
  const store = besideMail().today;
  useEffect(() => store.setWindow(range.from, range.to), [store, range.from, range.to]);
  const snapshot = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getSnapshot(),
  );
  const { entries, ready } = useCalendarEntries();
  const byCalendar = useMemo(
    () => new Map(entries.map((e) => [e.calendar.id as string, e])),
    [entries],
  );
  const items = useMemo(
    () =>
      todayAgenda(snapshot?.instances ?? [], {
        timeZone: zone,
        now,
        day: range.day,
        preferenceOf: (id) => {
          const entry = byCalendar.get(id);
          return (
            entry?.preference ??
            (entry ? { visible: entry.visible, includeInToday: true } : undefined)
          );
        },
        showDeclined: settings.showDeclined,
        showWorkingLocation: settings.showWorkingLocation,
      }),
    [
      snapshot,
      zone,
      now,
      range.day,
      byCalendar,
      settings.showDeclined,
      settings.showWorkingLocation,
    ],
  );
  return {
    zone,
    now,
    day: range.day,
    items,
    next: nextUp(items),
    byCalendar,
    /** Calendar accounts linked (once `ready`). */
    entries,
    offline: snapshot?.offline ?? false,
    loading: !snapshot || snapshot.loading || !ready,
  };
}
