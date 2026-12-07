// SPDX-License-Identifier: AGPL-3.0-only

import { IconChevronLeft } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import {
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
} from '../ui/sidebar.tsx';
import { NavItems, type NavItem } from './app-shell.tsx';

export interface SettingsNavGroup {
  id: string;
  label: string;
  items: NavItem[];
  /**
   * Rendered after the group's items. A group shows only when it has items, so content never
   * keeps an otherwise empty group in the sidebar.
   */
  content?: React.ReactNode;
}

/**
 * The sidebar while Settings is open: a way back to the app, then the settings pages in
 * groups. Pass it as the shell's `sidebar`.
 */
export function SettingsSidebar({
  back,
  groups,
}: {
  /** The "Back to app" link element, e.g. a router `<Link to="/" />`. */
  back: React.ReactElement;
  groups: SettingsNavGroup[];
}) {
  return (
    <>
      <SidebarHeader className="px-3 pt-2.5 pb-1">
        {React.cloneElement(
          back,
          {
            className:
              'flex h-7 w-fit items-center gap-2 rounded-md ps-1 pe-2 text-ui font-medium text-fg-secondary outline-none hover:bg-sidebar-accent hover:text-fg focus-visible:ring-2 focus-visible:ring-ring',
            'data-testid': 'settings-back',
          } as React.HTMLAttributes<HTMLElement>,
          <>
            <IconChevronLeft className="size-4 text-fg-tertiary" stroke={1.75} />
            Back to app
          </>,
        )}
      </SidebarHeader>
      <SidebarContent className="pb-3">
        <nav aria-label="Settings">
          {groups
            .filter((group) => group.items.length > 0)
            .map((group) => (
              <SidebarGroup key={group.id} className="px-2 pt-3 pb-0">
                <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
                <SidebarGroupContent>
                  <NavItems items={group.items} />
                  {group.content}
                </SidebarGroupContent>
              </SidebarGroup>
            ))}
        </nav>
      </SidebarContent>
    </>
  );
}

/** One settings page: a centered column with the page title above grouped cards. */
export function SettingsPage({
  title,
  description,
  children,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="settings-page"
      className={cn(
        'mx-auto flex w-full max-w-160 flex-col gap-stack px-gutter pt-8 pb-16 md:pt-12',
        className,
      )}
    >
      <header className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold tracking-tight text-fg">{title}</h2>
        {description ? <p className="text-sm text-fg-secondary">{description}</p> : null}
      </header>
      {children}
    </div>
  );
}
