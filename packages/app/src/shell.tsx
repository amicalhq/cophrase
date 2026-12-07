// SPDX-License-Identifier: AGPL-3.0-only

import { defaultUserSetting, type Label } from '@cophrase/contracts';
import {
  AppShell,
  DropdownMenuItem,
  MailboxNav,
  SettingsSidebar,
  SidebarCustomizeDialog,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  buttonVariants,
  type CustomizeGroup,
  type LabelNavNode,
  type MailboxNavEntry,
  type NavItem,
  type NavSection,
  ShortcutKeys,
} from '@cophrase/ui';
import {
  IconAdjustmentsHorizontal,
  IconAlertOctagon,
  IconArchive,
  IconBookmark,
  IconCalendar,
  IconCircleCheck,
  IconClock,
  IconFile,
  IconFilter,
  IconHome,
  IconInbox,
  IconMailOpened,
  IconSend,
  IconSend2,
  IconSettings,
  IconStar,
  IconTrash,
} from '@tabler/icons-react';
import { Link, Outlet, useLocation, useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { AiDock } from './ai/dock.tsx';
import { AiPausedBanner } from './ai/settings/paused-banner.tsx';
import { ConnectCalendarReturn } from './calendar/connect.tsx';
import {
  Region,
  useSidebarItems,
  useSidebarSections,
  workspaceOwnedLabel,
} from './extension/use.tsx';
import { ComposeHost, openNewMessage, useOutboxCount } from './compose/host.tsx';
import { useCapabilities, useServer, useSession } from './data.ts';
import { formatCount, type BuiltInView } from './mail/format.ts';
import { useLabels, useMailboxes } from './mail/hooks.ts';
import {
  DuplicateMailboxBanner,
  useMailboxDuplicates,
  useWorkspaceName,
} from './mail/duplicate-banner.tsx';
import { LinkRefusalReturn } from './mail/link-refusal.tsx';
import { openSearch, useSlashToSearch } from './mail/search-box.tsx';
import { useViews } from './mail/views.tsx';
import { WebNotifier } from './notifications/web-notifier.tsx';
import { useSettingsGroups } from './routes/settings/layout.tsx';
import { useUserSetting } from './settings.ts';
import { useShortcutHint } from './keyboard/engine.ts';
import { ShellSlots } from './shell-slots.tsx';
import { ShellTray } from './tray/tray.tsx';
import {
  arrange,
  DEFAULT_SIDEBAR_LAYOUT,
  useCollapsedSections,
  useSidebarLayout,
  useSidebarWidth,
  withHidden,
  withOrder,
} from './shell/sidebar-layout.ts';
import { PageArea, sidebarSections } from './shell/frame-points.tsx';
import { SyncIndicator } from './shell/status.tsx';
import { useTrySection } from './shell/try-section.tsx';
import { IN_DESKTOP, SIDEBAR_SHORTCUT, useWindowHistory } from './shell/window-history.ts';
import { useWorkspaceNav } from './shell/workspace-nav.tsx';
import { WorkspacesSettingsSidebar } from './routes/settings/workspaces.tsx';
import { WorkspaceMembershipWatcher } from './workspace/membership.tsx';
import { useSettingsHome } from './workspace/settings-links.ts';

const SCREENER_DEFAULTS = defaultUserSetting('screener');

const PRESET_NAV: Partial<Record<string, NavItem['icon']>> = {
  done: IconCircleCheck,
  snoozed: IconClock,
  screener: IconFilter,
};

/** Provider labels and folders as a tree (system labels are reached through the views). */
export function labelTree(
  labels: readonly Label[],
  activeLabelId: string | undefined,
  render: (label: Label) => React.ReactElement,
): LabelNavNode[] {
  const shown = labels.filter((l) => l.type === 'user' || (l.isFolder && !l.systemId));
  const byParent = new Map<string | null, Label[]>();
  const ids = new Set(shown.map((l) => l.id));
  for (const label of shown) {
    const parent = label.parentId && ids.has(label.parentId) ? label.parentId : null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(label);
    byParent.set(parent, siblings);
  }
  const build = (parent: string | null): LabelNavNode[] =>
    (byParent.get(parent) ?? [])
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((label) => ({
        id: label.id,
        // Nested Gmail labels carry their full path ("Projects/Atlas"); show the leaf.
        name: label.parentId ? (label.name.split('/').at(-1) ?? label.name) : label.name,
        kind: label.isFolder ? 'folder' : 'label',
        unread: label.unreadCount,
        active: label.id === activeLabelId,
        render: render(label),
        children: build(label.id),
      }));
  return build(null);
}

const INBOX_VIEWS: { view: BuiltInView; label: string; icon: NavItem['icon'] }[] = [
  { view: 'inbox', label: 'Inbox', icon: IconInbox },
  { view: 'unread', label: 'Unread', icon: IconMailOpened },
  { view: 'starred', label: 'Starred', icon: IconStar },
];

const FOLDER_VIEWS: { view: BuiltInView; label: string; icon: NavItem['icon'] }[] = [
  { view: 'sent', label: 'Sent', icon: IconSend },
  { view: 'all', label: 'All mail', icon: IconArchive },
  { view: 'spam', label: 'Spam', icon: IconAlertOctagon },
  { view: 'trash', label: 'Trash', icon: IconTrash },
];

/** Customizable groups, in section order. */
const GROUPS = [
  // The top group: the inbox and its views, with Calendar after the inbox.
  { id: 'inbox', label: 'Main' },
  { id: 'folders', label: 'Folders' },
] as const;
type GroupId = (typeof GROUPS)[number]['id'];

/** Items that can't be hidden (the way back to mail). */
const LOCKED = new Set(['inbox']);

function viewLink(view: BuiltInView, mailbox?: string) {
  const search = mailbox ? { mailbox: mailbox as `mbx_${string}` } : {};
  return view === 'inbox' ? (
    <Link to="/" search={search} />
  ) : (
    <Link to="/mail/$view" params={{ view }} search={search} />
  );
}

export function ShellLayout() {
  const settingsHome = useSettingsHome();
  const session = useSession();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const search: { mailbox?: string } = useSearch({ strict: false });
  const server = useServer();
  const mail = server.state === 'ready' && server.mail;
  const { entries } = useMailboxes();
  const labels = useLabels();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const outboxCount = useOutboxCount(Boolean(mail && entries.length > 0));
  const calendarAvailable = useCapabilities().data?.capabilities.calendar !== undefined;
  const layout = useSidebarLayout();
  const [collapsed, setSectionOpen] = useCollapsedSections();
  const [sidebarWidth, setSidebarWidth] = useSidebarWidth();
  const windowHistory = useWindowHistory();
  const [customizing, setCustomizing] = useState(false);
  const settingsGroups = useSettingsGroups();
  const homeHint = useShortcutHint('home.show');
  useSlashToSearch();

  // No workspace switcher: every workspace shows at once (sections below); the header names
  // the person.
  const account = { name: session.data?.user.name || 'CoPhrase' };

  const currentView: BuiltInView | undefined =
    pathname === '/' ? 'inbox' : (/^\/mail\/([a-z]+)$/.exec(pathname)?.[1] as BuiltInView);
  const activeLabelId = /^\/mail\/label\/(lbl_[0-9a-z]+)$/.exec(pathname)?.[1];
  const hasMail = Boolean(mail && entries.length > 0);
  // One copy per account in merged counts and lists; the others are marked in the sidebar.
  const duplicates = useMailboxDuplicates();
  const workspaceName = useWorkspaceName();
  const unifiedUnread = entries
    .filter((e) => e.includeInUnified && !duplicates.losers.has(e.mailbox.id))
    .reduce(
      (sum, e) =>
        sum +
        (labels.find((l) => l.mailboxId === e.mailbox.id && l.systemId === 'inbox')?.unreadCount ??
          0),
      0,
    );

  const mailItem = (v: (typeof INBOX_VIEWS)[number]): NavItem => ({
    id: v.view,
    label: v.label,
    icon: v.icon,
    active: currentView === v.view && !search.mailbox,
    render: viewLink(v.view),
    ...(v.view === 'inbox' && unifiedUnread > 0 ? { badge: formatCount(unifiedUnread) } : {}),
  });

  const { views: savedViews } = useViews();
  const screenerOn = useUserSetting('screener', SCREENER_DEFAULTS).value.enabledAt !== null;
  const presetItems: NavItem[] = [];
  const customViews: NavItem[] = [];
  for (const view of savedViews) {
    // Screener is a hidden preset until the screener is turned on.
    if (view.hidden && !(view.presetKey === 'screener' && screenerOn)) continue;
    const presetIcon = view.presetKey ? PRESET_NAV[view.presetKey] : undefined;
    if (view.presetKey && !presetIcon) continue; // Inbox, Starred, Sent, ... are listed already.
    const path = view.presetKey ? `/mail/${view.presetKey}` : `/mail/view/${view.id}`;
    (view.presetKey ? presetItems : customViews).push({
      id: view.presetKey ?? `view-${view.id}`,
      label: view.name,
      icon: presetIcon ?? IconBookmark,
      active: pathname === path,
      render: view.presetKey ? (
        <Link to="/mail/$view" params={{ view: view.presetKey }} />
      ) : (
        <Link to="/mail/view/$viewId" params={{ viewId: view.id }} />
      ),
    });
  }

  const draftItems: NavItem[] = [
    { id: 'drafts', label: 'Drafts', icon: IconFile, to: '/drafts' as const },
    { id: 'outbox', label: 'Outbox', icon: IconSend2, to: '/outbox' as const },
    { id: 'scheduled', label: 'Scheduled', icon: IconClock, to: '/scheduled' as const },
  ].map(({ to, ...item }) => ({
    ...item,
    active: pathname === to,
    render: <Link to={to} />,
    ...(item.id === 'outbox' && outboxCount > 0 ? { badge: formatCount(outboxCount) } : {}),
  }));

  const page = (id: string, label: string, icon: NavItem['icon'], to: string): NavItem => ({
    id,
    label,
    icon,
    active: pathname === to,
    render: <Link to={to} />,
  });

  // The main destinations besides mail, right after the inbox (they show without mail too).
  const destinations: NavItem[] = calendarAvailable
    ? [page('calendar', 'Calendar', IconCalendar, '/calendar')]
    : [];
  // Every customizable item by group, in default order (before the user's layout).
  const catalog: Record<GroupId, NavItem[]> = {
    inbox: hasMail
      ? [
          mailItem(INBOX_VIEWS[0]!),
          ...destinations,
          ...INBOX_VIEWS.slice(1).map(mailItem),
          ...presetItems,
        ]
      : destinations,
    folders: hasMail
      ? [mailItem(FOLDER_VIEWS[0]!), ...draftItems, ...FOLDER_VIEWS.slice(1).map(mailItem)]
      : [],
  };
  const shown = (group: GroupId) => arrange(catalog[group], layout.value);
  // Home leads the nav, above the inbox; like the inbox it can't be hidden or moved.
  const homeItem: NavItem = {
    ...page('home', 'Home', IconHome, '/home'),
    tooltip: <>Home{homeHint ? <ShortcutKeys shortcut={homeHint} className="ms-1.5" /> : null}</>,
  };

  const mailboxNav: MailboxNavEntry[] = useMemo(
    () =>
      // A delegated mailbox shows only in the section of the extension that lists it, also for
      // its owner.
      entries
        .filter((entry) => !duplicates.delegated.has(entry.mailbox.id))
        .map((entry) => {
          const id = entry.mailbox.id;
          const own = labels.filter((l) => l.mailboxId === id);
          const status = entry.mailbox.status;
          const winner = duplicates.losers.has(id) ? duplicates.winnerOf.get(id) : undefined;
          return {
            id,
            name: entry.name,
            address: entry.mailbox.address,
            color: entry.color,
            ...(entry.mailbox.ownerUserId === null
              ? { mark: { label: workspaceOwnedLabel() } }
              : {}),
            ...(winner
              ? {
                  note:
                    winner.organizationId === entry.mailbox.organizationId
                      ? 'Also connected in this workspace'
                      : `Also connected in ${workspaceName(winner.organizationId)}`,
                }
              : {}),
            unread: own.find((l) => l.systemId === 'inbox')?.unreadCount ?? 0,
            active: currentView === 'inbox' && search.mailbox === id,
            render: <Link to="/" search={{ mailbox: id }} />,
            labels: labelTree(own, activeLabelId, (label) => (
              <Link
                to="/mail/label/$labelId"
                params={{ labelId: label.id }}
                search={{ mailbox: id }}
              />
            )),
            ...(status === 'syncing' || status === 'connecting'
              ? { status: 'Syncing' }
              : status === 'reconnect_required' || status === 'error'
                ? { status: 'Needs attention' }
                : status === 'removing'
                  ? { status: 'Removing' }
                  : {}),
          };
        }),
    [entries, labels, currentView, search.mailbox, activeLabelId, duplicates, workspaceName],
  );

  const onExpandedChange = (id: string, open: boolean) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  // Several workspaces: a section per workspace, then the merged labels.
  const workspaceNav = useWorkspaceNav({
    mailboxes: mailboxNav,
    workspaceOf: (mailboxId) =>
      entries.find((entry) => entry.mailbox.id === mailboxId)?.mailbox.organizationId,
    labels,
    pathname,
    expanded,
    onExpandedChange,
  });

  const mailboxSections: NavSection[] = workspaceNav
    ? mail && mailboxNav.length > 0
      ? workspaceNav.workspaces
      : []
    : [
        {
          id: 'mailboxes',
          label: 'Mailboxes',
          // No label over an empty list: the section shows only once a mailbox is linked.
          content:
            mail && mailboxNav.length > 0 ? (
              <MailboxNav
                mailboxes={mailboxNav}
                expanded={expanded}
                onExpandedChange={onExpandedChange}
              />
            ) : null,
        },
      ];

  // Features not used yet, each a row leading to its setup.
  const trySection = useTrySection(pathname);

  // Extension sections go after the built-in rows above and before Try, Views, Labels and
  // Folders; extension rows join the built-in section they name.
  const extensionSections = useSidebarSections();
  const extensionItems = useSidebarItems();
  const sections = sidebarSections(
    {
      before: [{ id: 'inbox', items: [homeItem, ...shown('inbox')] }, ...mailboxSections],
      after: [
        trySection,
        { id: 'views', label: 'Views', items: hasMail ? customViews : [] },
        ...(workspaceNav?.labels && hasMail ? [workspaceNav.labels] : []),
        { id: 'folders', label: 'Folders', items: shown('folders') },
      ],
    },
    extensionSections,
    extensionItems,
  );

  const customizeGroups: CustomizeGroup[] = GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    items: arrange(catalog[group.id], layout.value, { includeHidden: true }).map((item) => ({
      id: item.id,
      label: item.label,
      icon: item.icon,
      locked: LOCKED.has(item.id),
    })),
  })).filter((group) => group.items.length > 0);

  const inSettings = pathname.startsWith('/settings');

  return (
    <AppShell
      account={account}
      menu={
        <>
          <Region name="shell.menu" />
          <DropdownMenuItem render={<Link {...settingsHome} />}>
            <IconSettings />
            Settings
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setCustomizing(true)}>
            <IconAdjustmentsHorizontal />
            Customize sidebar
          </DropdownMenuItem>
        </>
      }
      sections={sections}
      collapsedSections={collapsed}
      onSectionOpenChange={setSectionOpen}
      // The desktop app keeps a band at the top of the sidebar for its window controls (the
      // traffic lights on macOS), the sidebar toggle, back and forward.
      titleBarInset={IN_DESKTOP}
      {...(windowHistory ? { history: windowHistory } : {})}
      sidebarShortcut={SIDEBAR_SHORTCUT}
      sidebarWidth={sidebarWidth}
      onSidebarWidthChange={setSidebarWidth}
      sidebar={
        inSettings ? (
          workspaceNav ? (
            <WorkspacesSettingsSidebar items={settingsGroups.flatMap((group) => group.items)} />
          ) : (
            <SettingsSidebar back={<Link to="/" />} groups={settingsGroups} />
          )
        ) : undefined
      }
      footer={
        <div className="flex items-center gap-1">
          <SyncIndicator mailboxes={entries} />
          <Tooltip>
            <TooltipTrigger
              render={
                <Link
                  {...settingsHome}
                  aria-label="Settings"
                  className={buttonVariants({
                    variant: 'ghost',
                    size: 'icon-sm',
                    className: 'size-7 text-fg-tertiary hover:bg-sidebar-accent hover:text-fg',
                  })}
                />
              }
            >
              <IconSettings stroke={1.75} />
            </TooltipTrigger>
            <TooltipContent side="top">Settings</TooltipContent>
          </Tooltip>
        </div>
      }
      tray={<ShellTray />}
      searchShortcut="/"
      onSearch={() => openSearch(navigate)}
      onCompose={hasMail ? () => void openNewMessage() : () => {}}
    >
      <AiPausedBanner />
      {hasMail && !inSettings ? <DuplicateMailboxBanner /> : null}
      <Region name="shell.banner" />
      <div
        data-slot="app-content"
        className="relative flex min-h-0 flex-1 flex-col overflow-y-auto"
      >
        <PageArea inSettings={inSettings}>
          <Outlet />
        </PageArea>
      </div>
      <ComposeHost />
      <WebNotifier userId={session.data?.user.id} />
      <ConnectCalendarReturn />
      <LinkRefusalReturn />
      {workspaceNav ? <WorkspaceMembershipWatcher /> : null}
      <AiDock />
      {/* Panels from later features (`useShellSlot('panels', …)`). */}
      <ShellSlots />
      <Region name="shell.overlay" />
      <SidebarCustomizeDialog
        open={customizing}
        onOpenChange={setCustomizing}
        groups={customizeGroups}
        hidden={new Set(layout.value.hidden)}
        onHiddenChange={(id, hidden) => layout.set(withHidden(layout.value, id, hidden))}
        onReorder={(groupId, ids) =>
          layout.set(
            withOrder(
              layout.value,
              customizeGroups.map((group) =>
                group.id === groupId ? ids : group.items.map((item) => item.id),
              ),
            ),
          )
        }
        onReset={() => layout.set(DEFAULT_SIDEBAR_LAYOUT)}
      />
    </AppShell>
  );
}
