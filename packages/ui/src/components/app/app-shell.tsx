// SPDX-License-Identifier: AGPL-3.0-only

import {
  IconArrowLeft,
  IconArrowRight,
  IconChevronDown,
  IconChevronRight,
  IconEdit,
  IconLayoutSidebar,
  IconLayoutSidebarLeftCollapse,
  IconSearch,
  type Icon,
} from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Avatar, AvatarFallback, AvatarImage } from '../ui/avatar.tsx';
import { Button } from '../ui/button.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible.tsx';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.tsx';
import { Kbd } from '../ui/kbd.tsx';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  useSidebar,
} from '../ui/sidebar.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';

export interface NavItem {
  id: string;
  label: string;
  /** The item's icon (also used where `leading` can't show, such as Customize). */
  icon: Icon;
  /** Drawn in place of the icon in the sidebar: any mark, such as a workspace icon. */
  leading?: React.ReactNode;
  /** Small marks after the label (a badge, a status). */
  trailing?: React.ReactNode;
  /** Count shown at the end of the row (unread, pending). */
  badge?: React.ReactNode;
  active?: boolean;
  /** Element to render the item as, e.g. a router `<Link to="/" />`. */
  render?: React.ReactElement;
  onSelect?: () => void;
  /** Shown on hover beside the row, e.g. the item's keyboard shortcut. */
  tooltip?: React.ReactNode;
}

/** A titled, collapsible group of sidebar items (or custom content, like the mailboxes). */
export interface NavSection {
  id: string;
  /** Section title; sections without one are always open and show no label. */
  label?: string;
  /** Rich heading shown in place of `label` (which stays its accessible name). */
  heading?: React.ReactNode;
  items?: NavItem[];
  /** Rendered after the items, e.g. the mailbox tree. */
  content?: React.ReactNode;
}

export interface AppShellAccount {
  name: string;
  /** The person's photo. */
  image?: string | null | undefined;
}

/** Back and forward through the app's own pages (the desktop app, which has no browser bar). */
export interface AppShellHistory {
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: () => void;
  onForward: () => void;
  /** Key hints for the tooltips, e.g. ⌘[ and ⌘]. */
  backShortcut?: string;
  forwardShortcut?: string;
}

/** The sidebar's width range, in CSS px, and where it starts and resets to. */
export const SIDEBAR_WIDTH = { min: 200, max: 360, default: 240 } as const;
/** How far one arrow key press moves the sidebar's edge. */
const SIDEBAR_WIDTH_STEP = 16;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_WIDTH.default;
  return Math.round(Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, width)));
}

export interface AppShellProps {
  /** The person using the app; the header's menu (`menu`) opens from their name. */
  account?: AppShellAccount;
  /** Extra entries at the end of the account menu (settings, sidebar customization). */
  menu?: React.ReactNode;
  onSearch?: () => void;
  /** Shortcut hint on the search button. Default ⌘K. */
  searchShortcut?: string;
  onCompose?: () => void;
  /** Sidebar sections, top to bottom. */
  sections?: NavSection[];
  /** Ids of collapsed sections (controlled). */
  collapsedSections?: ReadonlySet<string>;
  onSectionOpenChange?: (id: string, open: boolean) => void;
  /** Replaces the whole sidebar body (e.g. the settings navigation). */
  sidebar?: React.ReactNode;
  /** Rendered at the bottom of the sidebar. */
  footer?: React.ReactNode;
  /** Pills floating over the content frame's bottom right (open drafts, AI). */
  tray?: React.ReactNode;
  /**
   * A band at the top of the sidebar for the window's controls (the desktop app): the macOS
   * traffic lights, then the sidebar toggle, back and forward.
   */
  titleBarInset?: boolean;
  /** Shows back and forward beside the sidebar toggle (the desktop app). */
  history?: AppShellHistory;
  /** Sidebar width in CSS px (controlled); dragging its edge reports the new one. */
  sidebarWidth?: number;
  onSidebarWidthChange?: (width: number) => void;
  /** Shortcut hint on the sidebar toggle. Default ⌘B. */
  sidebarShortcut?: string;
  children: React.ReactNode;
  className?: string;
  defaultOpen?: boolean;
  /** `none` renders the sidebar inline (for previews and the component gallery). */
  sidebarCollapsible?: 'offcanvas' | 'none';
  /**
   * Sidebar frame. `inset` (default) floats the content as a rounded frame on the sidebar
   * surface; `sidebar` is flush with the window edge; `floating` floats the sidebar itself.
   */
  sidebarVariant?: 'sidebar' | 'floating' | 'inset';
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters =
    parts.length > 1 ? `${parts[0]![0]}${parts.at(-1)![0]}` : (parts[0] ?? '?').slice(0, 2);
  return letters.toUpperCase();
}

