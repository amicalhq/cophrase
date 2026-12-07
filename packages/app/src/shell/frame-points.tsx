// SPDX-License-Identifier: AGPL-3.0-only

// How the frame merges what extensions add with its own parts: the sidebar's section list and
// the page area's gate. Kept apart from `shell.tsx` so the order and the wrapping can be tested
// without the frame's providers.
import type { NavItem, NavSection } from '@cophrase/ui';
import type { ReactNode } from 'react';
import type { SidebarItems } from '../extension/types.ts';
import { ExtensionContentGate } from '../extension/use.tsx';

/** The frame's own sections, around the place where extension sections go. */
export interface FrameSectionParts {
  /** The main destinations, the accounts' sections and the other built-in rows above. */
  before: readonly NavSection[];
  /** The Try rows, views, labels and folders. */
  after: readonly NavSection[];
}

const warned = new Set<string>();

const warnedItems = new Set<string>();

/**
 * The frame's own sections with the extensions' rows for them at the start of their rows, in
 * list order. Rows for a section that isn't shown are left out, with a warning once per id.
 */
function withItems(parts: FrameSectionParts, added: readonly SidebarItems[]): FrameSectionParts {
  if (added.length === 0) return parts;
  const bySection = new Map<string, NavItem[]>();
  for (const entry of added) {
    bySection.set(entry.section, [...(bySection.get(entry.section) ?? []), ...entry.items]);
  }
  const fill = (section: NavSection): NavSection => {
    const items = bySection.get(section.id);
    if (!items) return section;
    bySection.delete(section.id);
    return { ...section, items: [...items, ...(section.items ?? [])] };
  };
  const filled = { before: parts.before.map(fill), after: parts.after.map(fill) };
  for (const id of bySection.keys()) {
    if (warnedItems.has(id)) continue;
    warnedItems.add(id);
    console.warn(`Sidebar rows for a section "${id}" that isn't shown; left out.`);
  }
  return filled;
}

/**
 * The sidebar's sections: the frame's own sections (with the extensions' rows for them) before, then every extension's sections in
 * list order, then the frame's sections after. Section ids key the collapsed state and the
 * rendered list, so an extension section whose id is already taken (by the frame or by an
 * earlier extension section) is left out, with a warning once per id.
 */
export function sidebarSections(
  own: FrameSectionParts,
  extension: readonly NavSection[],
  items: readonly SidebarItems[] = [],
): NavSection[] {
  const parts = withItems(own, items);
  if (extension.length === 0) return [...parts.before, ...parts.after];
  const taken = new Set([...parts.before, ...parts.after].map((section) => section.id));
  const added: NavSection[] = [];
  for (const section of extension) {
    if (taken.has(section.id)) {
      if (!warned.has(section.id)) {
        warned.add(section.id);
        console.warn(`A sidebar section with id "${section.id}" is already shown; left out.`);
      }
      continue;
    }
    taken.add(section.id);
    added.push(section);
  }
  return [...parts.before, ...added, ...parts.after];
}

/**
 * The page area of the frame. Outside settings it is wrapped in every extension's
 * `contentGate`; settings pages are never wrapped. With no extension it renders `children` as
 * they are, and a page is not remounted when the path crosses into or out of settings.
 */
export function PageArea({
  inSettings,
  children,
}: {
  inSettings: boolean;
  children: ReactNode;
}): ReactNode {
  return <ExtensionContentGate skip={inSettings}>{children}</ExtensionContentGate>;
}
