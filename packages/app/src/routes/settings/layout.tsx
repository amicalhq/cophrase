// SPDX-License-Identifier: AGPL-3.0-only

import { AppHeader, SettingsPage, type NavItem, type SettingsNavGroup } from '@cophrase/ui';
import {
  IconAt,
  IconBell,
  IconBolt,
  IconWand,
  IconBrain,
  IconNews,
  IconSparkles,
  IconTags,
  IconWebhook,
  IconZoomCode,
  IconCalendar,
  IconCalendarCog,
  IconHome,
  IconKeyboard,
  IconPalette,
  IconId,
  IconPlug,
  IconPencil,
  IconShieldLock,
  IconSignature,
  IconTemplate,
} from '@tabler/icons-react';
import { Link, Outlet, useLocation } from '@tanstack/react-router';
import { useAiAvailable } from '../../ai/settings/data.ts';
import type { SettingsGroupId } from '../../extension/types.ts';
import { extensionSettings } from '../../extension/use.tsx';
import { useCapabilities } from '../../data.ts';
import { useConnectedAppsAvailable } from './connected-apps.tsx';

type Group = SettingsGroupId;

/** A settings page's sidebar entry, built in or from an extension, with its group. */
export type SettingsItem = NavItem & {
  group: Group;
  /** One line under the page title (built-in pages read theirs from `DESCRIPTIONS`). */
  description?: string;
};
type Item = SettingsItem;

/** An extension's entry before it is placed: the id of the entry it follows, if any. */
export type PlacedSettingsItem = SettingsItem & { after?: string };

/** A group of the settings sidebar. */
export type SettingsItemGroup = SettingsNavGroup & { id: Group; items: SettingsItem[] };

const GROUP_LABELS: Record<Group, string> = {
  you: 'You',
  workspace: 'Workspace',
  preferences: 'Preferences',
  calendar: 'Calendar',
  ai: 'AI',
  integrations: 'Integrations',
};

const GROUP_ORDER: Group[] = ['you', 'workspace', 'preferences', 'calendar', 'ai', 'integrations'];

/** The order of the pages about you, in both modes (with several workspaces, the "You" group). */
const YOU_ORDER = ['accounts', 'appearance', 'notifications', 'shortcuts', 'home'];

/** Apps and services outside CoPhrase: the "Integrations" group, in both modes. */
const INTEGRATIONS_ORDER = ['apps', 'webhooks'];

const byOrder = (order: string[]) => (a: Item, b: Item) =>
  order.indexOf(a.id) - order.indexOf(b.id);

/** The settings pages for the sidebar, in groups (calendar and AI only where offered). */
export function useSettingsGroups(): SettingsItemGroup[] {
  const builtIn = useBuiltInItems();
  // Extension entries join the built-in ones here, the one place the two lists meet.
  const added = useExtensionSettingsItems(useLocation().pathname);
  return groupSettingsItems(builtIn, added);
}

/**
 * The sidebar's groups, in order: each group's built-in items (sorted where the group has an
 * order), then `added` placed after the item their `after` names, or last when it names no item
 * of the group.
 */
export function groupSettingsItems(
  builtIn: readonly SettingsItem[],
  added: readonly PlacedSettingsItem[],
): SettingsItemGroup[] {
  return GROUP_ORDER.map((group) => {
    const own = builtIn.filter((item) => item.group === group);
    if (group === 'you') own.sort(byOrder(YOU_ORDER));
    if (group === 'integrations') own.sort(byOrder(INTEGRATIONS_ORDER));
    const items = placeAfter(
      own,
      added.filter((item) => item.group === group),
    );
    return { id: group, label: GROUP_LABELS[group], items };
  }).filter((group) => group.items.length > 0);
}

/**
 * `items` with `added` placed in list order, each after the item its `after` names (after the
 * ones already placed there). An item whose `after` names an added item waits until that one is
 * placed; an unknown `after` (or one in a loop) places it last.
 */
function placeAfter(items: SettingsItem[], added: readonly PlacedSettingsItem[]): SettingsItem[] {
  if (added.length === 0) return items;
  const out = [...items];
  const known = new Set([...items, ...added].map((item) => item.id));
  const lastAfter = new Map<string, string>();
  const place = ({ after, ...item }: PlacedSettingsItem, last: boolean) => {
    if (last || after === undefined || !known.has(after)) {
      out.push(item);
      return;
    }
    const at = out.findIndex((placed) => placed.id === (lastAfter.get(after) ?? after));
    out.splice(at + 1, 0, item);
    lastAfter.set(after, item.id);
  };
  let pending = [...added];
  while (pending.length > 0) {
    const waiting = pending.filter(
      (item) =>
        item.after !== undefined &&
        known.has(item.after) &&
        !out.some((placed) => placed.id === item.after),
    );
    const ready = pending.filter((item) => !waiting.includes(item));
    if (ready.length === 0) {
      for (const item of waiting) place(item, true);
      break;
    }
    for (const item of ready) place(item, false);
    pending = waiting;
  }
  return out;
}

