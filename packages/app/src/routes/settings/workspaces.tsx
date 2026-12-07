// SPDX-License-Identifier: AGPL-3.0-only

// Settings with several workspaces: a "You" group (Accounts, for every workspace, and pages about
// you, kept in the home), "Workspaces", each opening its page (its own pages, then its mail
// settings), and "Integrations". Per-workspace pages are the usual settings screens acting in
// that workspace (`WorkspaceScope`), so they need no workspace picker. A settings entry of an
// extension with `perWorkspace` is also a page of each workspace, listed on its page.
import {
  AppHeader,
  SettingsPage,
  WorkspaceSettingsPage,
  WorkspaceSettingsSidebar,
  type WorkspaceSettingsExtraLink,
  type WorkspaceSummary as UiWorkspaceSummary,
} from '@cophrase/ui';
import { Link, Navigate, useLocation } from '@tanstack/react-router';
import type { WorkspaceSummary } from '@cophrase/contracts';
import type { WorkspaceMark } from '../../extension/types.ts';
import { workspacePageShown, workspacePageValue } from '../../extension/install.ts';
import {
  extensionSettings,
  Region,
  useWorkspaceMarks,
  useWorkspacePageHooks,
  type WorkspacePageHooks,
} from '../../extension/use.tsx';
import { useMailboxes } from '../../mail/hooks.ts';
import { accountsLink } from '../../workspace/settings-links.ts';
import type { SettingsItem } from './layout.tsx';
import { lazy, Suspense, useMemo, type ComponentType } from 'react';
import { useWorkspacesCapabilities } from '../../workspace/capabilities.ts';
import { uiWorkspace } from '../../workspace/ui-summary.ts';
import { WorkspaceScope } from '../../workspace/scope.tsx';
import { useWorkspaceSummaries } from '../../workspace/set.ts';

/** A workspace's mark as the props of its `@cophrase/ui` summary: its badge and lock. */
export function markProps(
  mark: WorkspaceMark | undefined,
): Pick<UiWorkspaceSummary, 'badge' | 'locked'> {
  return {
    ...(mark?.badge !== undefined ? { badge: mark.badge } : {}),
    ...(mark?.locked ? { locked: true } : {}),
  };
}

/**
 * The settings sidebar with several workspaces. `items` are the one-workspace sidebar's pages, in
 * order; its "You" and "Integrations" groups show here as they are.
 */
export function WorkspacesSettingsSidebar({ items }: { items: readonly SettingsItem[] }) {
  const { pathname } = useLocation();
  const summaries = useWorkspaceSummaries();
  const markOf = useWorkspaceMarks();
  return (
    <WorkspaceSettingsSidebar
      back={<Link to="/" />}
      you={items.filter((item) => item.group === 'you')}
      integrations={items.filter((item) => item.group === 'integrations')}
      workspaces={summaries.map((summary) => ({
        ...uiWorkspace(summary),
        ...markProps(markOf(summary.organization.id)),
        active: pathname.startsWith(`/settings/workspaces/${summary.organization.id}`),
        render: (
          <Link
            to="/settings/workspaces/$workspaceId"
            params={{ workspaceId: summary.organization.id }}
          />
        ),
      }))}
      afterWorkspaces={<Region name="settings.workspaces" />}
    />
  );
}

const page = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) =>
  lazy(async () => ({ default: (await load())[name] }));

