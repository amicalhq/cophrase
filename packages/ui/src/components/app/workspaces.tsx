// SPDX-License-Identifier: AGPL-3.0-only

// Workspaces in the shell: their mark, the sidebar sections (one per workspace, each with its own
// mailboxes), the flat label list, and the settings navigation and workspace page.
// Presentational only: the app passes the workspaces, their mailboxes and the links.
import { avatarTone } from '@cophrase/contracts';
import { IconBuilding, IconChevronRight, IconLock, IconTag } from '@tabler/icons-react';
import * as React from 'react';
import { cn } from '../../lib/utils.ts';
import { Card } from '../ui/card.tsx';
import type { NavItem, NavSection } from './app-shell.tsx';
import { MailboxNav, type MailboxNavEntry } from './mail-nav.tsx';
import { avatarToneClasses } from './sender-avatar.tsx';
import { SettingsPage, SettingsSidebar } from './settings-shell.tsx';
import { SettingsSection } from './settings-section.tsx';

/** What every workspace surface needs to draw a workspace. */
export interface WorkspaceSummary {
  id: string;
  name: string;
  /**
   * The workspace's icon (its uploaded logo, an image `data:` URL); without one, or for any other
   * value, its initial on a tone.
   */
  image?: string | null | undefined;
  /** A mark after the name, before the lock. */
  badge?: React.ReactNode;
  /** Cannot be used right now: a lock after the name. */
  locked?: boolean | undefined;
}

const MARK_SIZES = {
  16: 'size-4 rounded-sm text-micro',
  20: 'size-5 rounded-sm text-2xs',
  32: 'size-8 rounded-md text-sm',
} as const;

export type WorkspaceIconSize = keyof typeof MARK_SIZES;

/** A workspace's name with its lock, for accessible names: "Acme, Unavailable". */
export function workspaceAccessibleName(
  workspace: Pick<WorkspaceSummary, 'name' | 'locked'>,
): string {
  return workspace.locked ? `${workspace.name}, Unavailable` : workspace.name;
}

/** The first letter of a workspace's name (a letter or digit), upper case. */
export function workspaceInitial(name: string): string {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toLocaleUpperCase();
}

/** The only images a workspace icon draws: inline PNG, JPEG or WebP data URLs. */
const WORKSPACE_IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** A workspace's icon: its image, else its initial on a tone picked from its id. */
export function WorkspaceIcon({
  workspace,
  size = 16,
  className,
  ...props
}: { workspace: Pick<WorkspaceSummary, 'id' | 'name' | 'image'>; size?: WorkspaceIconSize } & Omit<
  React.ComponentProps<'span'>,
  'children'
>) {
  // An image that fails to load falls back to the initial (until the image changes).
  const [failed, setFailed] = React.useState<string | null>(null);
  // Anything but an inline image (a remote URL, another scheme) draws the initial instead.
  const image =
    workspace.image && WORKSPACE_IMAGE.test(workspace.image) && failed !== workspace.image
      ? workspace.image
      : null;
  return (
    <span
      aria-hidden
      data-slot="workspace-icon"
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden font-semibold',
        MARK_SIZES[size],
        !image && avatarToneClasses(avatarTone(workspace.id)),
        className,
      )}
      {...props}
    >
      {image ? (
        <img
          src={image}
          alt=""
          draggable={false}
          onError={() => setFailed(image)}
          className="size-full object-cover"
        />
      ) : (
        workspaceInitial(workspace.name)
      )}
    </span>
  );
}

/** The marks after a workspace's name: its badge and its lock. */
export function WorkspaceMarks({
  workspace,
  className,
}: {
  workspace: Pick<WorkspaceSummary, 'badge' | 'locked'>;
  className?: string;
}) {
  const badge = workspace.badge ?? null;
  if (badge === null && !workspace.locked) return null;
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1', className)}>
      {badge !== null ? (
        <span data-testid="workspace-badge" className="inline-flex items-center">
          {badge}
        </span>
      ) : null}
      {workspace.locked ? (
        <IconLock
          role="img"
          aria-label="Unavailable"
          data-testid="workspace-locked"
          className="size-3.5 text-fg-tertiary"
          stroke={1.75}
        />
      ) : null}
    </span>
  );
}