function AccountMenu({ account, menu }: { account: AppShellAccount; menu?: React.ReactNode }) {
  const mark = (
    <Avatar size="sm" className="size-5">
      {account.image ? <AvatarImage src={account.image} alt="" /> : null}
      <AvatarFallback className="bg-selected text-micro font-semibold text-fg-secondary">
        {initials(account.name)}
      </AvatarFallback>
    </Avatar>
  );
  if (!menu)
    return (
      <div
        data-testid="account-menu"
        className="flex h-7 min-w-0 items-center gap-2 px-1 text-ui font-medium text-fg"
      >
        {mark}
        <span className="truncate">{account.name}</span>
      </div>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <SidebarMenuButton
            className="h-7 w-auto max-w-full min-w-0 shrink gap-2 px-1 font-medium text-fg data-popup-open:bg-sidebar-accent"
            aria-label={`Account: ${account.name}`}
            data-testid="account-menu"
          />
        }
      >
        {mark}
        <span className="truncate">{account.name}</span>
        <IconChevronDown className="size-3! shrink-0 text-fg-tertiary" stroke={2} />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-60" align="start">
        <DropdownMenuGroup>{menu}</DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A quiet icon button for the sidebar header, with a tooltip and an optional key hint. */
export function SidebarIconButton({
  label,
  shortcut,
  children,
  ...props
}: { label: string; shortcut?: string | undefined } & Omit<
  React.ComponentProps<typeof Button>,
  'aria-label'
>) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7 shrink-0 text-fg-secondary hover:bg-sidebar-accent hover:text-fg [&_svg]:size-4"
            aria-label={label}
            {...props}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {shortcut ? <Kbd className="ms-1">{shortcut}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}

function NavItemButton({
  item,
  ...props
}: { item: NavItem } & React.ComponentProps<typeof SidebarMenuButton>) {
  return (
    <SidebarMenuButton
      {...props}
      isActive={item.active}
      aria-current={item.active ? 'page' : undefined}
      className="gap-2 px-2 text-fg-secondary data-active:bg-selected data-active:font-medium data-active:text-fg"
      {...(item.render ? { render: item.render } : {})}
      {...(item.onSelect ? { onClick: item.onSelect } : {})}
    >
      {item.leading !== undefined ? (
        <span className="flex size-4 shrink-0 items-center justify-center">{item.leading}</span>
      ) : (
        <item.icon
          className="text-fg-tertiary group-data-active/menu-button:text-fg"
          stroke={1.75}
        />
      )}
      <span className="truncate">{item.label}</span>
      {item.trailing !== undefined ? (
        <span className="flex shrink-0 items-center gap-1">{item.trailing}</span>
      ) : null}
    </SidebarMenuButton>
  );
}

export function NavItems({ items }: { items: NavItem[] }) {
  return (
    <SidebarMenu className="gap-px">
      {items.map((item) => (
        <SidebarMenuItem key={item.id}>
          {item.tooltip !== undefined ? (
            <Tooltip>
              <TooltipTrigger render={<NavItemButton item={item} />} />
              <TooltipContent side="right">{item.tooltip}</TooltipContent>
            </Tooltip>
          ) : (
            <NavItemButton item={item} />
          )}
          {item.badge !== undefined ? <SidebarMenuBadge>{item.badge}</SidebarMenuBadge> : null}
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}

/** The small caret label that opens and closes a sidebar section. */
export function SectionLabel({
  label,
  open,
  className,
  children,
  ...props
}: { label: string; open: boolean } & React.ComponentProps<typeof CollapsibleTrigger>) {
  return (
    <CollapsibleTrigger
      aria-label={children !== undefined ? label : undefined}
      className={cn(
        'group/section-label flex h-7 w-fit max-w-full min-w-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-fg-tertiary outline-none hover:text-fg-secondary focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
      {...props}
    >
      {children ?? label}
      <IconChevronRight
        aria-hidden
        className={cn(
          'size-3 opacity-0 transition-[transform,opacity] duration-(--cp-duration-fast) group-hover/section-label:opacity-100 group-focus-visible/section-label:opacity-100',
          open && 'rotate-90',
          !open && 'opacity-100',
        )}
        stroke={2}
      />
    </CollapsibleTrigger>
  );
}

function Section({
  section,
  open,
  onOpenChange,
}: {
  section: NavSection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const body = (
    <>
      {section.items && section.items.length > 0 ? <NavItems items={section.items} /> : null}
      {section.content}
    </>
  );
  if (!section.label)
    return (
      <SidebarGroup className="px-2 py-1" data-section={section.id}>
        <SidebarGroupContent>{body}</SidebarGroupContent>
      </SidebarGroup>
    );
  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      render={<SidebarGroup className="px-2 pt-3 pb-1" data-section={section.id} />}
    >
      <SectionLabel label={section.label} open={open}>
        {section.heading}
      </SectionLabel>
      <CollapsibleContent>
        <SidebarGroupContent>{body}</SidebarGroupContent>
      </CollapsibleContent>
    </Collapsible>
  );
}

function hasContent(section: NavSection): boolean {
  return (section.items?.length ?? 0) > 0 || Boolean(section.content);
}

/** Closes the sidebar sheet on narrow windows once a link inside it is followed. */
function CloseOnNavigate({ children }: { children: React.ReactNode }) {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <div
      className="contents"
      onClickCapture={(event) => {
        if (isMobile && (event.target as HTMLElement).closest('a[href],[data-close-sidebar]'))
          setOpenMobile(false);
      }}
    >
      {children}
    </div>
  );
}

/** A quiet icon button of the window's navigation, at the window's top left. */
function WindowNavButton({
  label,
  shortcut,
  children,
  ...props
}: { label: string; shortcut?: string | undefined } & Omit<
  React.ComponentProps<typeof Button>,
  'aria-label'
>) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="size-7 shrink-0 text-fg-tertiary hover:bg-hover hover:text-fg disabled:opacity-40 [&_svg]:size-4"
            aria-label={label}
            {...props}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {shortcut ? <Kbd className="ms-1">{shortcut}</Kbd> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The sidebar toggle (and, in the desktop app, back and forward), fixed at the window's top left
 * whether the sidebar is open or not: after the traffic lights on macOS, at the corner elsewhere.
 * Frame headers leave room for it while the sidebar is closed (`--window-nav-room`).
 */
function WindowNav({
  history,
  shortcut,
}: {
  history?: AppShellHistory | undefined;
  shortcut: string;
}) {
  const { open, isMobile, openMobile, toggleSidebar } = useSidebar();
  const shown = isMobile ? openMobile : open;
  return (
    <div
      data-slot="window-nav"
      data-testid="window-nav"
      className="app-region-no-drag absolute start-3 top-4.25 z-30 flex items-center gap-0.5 titlebar:start-traffic-lights"
    >
      <WindowNavButton
        label={shown ? 'Hide sidebar' : 'Show sidebar'}
        shortcut={shortcut}
        data-sidebar="trigger"
        data-testid="sidebar-toggle"
        onClick={toggleSidebar}
      >
        {shown ? (
          <IconLayoutSidebarLeftCollapse stroke={1.75} />
        ) : (
          <IconLayoutSidebar stroke={1.75} />
        )}
      </WindowNavButton>
      {history ? (
        <>
          <WindowNavButton
            label="Back"
            shortcut={history.backShortcut}
            disabled={!history.canGoBack}
            data-testid="window-back"
            onClick={history.onBack}
          >
            <IconArrowLeft stroke={1.75} />
          </WindowNavButton>
          <WindowNavButton
            label="Forward"
            shortcut={history.forwardShortcut}
            disabled={!history.canGoForward}
            data-testid="window-forward"
            onClick={history.onForward}
          >
            <IconArrowRight stroke={1.75} />
          </WindowNavButton>
        </>
      ) : null}
    </div>
  );
}

/**
 * The sidebar's edge, to drag: a separator the keyboard moves too (arrows, Home, End).
 * Double-click puts the default width back. Hidden while the sidebar is closed or a sheet.
 */
function SidebarResizeHandle({
  width,
  onWidthChange,
  onDrag,
}: {
  width: number;
  /** A settled width: a drag's end, a key, a double-click. */
  onWidthChange: (width: number) => void;
  /** The live width while dragging; null once the drag ends. */
  onDrag: (width: number | null) => void;
}) {
  const { open, isMobile } = useSidebar();
  const drag = React.useRef<{ x: number; width: number; pointer: number; last: number } | null>(
    null,
  );
  const [dragging, setDragging] = React.useState(false);
  if (!open || isMobile) return null;
  const widthAt = (start: { x: number; width: number }, event: React.PointerEvent) => {
    // The handle sits on the sidebar's end: in a right-to-left layout that is its left edge.
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    return clampSidebarWidth(start.width + (event.clientX - start.x) * (rtl ? -1 : 1));
  };
  // A pointer-up ends at its own position: under load its moves can arrive coalesced with it.
  const end = (event?: React.PointerEvent) => {
    const done = drag.current;
    if (!done) return;
    drag.current = null;
    setDragging(false);
    onWidthChange(event && event.pointerId === done.pointer ? widthAt(done, event) : done.last);
    onDrag(null);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuemin={SIDEBAR_WIDTH.min}
      aria-valuemax={SIDEBAR_WIDTH.max}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
      data-slot="sidebar-resize"
      data-testid="sidebar-resize"
      data-dragging={dragging || undefined}
      className="group/resize app-region-no-drag absolute inset-y-0 start-[calc(var(--sidebar-width)-0.25rem)] z-30 hidden w-2 cursor-col-resize touch-none outline-none md:block"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width, pointer: event.pointerId, last: width };
        setDragging(true);
        onDrag(width);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (!start || start.pointer !== event.pointerId) return;
        start.last = widthAt(start, event);
        onDrag(start.last);
      }}
      onPointerUp={end}
      onPointerCancel={() => end()}
      onLostPointerCapture={() => end()}
      onDoubleClick={() => onWidthChange(SIDEBAR_WIDTH.default)}
      onKeyDown={(event) => {
        const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
        const grow = rtl ? 'ArrowLeft' : 'ArrowRight';
        const shrink = rtl ? 'ArrowRight' : 'ArrowLeft';
        const next =
          event.key === grow
            ? width + SIDEBAR_WIDTH_STEP
            : event.key === shrink
              ? width - SIDEBAR_WIDTH_STEP
              : event.key === 'Home'
                ? SIDEBAR_WIDTH.min
                : event.key === 'End'
                  ? SIDEBAR_WIDTH.max
                  : event.key === 'Enter'
                    ? SIDEBAR_WIDTH.default
                    : null;
        if (next === null) return;
        event.preventDefault();
        onWidthChange(clampSidebarWidth(next));
      }}
    >
      <span
        aria-hidden
        className="absolute inset-y-0 start-1/2 w-0.5 -translate-x-1/2 bg-transparent transition-colors group-hover/resize:bg-border-strong group-focus-visible/resize:bg-ring group-data-dragging/resize:bg-brand rtl:translate-x-1/2"
      />
    </div>
  );
}

/**
 * The application frame: a compact sidebar on the base surface (account menu, search, compose,
 * sections) and the content in an inset, rounded frame, with the tray's pills floating over its
 * bottom right.
 */
export function AppShell({
  account,
  menu,
  onSearch,
  searchShortcut = '⌘K',
  onCompose,
  sections = [],
  collapsedSections,
  onSectionOpenChange,
  sidebar,
  footer,
  tray,
  titleBarInset = false,
  history,
  sidebarWidth: sidebarWidthProp,
  onSidebarWidthChange,
  sidebarShortcut = '⌘B',
  children,
  className,
  defaultOpen = true,
  sidebarCollapsible = 'offcanvas',
  sidebarVariant = 'inset',
}: AppShellProps) {
  const [localCollapsed, setLocalCollapsed] = React.useState<ReadonlySet<string>>(new Set());
  const collapsed = collapsedSections ?? localCollapsed;
  const setSectionOpen = (id: string, open: boolean) => {
    if (onSectionOpenChange) onSectionOpenChange(id, open);
    else
      setLocalCollapsed((current) => {
        const next = new Set(current);
        if (open) next.delete(id);
        else next.add(id);
        return next;
      });
  };
  const inline = sidebarCollapsible === 'none';
  const inset = sidebarVariant === 'inset';
  const [localWidth, setLocalWidth] = React.useState<number>(SIDEBAR_WIDTH.default);
  // While the edge is dragged the width lives here and is reported once, on release.
  const [dragWidth, setDragWidth] = React.useState<number | null>(null);
  const sidebarWidth = clampSidebarWidth(dragWidth ?? sidebarWidthProp ?? localWidth);
  const setSidebarWidth = (width: number) => {
    if (onSidebarWidthChange) onSidebarWidthChange(width);
    else setLocalWidth(width);
  };
  const resizing = dragWidth !== null;

  return (
    <SidebarProvider
      defaultOpen={defaultOpen}
      className={cn(
        'relative',
        inline ? 'min-h-svh' : 'h-svh min-h-0 overflow-hidden',
        inset && 'bg-sidebar',
        // While the edge is dragged, the sidebar follows the pointer without easing.
        resizing &&
          'cursor-col-resize select-none [&_[data-slot=sidebar-container]]:transition-none [&_[data-slot=sidebar-gap]]:transition-none',
        className,
      )}
      data-title-bar-inset={titleBarInset || undefined}
      data-window-nav={inline ? undefined : history ? 'history' : 'toggle'}
      style={{ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
    >
      {inline ? null : <WindowNav history={history} shortcut={sidebarShortcut} />}
      {inline ? null : (
        <SidebarResizeHandle
          width={sidebarWidth}
          onWidthChange={setSidebarWidth}
          onDrag={setDragWidth}
        />
      )}
      <Sidebar
        collapsible={sidebarCollapsible}
        variant={sidebarVariant}
        className={cn(
          'border-sidebar-border',
          inset && 'border-0 p-0',
          inline && 'h-auto',
          inline && sidebarVariant === 'sidebar' && 'border-e',
        )}
        data-testid="app-sidebar"
      >
        {/* The band the window controls sit in; it moves the window like a title bar. */}
        {titleBarInset ? (
          <div
            aria-hidden
            data-slot="sidebar-titlebar"
            data-app-region="drag"
            className="h-titlebar shrink-0"
          />
        ) : null}
        <CloseOnNavigate>
          {sidebar ?? (
            <>
              <SidebarHeader
                className="flex-row items-center gap-1 px-3 pt-2.5 pb-1"
                data-app-region="drag"
              >
                <div className="flex min-w-0 flex-1">
                  {account ? <AccountMenu account={account} menu={menu} /> : null}
                </div>
                {onSearch ? (
                  <SidebarIconButton
                    data-close-sidebar
                    label="Search"
                    shortcut={searchShortcut}
                    onClick={onSearch}
                  >
                    <IconSearch stroke={1.75} />
                  </SidebarIconButton>
                ) : null}
                <SidebarIconButton
                  data-close-sidebar
                  label="Compose"
                  shortcut="C"
                  onClick={onCompose}
                >
                  <IconEdit stroke={1.75} />
                </SidebarIconButton>
              </SidebarHeader>
              <SidebarContent className="gap-0 pb-2">
                {sections.filter(hasContent).map((section) => (
                  <Section
                    key={section.id}
                    section={section}
                    open={!collapsed.has(section.id)}
                    onOpenChange={(open) => setSectionOpen(section.id, open)}
                  />
                ))}
              </SidebarContent>
              {footer ? (
                <SidebarFooter className="gap-0 px-3 pt-1 pb-2">{footer}</SidebarFooter>
              ) : null}
            </>
          )}
        </CloseOnNavigate>
      </Sidebar>
      <div
        data-slot="app-frame-column"
        className={cn(
          'relative flex min-w-0 flex-1 flex-col [--app-tray-inset:0px]',
          // While pills float over the frame, scroll areas end with room for them, so the last row,
          // line or toolbar can scroll clear (the pill row's height and inset, with a gap).
          'has-[[data-slot=app-tray]_button]:[--app-tray-inset:4rem]',
          !inline && 'h-svh',
        )}
      >
        <main
          data-slot="app-frame"
          className={cn(
            'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background',
            inset &&
              'mt-2 me-2 ms-2 rounded-xl border border-frame-border md:ms-0 md:group-has-data-[state=collapsed]/sidebar-wrapper:ms-2',
            inset && 'mb-2',
            // Scroll areas opt in with `data-tray-inset`; the reader's is reached by its slot.
            '[&_[data-slot=reader-scroll]]:pb-(--app-tray-inset) [&_[data-tray-inset]]:pb-(--app-tray-inset)',
          )}
        >
          {children}
        </main>
        {tray !== undefined ? (
          <div
            data-slot="app-tray"
            // Floats over the frame's bottom edge, 10px inside it: a row of pills at the bottom right
            // (drafts, then AI). Only the pills take clicks; the content under the gaps stays usable.
            className="pointer-events-none absolute start-4.5 end-4.5 bottom-4.5 z-20 flex items-end justify-end text-xs text-fg-secondary md:start-2.5 md:group-has-data-[state=collapsed]/sidebar-wrapper:start-4.5 [&:not(:has(button))]:hidden"
          >
            {tray}
          </div>
        ) : null}
      </div>
    </SidebarProvider>
  );
}

export interface AppHeaderProps {
  title: React.ReactNode;
  /** Parent pages shown before the title, e.g. "Settings". */
  breadcrumb?: React.ReactNode;
  /** Right-aligned controls. */
  actions?: React.ReactNode;
  className?: string;
}

/**
 * Top bar of the content frame: breadcrumb-like title, actions. The sidebar toggle is the
 * shell's, at the window's top left; this bar leaves room for it while the sidebar is closed.
 */
export function AppHeader({ title, breadcrumb, actions, className }: AppHeaderProps) {
  return (
    <header
      data-slot="app-header"
      data-app-region="drag"
      className={cn(
        'sticky top-0 z-10 flex h-11 shrink-0 items-center gap-1.5 bg-background px-gutter',
        className,
      )}
    >
      {breadcrumb ? (
        <>
          <span className="ms-1 shrink-0 text-ui text-fg-tertiary">{breadcrumb}</span>
          <IconChevronRight aria-hidden className="size-3 shrink-0 text-fg-faint" stroke={2} />
        </>
      ) : null}
      <h1 className={cn('min-w-0 truncate text-ui font-medium text-fg', !breadcrumb && 'ms-1')}>
        {title}
      </h1>
      {actions ? <div className="ms-auto flex items-center gap-1">{actions}</div> : null}
    </header>
  );
}