/** Per-workspace pages: their title and screen. */
const PAGES: Record<string, { title: string; component: ComponentType }> = {
  compose: {
    title: 'Compose',
    // Sending, then the workspace's signatures and templates (one page, as its link says).
    component: lazy(async () => {
      const [compose, signatures, templates] = await Promise.all([
        import('./compose.tsx'),
        import('./signatures.tsx'),
        import('./templates.tsx'),
      ]);
      return {
        default: function WorkspaceCompose() {
          return (
            <>
              <compose.ComposeSettingsPage />
              <signatures.SignaturesSettingsPage />
              <templates.TemplatesSettingsPage />
            </>
          );
        },
      };
    }),
  },
  signatures: {
    title: 'Signatures',
    component: page(() => import('./signatures.tsx'), 'SignaturesSettingsPage'),
  },
  templates: {
    title: 'Templates',
    component: page(() => import('./templates.tsx'), 'TemplatesSettingsPage'),
  },
  identities: {
    title: 'Identities',
    component: page(() => import('./identities.tsx'), 'IdentitiesSettingsPage'),
  },
  ai: { title: 'AI', component: page(() => import('./ai.tsx'), 'AiSettingsPage') },
  labels: {
    title: 'Labels',
    component: lazy(async () => {
      const { LabelsSettingsPage, validateLabelsSearch } = await import('./ai-labels.tsx');
      // `?edit=<label>` opens that label's editor, as on the one-workspace page.
      return {
        default: function ScopedLabels() {
          const search = useLocation({ select: (l) => l.search as Record<string, unknown> });
          return <LabelsSettingsPage {...validateLabelsSearch(search)} />;
        },
      };
    }),
  },
  'daily-brief': {
    title: 'Daily brief',
    component: page(() => import('./ai-automations.tsx'), 'DailyBriefSettingsPage'),
  },
  webhooks: {
    title: 'Webhooks',
    component: page(() => import('./ai-more.tsx'), 'WebhooksSettingsPage'),
  },
  automations: {
    title: 'Automations',
    component: page(() => import('./ai-automations.tsx'), 'AutomationsSettingsPage'),
  },
  screener: {
    title: 'Screener',
    component: page(() => import('./notifications.tsx'), 'NotificationsSettingsPage'),
  },
  calendar: {
    title: 'Calendar',
    component: page(() => import('./calendar.tsx'), 'CalendarSettingsPage'),
  },
  calendars: {
    title: 'Calendars',
    component: page(() => import('./calendars.tsx'), 'CalendarsSettingsPage'),
  },
  privacy: {
    title: 'Privacy',
    component: page(() => import('./privacy.tsx'), 'PrivacySettingsPage'),
  },
};

/** A per-workspace page by name: a built-in one, else an extension's settings entry. */
function workspacePage(name: string): { title: string; component: ComponentType } | undefined {
  if (Object.hasOwn(PAGES, name)) return PAGES[name];
  const entry = extensionSettings().find(
    (candidate) => candidate.perWorkspace && (candidate.perWorkspace.page ?? candidate.id) === name,
  );
  if (!entry) return undefined;
  return { title: entry.perWorkspace?.title ?? entry.label, component: entry.component };
}

export function isWorkspacePage(name: string): boolean {
  return workspacePage(name) !== undefined;
}

/**
 * The names of the built-in per-workspace pages, and `mailboxes` (which leads to Accounts). An
 * extension's per-workspace page may not take one (`checkExtensionWorkspacePages`, at mount).
 */
export const BUILT_IN_WORKSPACE_PAGES: readonly string[] = Object.freeze([
  ...Object.keys(PAGES),
  'mailboxes',
]);

/**
 * The extension pages `workspace` lists on its page. `hooked`: what the entries' hooks
 * (`perWorkspace.useShown`, `useValue`) answered for it this render (`useWorkspacePageHooks`).
 */
export function extensionWorkspaceLinks(
  workspace: WorkspaceSummary,
  hooked?: WorkspacePageHooks,
): {
  id: string;
  label: string;
  page: string;
  after?: string;
  description?: string;
  value?: string;
}[] {
  return extensionSettings().flatMap((entry) => {
    const per = entry.perWorkspace;
    if (!per || !workspacePageShown(entry, workspace)) return [];
    const answered = hooked?.get(entry);
    if (answered?.shown === false) return [];
    const value = answered?.value ?? workspacePageValue(entry, workspace);
    return [
      {
        id: entry.id,
        label: per.title ?? entry.label,
        page: per.page ?? entry.id,
        ...(per.after !== undefined ? { after: per.after } : {}),
        ...(per.description !== undefined ? { description: per.description } : {}),
        ...(value !== undefined ? { value } : {}),
      },
    ];
  });
}

function link(workspaceId: string, name: string) {
  return <Link to="/settings/workspaces/$workspaceId/$page" params={{ workspaceId, page: name }} />;
}

/** A workspace's page: its own pages and its mail settings, then what extensions add. */
export function WorkspaceOverviewPage({ workspaceId }: { workspaceId: string }) {
  const summaries = useWorkspaceSummaries();
  const summary = summaries.find((s) => s.organization.id === workspaceId);
  if (!summary) {
    if (summaries.length === 0) return null;
    return <Navigate to="/settings/accounts" replace />;
  }
  return <WorkspaceOverview summary={summary} />;
}