/** Whether `pathname` is the page at `path` or one under it (not one whose name only starts so). */
export function isAt(pathname: string, path: string): boolean {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/** Every extension's settings entry that shows now, as a sidebar item. */
export function useExtensionSettingsItems(pathname: string): PlacedSettingsItem[] {
  const items: PlacedSettingsItem[] = [];
  // The installed list never changes after mount, so each `useShown` runs on every render, in
  // the same order.
  for (const entry of extensionSettings()) {
    const useShown = entry.useShown;
    const shown = useShown ? useShown() : true;
    if (!shown) continue;
    const path = `/settings/${entry.id}`;
    items.push({
      id: entry.id,
      group: entry.group,
      label: entry.label,
      icon: entry.icon,
      active: isAt(pathname, path),
      // Extension pages are outside the typed route tree.
      render: <Link to={path as '/'} />,
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.after !== undefined ? { after: entry.after } : {}),
    });
  }
  return items;
}

/** The built-in settings pages that show on this server. */
function useBuiltInItems(): Item[] {
  const { pathname } = useLocation();
  const at = (path: string) => isAt(pathname, path);
  // Calendar settings only where the server offers calendar.
  const calendar = useCapabilities().data?.capabilities.calendar !== undefined;
  // AI settings, labels and automations only where the server offers AI.
  const ai = useAiAvailable();
  const connectedApps = useConnectedAppsAvailable();
  const items: Item[] = [
    {
      id: 'accounts',
      group: 'you' as const,
      label: 'Accounts',
      icon: IconAt,
      active: at('/settings/accounts'),
      render: <Link to="/settings/accounts" />,
    },
    {
      id: 'appearance',
      group: 'you' as const,
      label: 'Appearance',
      icon: IconPalette,
      active: at('/settings/appearance'),
      render: <Link to="/settings/appearance" />,
    },
    {
      id: 'shortcuts',
      group: 'you' as const,
      label: 'Shortcuts',
      icon: IconKeyboard,
      active: at('/settings/shortcuts'),
      render: <Link to="/settings/shortcuts" />,
    },
    {
      id: 'home',
      group: 'you' as const,
      label: 'Home',
      icon: IconHome,
      active: at('/settings/home'),
      render: <Link to="/settings/home" />,
    },
    {
      id: 'notifications',
      group: 'you' as const,
      label: 'Notifications',
      icon: IconBell,
      active: at('/settings/notifications'),
      render: <Link to="/settings/notifications" />,
    },
    {
      id: 'compose',
      group: 'preferences' as const,
      label: 'Compose',
      icon: IconPencil,
      active: at('/settings/compose'),
      render: <Link to="/settings/compose" />,
    },
    {
      id: 'signatures',
      group: 'workspace' as const,
      label: 'Signatures',
      icon: IconSignature,
      active: at('/settings/signatures'),
      render: <Link to="/settings/signatures" />,
    },
    {
      id: 'templates',
      group: 'preferences' as const,
      label: 'Templates',
      icon: IconTemplate,
      active: at('/settings/templates'),
      render: <Link to="/settings/templates" />,
    },
    {
      id: 'identities',
      group: 'workspace' as const,
      label: 'Identities',
      icon: IconId,
      active: at('/settings/identities'),
      render: <Link to="/settings/identities" />,
    },
    ...(connectedApps
      ? [
          {
            id: 'apps',
            group: 'integrations' as const,
            label: 'Apps',
            icon: IconPlug,
            active: at('/settings/apps'),
            render: <Link to="/settings/apps" />,
          },
        ]
      : []),
    ...(calendar
      ? [
          {
            id: 'calendars',
            group: 'calendar' as const,
            label: 'Calendars',
            icon: IconCalendar,
            active: at('/settings/calendars'),
            render: <Link to="/settings/calendars" />,
          },
          {
            id: 'calendar',
            group: 'calendar' as const,
            label: 'Calendar',
            icon: IconCalendarCog,
            active: at('/settings/calendar'),
            render: <Link to="/settings/calendar" />,
          },
        ]
      : []),
    ...(ai
      ? [
          {
            id: 'ai',
            group: 'ai' as const,
            label: 'AI',
            icon: IconSparkles,
            active: at('/settings/ai'),
            render: <Link to="/settings/ai" />,
          },
          {
            id: 'labels',
            group: 'ai' as const,
            label: 'Labels',
            icon: IconTags,
            active: at('/settings/labels'),
            render: <Link to="/settings/labels" />,
          },
          {
            id: 'automations',
            group: 'ai' as const,
            label: 'Automations',
            icon: IconBolt,
            active: at('/settings/automations'),
            render: <Link to="/settings/automations" />,
          },
          {
            id: 'skills',
            group: 'ai' as const,
            label: 'Skills',
            icon: IconWand,
            active: at('/settings/skills'),
            render: <Link to="/settings/skills" />,
          },
          {
            id: 'daily-brief',
            group: 'ai' as const,
            label: 'Daily brief',
            icon: IconNews,
            active: at('/settings/daily-brief'),
            render: <Link to="/settings/daily-brief" />,
          },
          {
            id: 'memories',
            group: 'ai' as const,
            label: 'Memories',
            icon: IconBrain,
            active: at('/settings/memories'),
            render: <Link to="/settings/memories" />,
          },
          {
            id: 'semantic-search',
            group: 'ai' as const,
            label: 'Semantic search',
            icon: IconZoomCode,
            active: at('/settings/semantic-search'),
            render: <Link to="/settings/semantic-search" />,
          },
          {
            id: 'webhooks',
            group: 'integrations' as const,
            label: 'Webhooks',
            icon: IconWebhook,
            active: at('/settings/webhooks'),
            render: <Link to="/settings/webhooks" />,
          },
        ]
      : []),
    {
      id: 'privacy',
      group: 'workspace' as const,
      label: 'Privacy',
      icon: IconShieldLock,
      active: at('/settings/privacy'),
      render: <Link to="/settings/privacy" />,
    },
  ];
  return items;
}

