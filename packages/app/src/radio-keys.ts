// SPDX-License-Identifier: AGPL-3.0-only

import type { KeyboardEvent } from 'react';

/**
 * Arrow-key movement for a hand-built `role="radiogroup"`: Left/Up and Right/Down move the
 * choice (wrapping), Home and End jump to the ends, and focus follows. Pair it with a roving
 * tab stop: `tabIndex={selected ? 0 : -1}` on each `role="radio"` button.
 */
export function radioGroupKeyDown<T>(
  event: KeyboardEvent<HTMLElement>,
  values: readonly T[],
  current: T,
  select: (value: T) => void,
): void {
  const index = Math.max(0, values.indexOf(current));
  const next =
    event.key === 'ArrowRight' || event.key === 'ArrowDown'
      ? (index + 1) % values.length
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
        ? (index - 1 + values.length) % values.length
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? values.length - 1
            : null;
  if (next === null) return;
  event.preventDefault();
  select(values[next]!);
  event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
}
