// SPDX-License-Identifier: AGPL-3.0-only

// The sidebar's item order and hidden items, which sections are collapsed, and its width.
//
// The layout (`{ order, hidden }`) is kept on this device in local storage, behind a read/write
// handle so the screen code does not depend on where it is stored. Collapsed sections and the
// width are per device too: a width that suits a large display is wrong on a laptop, and a local
// value is there on the first frame.
import { SIDEBAR_WIDTH, clampSidebarWidth } from '@cophrase/ui';
import { useSyncExternalStore } from 'react';

export interface SidebarLayout {
  /** Item ids in display order; items not listed keep their default place after these. */
  order: string[];
  /** Item ids not shown. */
  hidden: string[];
}

export const DEFAULT_SIDEBAR_LAYOUT: SidebarLayout = { order: [], hidden: [] };

export interface SidebarLayoutHandle {
  value: SidebarLayout;
  set: (value: SidebarLayout) => void;
}

function localValue<T>(key: string, parse: (raw: unknown) => T, fallback: T) {
  let value = read();
  const listeners = new Set<() => void>();
  function read(): T {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      return raw ? parse(JSON.parse(raw)) : fallback;
    } catch {
      return fallback;
    }
  }
  return {
    get: () => value,
    set: (next: T) => {
      value = next;
      try {
        globalThis.localStorage?.setItem(key, JSON.stringify(next));
      } catch {
        // Storage unavailable (private window): the choice lasts for this page.
      }
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const strings = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];

/** Ids the sidebar does not list (their screens are reached another way). */
const UNLISTED_IDS = new Set(['briefs', 'activity', 'notes']);
/** Items that belong in the top group, after the inbox. */
const TOP_GROUP_IDS = ['calendar'];
/** The folders group's ids: a top-group item saved after one of these is out of place. */
const FOLDER_IDS = new Set(['sent', 'drafts', 'outbox', 'scheduled', 'all', 'spam', 'trash']);

/**
 * A saved layout fitted to the sidebar's groups: unlisted ids are dropped, and Calendar, when
 * saved below the folders, moves to just after the inbox. Hidden choices carry over as they are.
 * Idempotent.
 */
export function normalizeSidebarLayout(layout: SidebarLayout): SidebarLayout {
  const order = layout.order.filter((id) => !UNLISTED_IDS.has(id));
  const hidden = layout.hidden.filter((id) => !UNLISTED_IDS.has(id));
  const firstFolder = order.findIndex((id) => FOLDER_IDS.has(id));
  const stale =
    firstFolder !== -1 && order.some((id, i) => i > firstFolder && TOP_GROUP_IDS.includes(id));
  if (!stale) return { order, hidden };
  const moved = order.filter((id) => TOP_GROUP_IDS.includes(id));
  const rest = order.filter((id) => !TOP_GROUP_IDS.includes(id));
  const at = rest.indexOf('inbox') + 1; // 0 without the inbox: they lead the group.
  return { order: [...rest.slice(0, at), ...moved, ...rest.slice(at)], hidden };
}

const layoutStore = localValue<SidebarLayout>(
  'cophrase.sidebar',
  (raw) => {
    const object = (raw ?? {}) as Partial<Record<keyof SidebarLayout, unknown>>;
    return normalizeSidebarLayout({ order: strings(object.order), hidden: strings(object.hidden) });
  },
  DEFAULT_SIDEBAR_LAYOUT,
);

const sectionsStore = localValue<readonly string[]>('cophrase.sidebar-sections', strings, []);

export function useSidebarLayout(): SidebarLayoutHandle {
  const value = useSyncExternalStore(layoutStore.subscribe, layoutStore.get);
  return { value, set: layoutStore.set };
}

/** Collapsed section ids, and a setter for one section. */
export function useCollapsedSections(): [ReadonlySet<string>, (id: string, open: boolean) => void] {
  const ids = useSyncExternalStore(sectionsStore.subscribe, sectionsStore.get);
  const set = (id: string, open: boolean) => {
    const current = sectionsStore.get().filter((other) => other !== id);
    sectionsStore.set(open ? current : [...current, id]);
  };
  return [new Set(ids), set];
}

const widthStore = localValue<number>(
  'cophrase.sidebar-width',
  (raw) => clampSidebarWidth(typeof raw === 'number' ? raw : SIDEBAR_WIDTH.default),
  SIDEBAR_WIDTH.default,
);

/** The sidebar's width in CSS px on this device, and a setter (clamped). */
export function useSidebarWidth(): [number, (width: number) => void] {
  const width = useSyncExternalStore(widthStore.subscribe, widthStore.get);
  return [width, (next) => widthStore.set(clampSidebarWidth(next))];
}

/** `items` in the layout's order (unknown ids keep their default place), without hidden ones. */
export function arrange<T extends { id: string }>(
  items: readonly T[],
  layout: SidebarLayout,
  { includeHidden = false }: { includeHidden?: boolean } = {},
): T[] {
  const rank = new Map(layout.order.map((id, index) => [id, index]));
  const hidden = new Set(layout.hidden);
  const ordered = items
    .filter((item) => rank.has(item.id))
    .sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  // Items the layout doesn't know yet (a view turned on later) go to their default index.
  items.forEach((item, index) => {
    if (!rank.has(item.id)) ordered.splice(Math.min(index, ordered.length), 0, item);
  });
  return ordered.filter((item) => includeHidden || !hidden.has(item.id));
}

/** The layout with every group's ids in the given order. */
export function withOrder(
  layout: SidebarLayout,
  groups: readonly (readonly string[])[],
): SidebarLayout {
  return { ...layout, order: groups.flat() };
}

export function withHidden(layout: SidebarLayout, id: string, hidden: boolean): SidebarLayout {
  const rest = layout.hidden.filter((other) => other !== id);
  return { ...layout, hidden: hidden ? [...rest, id] : rest };
}
