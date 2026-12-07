// SPDX-License-Identifier: AGPL-3.0-only

// Home's shortcut actions (`home.show`, `check_in.now`) run through the page's shortcut engine.
// While Home is open it hands each key to the engine first; a key that ran one of these actions
// (or started a sequence) keeps Home open, any other key dismisses it.

let runs = 0;

/** Called by Home's action handlers. */
export function noteHomeActionRun(): void {
  runs += 1;
}

/** Increases each time a Home action runs; compare before and after a keypress. */
export function homeActionRuns(): number {
  return runs;
}