// ---- Sidebar ----------------------------------------------------------------------------------

export interface WorkspaceNavEntry extends WorkspaceSummary {
  /** Its mailboxes; those with a `mark` show a people icon. */
  mailboxes: MailboxNavEntry[];
}

/** The sidebar section id of a workspace (its collapsed state is stored under it). */
export function workspaceSectionId(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

/**
 * One sidebar section per workspace, for the shell's `sections` (after the views). Each heading
 * shows the workspace's icon, name, badge and lock and opens or closes its mailboxes. With one workspace the heading is hidden and its mailboxes are always shown.
 */
export function workspaceNavSections({
  workspaces,
  expanded,
  onExpandedChange,
}: {
  workspaces: WorkspaceNavEntry[];
  /** Mailboxes whose provider labels are open. */
  expanded: ReadonlySet<string>;
  onExpandedChange: (mailboxId: string, open: boolean) => void;
}): NavSection[] {
  const single = workspaces.length === 1;
  return workspaces.map((workspace) => {
    const content = (
      <div data-testid="workspace-nav" data-workspace={workspace.id}>
        <MailboxNav
          mailboxes={workspace.mailboxes}
          expanded={expanded}
          onExpandedChange={onExpandedChange}
        />
      </div>
    );
    if (single) return { id: workspaceSectionId(workspace.id), content };
    return {
      id: workspaceSectionId(workspace.id),
      // The heading's text and lock, spoken as one name ("Acme, Unavailable").
      label: workspaceAccessibleName({ name: workspace.name, locked: workspace.locked }),
      heading: (
        <span
          data-testid="workspace-heading"
          className="flex min-w-0 items-center gap-2 text-ui text-fg-secondary"
        >
          <WorkspaceIcon workspace={workspace} />
          <span className="truncate">{workspace.name}</span>
          <WorkspaceMarks workspace={{ locked: workspace.locked, badge: workspace.badge }} />
        </span>
      ),
      content,
    };
  });
}

export interface LabelNavEntry {
  id: string;
  name: string;
  unread?: number | undefined;
  active?: boolean | undefined;
  /** Opens the label, e.g. a router link to its merged route. */
  render?: React.ReactElement;
}

function count(n: number | undefined): React.ReactNode {
  if (!n) return undefined;
  return n > 9999 ? '9,999+' : n.toLocaleString();
}

/** The flat, collapsible Labels section (labels merged by name across workspaces). */
export function labelNavSection({
  labels,
  label = 'Labels',
  id = 'labels',
}: {
  labels: LabelNavEntry[];
  label?: string;
  id?: string;
}): NavSection {
  return {
    id,
    label,
    items: labels.map((entry): NavItem => ({
      id: entry.id,
      label: entry.name,
      icon: IconTag,
      badge: count(entry.unread),
      ...(entry.active !== undefined ? { active: entry.active } : {}),
      ...(entry.render ? { render: entry.render } : {}),
    })),
  };
}

// ---- Settings ---------------------------------------------------------------------------------

export interface WorkspaceSettingsEntry extends WorkspaceSummary {
  active?: boolean | undefined;
  /** Opens the workspace's settings page. */
  render?: React.ReactElement;
}

/**
 * The settings sidebar: Back to app, the "You" pages, then "Workspaces" with each workspace
 * (icon, badge, lock), then "Integrations". Pass it as the shell's `sidebar`.
 */
export function WorkspaceSettingsSidebar({
  back,
  you,
  workspaces,
  integrations = [],
  afterWorkspaces,
}: {
  back: React.ReactElement;
  /** Accounts, Appearance, Notifications, Shortcuts, Home. */
  you: NavItem[];
  workspaces: WorkspaceSettingsEntry[];
  /** Apps, Webhooks; the group is left out when empty. */
  integrations?: NavItem[];
  /** Shown right after the list of workspaces, inside its group (with no wrapper of its own). */
  afterWorkspaces?: React.ReactNode;
}) {
  const workspaceItems: NavItem[] = workspaces.map((workspace) => ({
    id: workspace.id,
    label: workspace.name,
    icon: IconBuilding,
    leading: <WorkspaceIcon workspace={workspace} />,
    trailing: <WorkspaceMarks workspace={workspace} />,
    ...(workspace.active !== undefined ? { active: workspace.active } : {}),
    ...(workspace.render ? { render: workspace.render } : {}),
  }));
  return (
    <SettingsSidebar
      back={back}
      groups={[
        { id: 'you', label: 'You', items: you },
        {
          id: 'workspaces',
          label: 'Workspaces',
          items: workspaceItems,
          ...(afterWorkspaces !== undefined ? { content: afterWorkspaces } : {}),
        },
        ...(integrations.length > 0
          ? [{ id: 'integrations', label: 'Integrations', items: integrations }]
          : []),
      ]}
    />
  );
}

/** One row of the workspace page that opens a settings page, with a value and a chevron. */
export function SettingsLinkRow({
  label,
  description,
  value,
  render,
  className,
  ...props
}: Omit<React.ComponentProps<'a'>, 'children'> & {
  label: React.ReactNode;
  description?: React.ReactNode;
  /** A short value at the end, such as a count. */
  value?: React.ReactNode;
  /** The link element, e.g. a router `<Link to="…" />`. */
  render: React.ReactElement;
}) {
  return React.cloneElement(
    render,
    {
      'data-slot': 'card-row',
      className: cn(
        'flex min-h-11 items-center gap-3 px-(--card-spacing) py-2 text-ui outline-none not-last:border-b not-last:border-border hover:bg-hover focus-visible:bg-hover',
        (render.props as { className?: string }).className,
        className,
      ),
      ...props,
    } as React.HTMLAttributes<HTMLElement>,
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium text-fg">{label}</span>
        {description ? <span className="text-xs text-fg-tertiary">{description}</span> : null}
      </span>
      {value !== undefined ? (
        <span className="shrink-0 text-fg-tertiary tabular-nums">{value}</span>
      ) : null}
      <IconChevronRight aria-hidden className="size-3.5 shrink-0 text-fg-faint" stroke={2} />
    </>,
  );
}

/** The pages a workspace's settings page links to; a missing link hides its row. */
export interface WorkspaceSettingsLinks {
  /** The workspace's mail accounts (its section of the Accounts page). */
  accounts?: React.ReactElement;
  compose?: React.ReactElement;
  ai?: React.ReactElement;
  screener?: React.ReactElement;
  calendar?: React.ReactElement;
}

/** One more page of the workspace, listed in order unless `after` places it. */
export interface WorkspaceSettingsExtraLink {
  /** Unique among the extra links; another link's `after` names it. */
  id: string;
  label: React.ReactNode;
  /** One line under the label. */
  description?: React.ReactNode;
  /** Shown at the row's end, e.g. a count. */
  value?: React.ReactNode;
  /** The link element, e.g. a router `<Link to="…" />`. */
  render: React.ReactElement;
  /**
   * The row this one follows: another extra link's `id`. Last when omitted, or when that row is
   * not shown.
   */
  after?: string | undefined;
}

export interface WorkspaceSettingsPageProps {
  workspace: WorkspaceSummary;
  links: WorkspaceSettingsLinks;
  /** The workspace's own pages, as rows in order (or after their `after`). */
  extraLinks?: readonly WorkspaceSettingsExtraLink[] | undefined;
  /** One line under the name. */
  note?: React.ReactNode;
  /** Why the workspace cannot be used right now, one line shown in place of its pages. */
  lockedReason?: React.ReactNode;
  /** Shown in place of its pages instead of `lockedReason`; may carry actions. */
  lockedContent?: React.ReactNode;
  /** How many mail accounts the workspace has, beside Accounts. */
  accountCount?: number | undefined;
  /** Rendered at the end of the page. */
  children?: React.ReactNode;
}

/**
 * The order of a workspace's own rows: each link placed in list order after the row its `after`
 * names (after the links already placed there). A link whose `after` names a later link waits
 * until that one is placed; one with no `after`, an unknown one or one in a loop goes last.
 */
function orderRows(
  extraLinks: readonly WorkspaceSettingsExtraLink[],
): WorkspaceSettingsExtraLink[] {
  const out: WorkspaceSettingsExtraLink[] = [];
  const keyOf = (row: WorkspaceSettingsExtraLink) => row.id;
  const known = new Set(extraLinks.map((link) => link.id));
  const lastAfter = new Map<string, string>();
  const placed = (key: string) => out.some((row) => keyOf(row) === key);
  const place = (link: WorkspaceSettingsExtraLink, last: boolean) => {
    const after = link.after;
    if (last || after === undefined || !known.has(after)) {
      out.push(link);
      return;
    }
    const at = out.findIndex((row) => keyOf(row) === (lastAfter.get(after) ?? after));
    out.splice(at + 1, 0, link);
    lastAfter.set(after, link.id);
  };
  let pending = [...extraLinks];
  while (pending.length > 0) {
    const waiting = pending.filter(
      (link) => link.after !== undefined && known.has(link.after) && !placed(link.after),
    );
    const ready = pending.filter((link) => !waiting.includes(link));
    if (ready.length === 0) {
      for (const link of waiting) place(link, true);
      break;
    }
    for (const link of ready) place(link, false);
    pending = waiting;
  }
  return out;
}

/**
 * A workspace's settings page: its own settings (its built-in links and the extra links), then
 * the mail settings that belong to it, then `children`.
 */
export function WorkspaceSettingsPage({
  workspace,
  links,
  extraLinks = [],
  note,
  lockedReason,
  lockedContent,
  accountCount,
  children,
}: WorkspaceSettingsPageProps) {
  const workspaceRows = orderRows(extraLinks).map((row) => (
    <SettingsLinkRow
      key={`extra:${row.id}`}
      label={row.label}
      description={row.description}
      value={row.value}
      render={row.render}
    />
  ));
  const locked = Boolean(lockedContent || lockedReason);
  const mailRows = [
    links.accounts && (
      <SettingsLinkRow
        key="accounts"
        label="Accounts"
        value={accountCount?.toLocaleString()}
        render={links.accounts}
      />
    ),
    links.compose && (
      <SettingsLinkRow
        key="compose"
        label="Compose"
        description="Signatures and templates"
        render={links.compose}
      />
    ),
    links.ai && (
      <SettingsLinkRow key="ai" label="AI" description="Labels and automations" render={links.ai} />
    ),
    links.screener && <SettingsLinkRow key="screener" label="Screener" render={links.screener} />,
    links.calendar && <SettingsLinkRow key="calendar" label="Calendar" render={links.calendar} />,
  ].filter(Boolean);
  return (
    <SettingsPage
      title={
        <span className="flex items-center gap-2.5">
          <WorkspaceIcon workspace={workspace} size={32} />
          <span className="min-w-0 truncate">{workspace.name}</span>
          <WorkspaceMarks workspace={workspace} />
        </span>
      }
      description={note}
    >
      {lockedContent ? (
        <SettingsSection data-testid="workspace-settings-locked">{lockedContent}</SettingsSection>
      ) : lockedReason ? (
        <SettingsSection data-testid="workspace-settings-locked">
          <p className="text-ui text-fg-secondary">{lockedReason}</p>
        </SettingsSection>
      ) : null}
      {!locked && workspaceRows.length > 0 ? (
        <SettingsSection data-testid="workspace-settings-workspace">
          <Card>{workspaceRows}</Card>
        </SettingsSection>
      ) : null}
      {!locked && mailRows.length > 0 ? (
        <SettingsSection
          title="Mail settings for this workspace"
          data-testid="workspace-settings-mail"
        >
          <Card>{mailRows}</Card>
        </SettingsSection>
      ) : null}
      {children}
    </SettingsPage>
  );
}
