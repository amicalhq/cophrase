// SPDX-License-Identifier: AGPL-3.0-only

// The seam for nested pickers in the command palette. The triage layer knows the move
// targets, labels and snooze times; the palette lists them, filters them and reports the
// choice back.
import type { TriageContext } from './triage.ts';

export type PickerKind = 'move' | 'label' | 'snooze';

export const PICKER_ACTIONS = {
  move: 'thread.move',
  label: 'thread.label',
  snooze: 'thread.snooze',
} as const;

export interface PickerOption {
  id: string;
  label: string;
  /** Muted text after the label (a mailbox name, a time). */
  detail?: string;
  /** Heading the option is listed under. */
  group?: string;
  keywords?: readonly string[];
  /** Shown checked (a label already on every target thread). */
  checked?: boolean;
}

/** Implemented by the triage layer and installed with `setPickerHost`. */
export interface PickerHost {
  /** Title of the palette page, e.g. "Move to". */
  title(kind: PickerKind, context: TriageContext): string;
  /** The options for these threads; may load asynchronously. */
  options(
    kind: PickerKind,
    context: TriageContext,
  ): readonly PickerOption[] | Promise<readonly PickerOption[]>;
  /** Applies the chosen option. The palette closes unless `keepOpen` is returned true. */
  choose(
    kind: PickerKind,
    optionId: string,
    context: TriageContext,
  ): void | { keepOpen?: boolean } | Promise<void | { keepOpen?: boolean }>;
}

let host: PickerHost | null = null;
const listeners = new Set<() => void>();

/** Installs the picker host; returns the function that removes it again. */
export function setPickerHost(next: PickerHost | null): () => void {
  host = next;
  for (const listener of listeners) listener();
  return () => {
    if (host !== next) return;
    host = null;
    for (const listener of listeners) listener();
  };
}

export function getPickerHost(): PickerHost | null {
  return host;
}

export function subscribePickerHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