/** The page of a listed workspace. */
function WorkspaceOverview({ summary }: { summary: WorkspaceSummary }) {
  const workspaceId = summary.organization.id;
  const capabilities = useWorkspacesCapabilities(useMemo(() => [workspaceId], [workspaceId]));
  const markOf = useWorkspaceMarks();
  const hooked = useWorkspacePageHooks(summary);
  // This workspace's capabilities (the page is outside its scope: the shell's are the home's).
  const own = capabilities.get(workspaceId)?.capabilities;
  const calendar = own?.calendar !== undefined && own.calendar.enabled !== false;
  const ai = own?.ai !== undefined && own.ai.enabled !== false;
  const accountCount = useMailboxes().entries.filter(
    (entry) => entry.mailbox.organizationId === workspaceId,
  ).length;
  const mark = markOf(workspaceId);
  // Locked by an extension, or suspended by the server: its pages give way to why.
  const locked = mark?.locked !== undefined || summary.access.state === 'suspended';
  const lockedReason = locked
    ? (mark?.locked?.reason ?? `${summary.organization.name} can’t be used right now.`)
    : undefined;
  // Keyed by page: an entry's `after` names another entry's page.
  const extraLinks: WorkspaceSettingsExtraLink[] = extensionWorkspaceLinks(summary, hooked).map(
    (entry) => ({
      id: entry.page,
      label: entry.label,
      description: entry.description,
      value: entry.value,
      render: link(workspaceId, entry.page),
      after: entry.after,
    }),
  );
  return (
    <div
      className="flex min-h-full flex-col"
      data-testid="workspace-settings"
      data-workspace={workspaceId}
    >
      <AppHeader breadcrumb="Settings" title={summary.organization.name} />
      <WorkspaceSettingsPage
        workspace={{ ...uiWorkspace(summary), ...markProps(mark) }}
        accountCount={accountCount}
        links={{
          accounts: <Link {...accountsLink({ workspaceId })} />,
          compose: link(workspaceId, 'compose'),
          ...(ai ? { ai: link(workspaceId, 'ai') } : {}),
          screener: link(workspaceId, 'screener'),
          ...(calendar ? { calendar: link(workspaceId, 'calendar') } : {}),
        }}
        extraLinks={extraLinks}
        {...(mark?.note !== undefined ? { note: mark.note } : {})}
        {...(lockedReason !== undefined ? { lockedReason } : {})}
        {...(locked && mark?.lockedContent !== undefined
          ? { lockedContent: mark.lockedContent }
          : {})}
      >
        <Region name="settings.workspace" workspaceId={workspaceId} />
      </WorkspaceSettingsPage>
    </div>
  );
}

/** One per-workspace settings page, acting in that workspace. */
export function WorkspaceScopedPage({ workspaceId, name }: { workspaceId: string; name: string }) {
  const summaries = useWorkspaceSummaries();
  const summary = summaries.find((s) => s.organization.id === workspaceId);
  const entry = workspacePage(name);
  // The workspace is gone (left, removed, deleted): back to your own settings.
  if (!summary && summaries.length > 0) return <Navigate to="/settings/accounts" replace />;
  // Its Mailboxes page was folded into Accounts.
  if (name === 'mailboxes') return <Navigate {...accountsLink({ workspaceId })} replace />;
  if (!entry)
    return <Navigate to="/settings/workspaces/$workspaceId" params={{ workspaceId }} replace />;
  const Page = entry.component;
  const body = (
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  );
  return (
    <div
      className="flex min-h-full flex-col"
      data-testid="workspace-scoped-settings"
      data-workspace={workspaceId}
      data-page={name}
    >
      <AppHeader
        breadcrumb={
          <Link to="/settings/workspaces/$workspaceId" params={{ workspaceId }}>
            {summary?.organization.name ?? 'Workspace'}
          </Link>
        }
        title={entry.title}
      />
      <SettingsPage title={entry.title}>
        <WorkspaceScope key={workspaceId} organizationId={workspaceId}>
          {body}
        </WorkspaceScope>
      </SettingsPage>
    </div>
  );
}
