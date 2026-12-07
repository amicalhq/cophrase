// SPDX-License-Identifier: AGPL-3.0-only

// The user's own palette skills as ⌘K palette entries, published by the open thread's AI row
// (they run on that thread, their result in its skill card) and cleared when it closes.
import { useSyncExternalStore } from 'react';

export interface SkillPaletteEntry {
  id: string;
  label: string;
  detail?: string;
  run: () => void;
}

let entries: readonly SkillPaletteEntry[] = [];
const listeners = new Set<() => void>();

export function setSkillPaletteEntries(next: readonly SkillPaletteEntry[]) {
  const same =
    next.length === entries.length &&
    next.every((e, i) => e.id === entries[i]?.id && e.label === entries[i]?.label);
  entries = next;
  if (same) return;
  for (const listener of listeners) listener();
}

export function useSkillPaletteEntries(): readonly SkillPaletteEntry[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => entries,
  );
}
