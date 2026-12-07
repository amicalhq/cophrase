// SPDX-License-Identifier: AGPL-3.0-only

// The calendar's undo, offered to the shell's global `undo` action (Z) while the calendar screen
// is open: the shell registers `undo` after any screen does, so screens hand theirs over here.

interface UndoHost {
  available: () => boolean;
  run: () => void;
}

let host: UndoHost | null = null;

export function setCalendarUndo(next: UndoHost | null) {
  host = next;
}

export function calendarUndoAvailable(): boolean {
  return host?.available() ?? false;
}

export function runCalendarUndo(): boolean {
  if (!host?.available()) return false;
  host.run();
  return true;
}