/** One line under each page title (pages without one show the title alone). */
const DESCRIPTIONS: Partial<Record<string, string>> = {
  accounts: 'The mail accounts CoPhrase syncs, and their names and colors.',
  signatures: 'Added to the end of new messages and replies.',
  identities: 'Other addresses you send from.',
  privacy: 'What CoPhrase loads from outside sources.',
  apps: 'AI assistants and other apps that use your mail through MCP.',
  appearance: 'How CoPhrase looks: theme, colors, font and density.',
  shortcuts: 'Keys for moving through mail and calendar.',
  home: 'What the Home screen shows.',
  notifications: 'When and how CoPhrase tells you about new mail.',
  compose: 'How sending and replying work.',
  templates: 'Reusable messages you insert while writing.',
  calendars: 'Which calendars show and what color they use.',
  calendar: 'How the calendar looks and behaves.',
  ai: 'The providers and models AI uses.',
  labels: 'Labels that apply themselves to mail.',
  automations: 'Rules that act on mail for you.',
  skills: 'Reusable instructions AI can run.',
  'daily-brief': 'A morning summary of what needs you.',
  memories: 'What AI remembers about how you work.',
  'semantic-search': 'Find mail by meaning.',
  webhooks: 'Send events to your own systems.',
};

const ACRONYM_TITLES: Partial<Record<string, string>> = { ai: 'AI' };

/**
 * The title for a page whose sidebar item is hidden (its module is unavailable on this server):
 * the route's own name, such as "AI" for /settings/ai, rather than a generic "Settings".
 */
function titleFromPath(pathname: string): string {
  const segment = pathname.split('/')[2];
  if (!segment) return 'Settings';
  const known = ACRONYM_TITLES[segment];
  if (known) return known;
  const words = segment.replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A settings page in the frame: breadcrumb header, then one centered column. */
export function SettingsShell() {
  const items = useSettingsGroups().flatMap((group) => group.items);
  const { pathname } = useLocation();
  // A workspace's pages (several workspaces) frame themselves, named by their workspace.
  if (pathname.startsWith('/settings/workspaces/')) return <Outlet />;
  const active = items.find((item) => item.active);
  const title = active?.label ?? titleFromPath(pathname);
  return (
    <div className="flex min-h-full flex-col">
      <AppHeader breadcrumb="Settings" title={title} />
      <SettingsPage
        title={title}
        description={active ? (active.description ?? DESCRIPTIONS[active.id]) : undefined}
      >
        <Outlet />
      </SettingsPage>
    </div>
  );
}
