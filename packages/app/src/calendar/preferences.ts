// SPDX-License-Identifier: AGPL-3.0-only

// Per-calendar preferences (`calendar.preference.set`): a first change inserts the row from the
// defaults (a calendar without a row uses them), later ones update it. Optimistic: the row
// changes at once and rolls back if the server refuses.
import { defaultPreference } from '@cophrase/client';
import type { CalendarPreference } from '@cophrase/contracts';
import type { CalendarEntry } from './hooks.ts';
import { calendarApi, ownCalendar } from './store.ts';

export type PreferencePatch = Partial<
  Pick<
    CalendarPreference,
    'visible' | 'color' | 'notifications' | 'includeInToday' | 'useForAvailability'
  >
>;

export async function setCalendarPreference(
  entry: Pick<CalendarEntry, 'calendar'>,
  patch: PreferencePatch,
): Promise<void> {
  // The calendar's own workspace's collection (several workspaces: the page reads a union).
  const store = ownCalendar(entry.calendar.id);
  const id = entry.calendar.id;
  if (store.preferences.has(id)) {
    await store.preferences
      .update(id, (draft) => {
        Object.assign(draft, patch);
      })
      .when('settled');
    return;
  }
  const session = await calendarApi(id).session.get();
  await store.preferences
    .insert({ ...defaultPreference(entry.calendar, session.user.id), ...patch })
    .when('settled');
}
