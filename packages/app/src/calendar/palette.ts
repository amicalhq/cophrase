// SPDX-License-Identifier: AGPL-3.0-only

// Calendar entries the ⌘K palette lists while the calendar screen is open (show or hide each
// calendar). The calendar's keyboard actions reach the palette through the shortcut engine.
import { useSyncExternalStore } from 'react';

export interface CalendarPaletteEntry {
  id: string;
  label: string;
  detail?: string;
  run: () => void;
}

let entries: readonly CalendarPaletteEntry[] = [];
const listeners = new Set<() => void>();

export function setCalendarPaletteEntries(next: readonly CalendarPaletteEntry[]) {
  const same =
    next.length === entries.length &&
    next.every((e, i) => e.id === entries[i]?.id && e.label === entries[i]?.label);
  entries = next;
  if (same) return;
  for (const listener of listeners) listener();
}

export function useCalendarPaletteEntries(): readonly CalendarPaletteEntry[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => entries,
  );
}
