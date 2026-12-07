// SPDX-License-Identifier: AGPL-3.0-only

// One panel above the tray at a time: each owner (the composer, the AI dock) registers how to
// minimize what it shows, and says when it opened one; the others then minimize. Also where the
// open panel is on screen, so toasts keep clear of it.
import { useSyncExternalStore } from 'react';

export type PanelOwner = 'compose' | 'ai';

const minimizers = new Map<PanelOwner, () => void>();

export function registerPanelOwner(owner: PanelOwner, minimize: () => void): void {
  minimizers.set(owner, minimize);
}

/** `owner` opened a panel: every other owner minimizes its own. */
export function panelOpened(owner: PanelOwner): void {
  for (const [other, minimize] of minimizers) if (other !== owner) minimize();
}

// ---- What toasts keep clear of ------------------------------------------------------------------

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const boxes = new Map<string, Box>();
let snapshot: readonly Box[] = [];
const listeners = new Set<() => void>();

/** Records (or with null, forgets) an area on screen that toasts must not cover. */
export function setKeepClear(id: string, rect: Box | null): void {
  const current = boxes.get(id);
  if (!rect) {
    if (!current) return;
    boxes.delete(id);
  } else {
    const box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    if (
      current &&
      current.left === box.left &&
      current.top === box.top &&
      current.right === box.right &&
      current.bottom === box.bottom
    )
      return;
    boxes.set(id, box);
  }
  snapshot = [...boxes.values()];
  for (const listener of listeners) listener();
}

export function useKeepClear(): readonly Box[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => snapshot,
  );
}

/** Toasts' width (`--width` in the toaster) and their default offsets from the bottom left. */
export const TOAST_WIDTH = 352;
export const TOAST_LEFT = 16;
/** Above the row of tray pills (28 px, 18 px up) with a gap. */
export const TOAST_BOTTOM = 48;
const GAP = 12;
/** Room kept for a stack of toasts above their bottom edge. */
const TOAST_STACK = 140;

/**
 * Where toasts go so they cover none of `boxes`: bottom left above the tray; beside a box at
 * the left when there is room to its right, otherwise above it.
 */
export function toastOffset(
  boxesOnScreen: readonly Box[],
  viewport: { width: number; height: number },
): { left: number; bottom: number } {
  let left = TOAST_LEFT;
  let bottom = TOAST_BOTTOM;
  for (const box of boxesOnScreen) {
    const top = viewport.height - bottom - TOAST_STACK;
    const overlaps =
      box.left < left + TOAST_WIDTH &&
      box.right > left &&
      box.top < viewport.height - bottom &&
      box.bottom > top;
    if (!overlaps) continue;
    if (viewport.width - box.right - GAP >= TOAST_WIDTH + TOAST_LEFT) left = box.right + GAP;
    else bottom = Math.max(bottom, viewport.height - box.top + GAP);
  }
  return { left, bottom };
}
