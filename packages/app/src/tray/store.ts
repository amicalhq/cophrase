// SPDX-License-Identifier: AGPL-3.0-only

// The bottom tray's items: minimized drafts and AI conversations. Per device, not synced (each
// device keeps what it was working on), stored in the `cophrase.` localStorage family and
// validated on every read, so a stale or hand-edited value falls back to an empty tray.
import { isId, type Id } from '@cophrase/ids';
import { useSyncExternalStore } from 'react';

export const TRAY_STORAGE_KEY = 'cophrase.tray';
/** The tray holds at most this many items; adding past it drops the oldest. */
export const TRAY_MAX_ITEMS = 12;

export type TrayItem = { kind: 'draft'; id: Id<'drf'> } | { kind: 'ai'; id: string };

const AI_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isTrayItem(value: unknown): value is TrayItem {
  if (typeof value !== 'object' || value === null) return false;
  const { kind, id } = value as { kind?: unknown; id?: unknown };
  if (kind === 'draft') return isId(id, 'drf');
  if (kind === 'ai') return typeof id === 'string' && AI_ID.test(id);
  return false;
}

const sameItem = (a: TrayItem, b: TrayItem) => a.kind === b.kind && a.id === b.id;

/** Valid items from a stored value, without duplicates, capped; [] for anything unreadable. */
export function parseTrayItems(raw: string | null | undefined): TrayItem[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const items: TrayItem[] = [];
  for (const entry of parsed) {
    if (!isTrayItem(entry) || items.some((item) => sameItem(item, entry))) continue;
    items.push({ kind: entry.kind, id: entry.id } as TrayItem);
  }
  return items.slice(-TRAY_MAX_ITEMS);
}

function readStored(): TrayItem[] {
  try {
    return parseTrayItems(globalThis.localStorage?.getItem(TRAY_STORAGE_KEY));
  } catch {
    return [];
  }
}

let items: readonly TrayItem[] = readStored();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function write(next: readonly TrayItem[]): void {
  items = next;
  try {
    globalThis.localStorage?.setItem(TRAY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable (private window): the tray lasts for this page.
  }
  notify();
}

export function getTrayItems(): readonly TrayItem[] {
  return items;
}

/** Adds an item at the end (or leaves it where it is when already there). */
export function addTrayItem(item: TrayItem): void {
  if (!isTrayItem(item) || items.some((existing) => sameItem(existing, item))) return;
  write([...items, item].slice(-TRAY_MAX_ITEMS));
}

export function removeTrayItem(item: TrayItem): void {
  if (!items.some((existing) => sameItem(existing, item))) return;
  write(items.filter((existing) => !sameItem(existing, item)));
}

/** Replaces the whole tray (reordering); invalid items are dropped. */
export function setTrayItems(next: readonly TrayItem[]): void {
  write(parseTrayItems(JSON.stringify(next)));
}

/** Re-reads storage (another tab changed it, or a test reset it). */
export function reloadTrayItems(): void {
  items = readStored();
  notify();
}

export function subscribeTray(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTrayItems(): readonly TrayItem[] {
  return useSyncExternalStore(subscribeTray, getTrayItems, getTrayItems);
}
