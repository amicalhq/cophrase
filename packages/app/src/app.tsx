// SPDX-License-Identifier: AGPL-3.0-only

import { TooltipProvider } from '@cophrase/ui';
import { TrayToaster } from './tray/toaster.tsx';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  Navigate,
  RouterProvider,
} from '@tanstack/react-router';
import { ActivityPage } from './ai/activity/page.tsx';
import { BriefsPage, validateBriefsSearch } from './ai/briefs/page.tsx';
import { AppearanceProvider } from './appearance.tsx';
import { CalendarPage, validateCalendarSearch } from './calendar/page.tsx';
import { queryClient } from './data.ts';
import { HomeProvider } from './home/home-context.tsx';
import { ToastBoundary } from './toast-boundary.tsx';
import { isBuiltInView } from './mail/format.ts';
import { isPresetRoute } from './mail/views.tsx';
import { MailPage, validateMailSearch } from './routes/mail.tsx';
import { NotificationsSettingsPage } from './routes/settings/notifications.tsx';
import { SearchPage, validateSearchParams } from './routes/search.tsx';
import { InboxPage, LabelByNamePage, PresetViewPage, SavedViewPage } from './routes/views.tsx';
import { AccountsPage, validateAccountsSearch } from './routes/settings/accounts.tsx';
import { LabelsSettingsPage, validateLabelsSearch } from './routes/settings/ai-labels.tsx';
import { AppearancePage } from './routes/settings/appearance.tsx';
import { SettingsShell } from './routes/settings/layout.tsx';
import { DraftListPage } from './compose/lists.tsx';
import { KeyboardProvider } from './keyboard/provider.tsx';
import { TriageProvider } from './mail/triage-ui.tsx';
import { ShellLayout } from './shell.tsx';
import { WorkspacesGate } from './workspace/gate.tsx';
import {
  BUILT_IN_WORKSPACE_PAGES,
  WorkspaceOverviewPage,
  WorkspaceScopedPage,
} from './routes/settings/workspaces.tsx';
import { ShellSlotsProvider } from './shell-slots.tsx';
import { OnboardingGate } from './onboarding/gate.tsx';
import { OnboardingPage } from './onboarding/page.tsx';
import { DesktopSettingsOpener } from './desktop-settings.tsx';
import { RouteError, RouteNotFound } from './route-states.tsx';
import type { AppExtension } from './extension/types.ts';
import {
  checkExtensionPaths,
  checkExtensionWorkspacePages,
  extensionRoutes,
  treePaths,
  type ExtensionRoutes,
} from './extension/routes.ts';
import { ExtensionGate } from './extension/use.tsx';

const rootRoute = createRootRoute({
  component: () => (
    <QueryClientProvider client={queryClient}>
      <AppearanceProvider>
        <TooltipProvider delay={400}>
          <DesktopSettingsOpener />
          <Outlet />
          <ToastBoundary>
            <TrayToaster />
          </ToastBoundary>
        </TooltipProvider>
      </AppearanceProvider>
    </QueryClientProvider>
  ),
});

const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'shell',
  // Extension gates wrap the whole frame: a gate decides whether the app may show before
  // anything of the frame mounts. With no extension it renders its children as they are.
  component: () => (
    <ExtensionGate>
      <WorkspacesGate>
        <KeyboardProvider>
          <TriageProvider>
            <HomeProvider>
              <ShellSlotsProvider>
                <OnboardingGate>
                  <ShellLayout />
                </OnboardingGate>
              </ShellSlotsProvider>
            </HomeProvider>
          </TriageProvider>
        </KeyboardProvider>
      </WorkspacesGate>
    </ExtensionGate>
  ),
});

/** First-run setup, full screen outside the shell. */
const welcomeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/welcome',
  /**
   * `linkError`: a web sign-in that failed, carried over from the inbox it returned to, with
   * `linkAddress` and `linkWorkspace` when a link rule refused it.
   */
  validateSearch: (
    search: Record<string, unknown>,
  ): { linkError?: string; linkAddress?: string; linkWorkspace?: string } =>
    Object.fromEntries(
      (['linkError', 'linkAddress', 'linkWorkspace'] as const).flatMap((key) =>
        typeof search[key] === 'string' ? [[key, search[key]]] : [],
      ),
    ),
  component: function WelcomeRoute() {
    const search = welcomeRoute.useSearch();
    return <OnboardingPage linkError={search.linkError} linkSearch={search} />;
  },
});

/** Opens Home over the inbox (dismissing it lands on the inbox). */
const homeRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/home',
  component: () => <MailPage view="inbox" />,
});

/** The unified (or one mailbox's) inbox. */
const inboxRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/',
  validateSearch: validateMailSearch,
  component: function InboxRoute() {
    const { mailbox, thread, tab, ...filters } = inboxRoute.useSearch();
    return <InboxPage mailboxId={mailbox} threadId={thread} tab={tab} filters={filters} />;
  },
});

/** Built-in views other than the inbox: /mail/starred, /mail/sent, ... */
const viewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/mail/$view',
  validateSearch: validateMailSearch,
  component: function ViewRoute() {
    const { view } = viewRoute.useParams();
    const { mailbox, thread, tab: _tab, ...filters } = viewRoute.useSearch();
    if (isPresetRoute(view))
      return <PresetViewPage preset={view} mailboxId={mailbox} threadId={thread} />;
    // Unknown views, and the inbox (which lives at /), go to the inbox.
    if (!isBuiltInView(view) || view === 'inbox')
      return <Navigate to="/" search={mailbox ? { mailbox } : {}} replace />;
    return <MailPage view={view} mailboxId={mailbox} threadId={thread} filters={filters} />;
  },
});

/** A saved view. */
const savedViewRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/mail/view/$viewId',
  validateSearch: validateMailSearch,
  component: function SavedViewRoute() {
    const { viewId } = savedViewRoute.useParams();
    const { mailbox, thread } = savedViewRoute.useSearch();
    return <SavedViewPage viewId={viewId} mailboxId={mailbox} threadId={thread} />;
  },
});

/** One provider label or folder. */
const labelRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/mail/label/$labelId',
  validateSearch: validateMailSearch,
  component: function LabelRoute() {
    const { labelId } = labelRoute.useParams();
    const { mailbox, thread, tab: _tab, ...filters } = labelRoute.useSearch();
    return (
      <MailPage view={`label:${labelId}`} mailboxId={mailbox} threadId={thread} filters={filters} />
    );
  },
});

/** An app label merged by name across workspaces (`/mail/label/name/<name>`). */
const labelNameRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/mail/label/name/$name',
  validateSearch: validateMailSearch,
  component: function LabelNameRoute() {
    const { name } = labelNameRoute.useParams();
    const { mailbox, thread, tab: _tab, ...filters } = labelNameRoute.useSearch();
    return <LabelByNamePage name={name} mailboxId={mailbox} threadId={thread} filters={filters} />;
  },
});

const searchRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/search',
  validateSearch: validateSearchParams,
  component: function SearchRoute() {
    const { q, thread } = searchRoute.useSearch();
    return <SearchPage q={q} threadId={thread} />;
  },
});

/** Drafts, Outbox and Scheduled (the `draft` entity, not thread views). */
const draftsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/drafts',
  component: () => <DraftListPage list="drafts" />,
});
const outboxRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/outbox',
  component: () => <DraftListPage list="outbox" />,
});
const scheduledRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/scheduled',
  component: () => <DraftListPage list="scheduled" />,
});

/** Calendar: day/week/month/agenda (the main sidebar collapses while it is open). */
const calendarRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/calendar',
  validateSearch: validateCalendarSearch,
  component: function CalendarRoute() {
    const search = calendarRoute.useSearch();
    return <CalendarPage {...search} />;
  },
});

/** Briefs (a notification opens `/briefs?brief=<id>`) and Activity: AI screens in the shell. */
const briefsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/briefs',
  validateSearch: validateBriefsSearch,
  component: function BriefsRoute() {
    const { brief } = briefsRoute.useSearch();
    return <BriefsPage brief={brief} />;
  },
});
const activityRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/activity',
  component: ActivityPage,
});

// The example module's page. No navigation lists it: open it by its path.
const notesRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/notes',
  component: lazyRouteComponent(() => import('./routes/notes.tsx'), 'NotesPage'),
});

const settingsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/settings',
  component: SettingsShell,
});
const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/',
  // Settings always opens on Accounts, with one workspace or several.
  component: () => <Navigate to="/settings/accounts" replace />,
});
/** A workspace's settings page (several workspaces). */
const workspaceOverviewRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/workspaces/$workspaceId',
  component: function WorkspaceOverviewRoute() {
    const { workspaceId } = workspaceOverviewRoute.useParams();
    return <WorkspaceOverviewPage workspaceId={workspaceId} />;
  },
});
/** One of a workspace's settings pages, acting in that workspace. */
const workspaceScopedRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/workspaces/$workspaceId/$page',
  component: function WorkspaceScopedRoute() {
    const { workspaceId, page } = workspaceScopedRoute.useParams();
    return <WorkspaceScopedPage workspaceId={workspaceId} name={page} />;
  },
});
const accountsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/accounts',
  validateSearch: validateAccountsSearch,
  component: function AccountsRoute() {
    const search = accountsRoute.useSearch();
    return <AccountsPage {...search} />;
  },
});
/** Mailboxes was folded into Accounts (each account's name and color are in its details). */
const mailboxesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/mailboxes',
  component: () => <Navigate to="/settings/accounts" replace />,
});
const appearanceRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/appearance',
  component: AppearancePage,
});
const homeSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/home',
  component: lazyRouteComponent(() => import('./routes/settings/home.tsx'), 'HomeSettingsPage'),
});
const notificationsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/notifications',
  component: NotificationsSettingsPage,
});
const shortcutsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/shortcuts',
  component: lazyRouteComponent(() => import('./routes/settings/shortcuts.tsx'), 'ShortcutsPage'),
});
const composeSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/compose',
  component: lazyRouteComponent(
    () => import('./routes/settings/compose.tsx'),
    'ComposeSettingsPage',
  ),
});
const signaturesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/signatures',
  component: lazyRouteComponent(
    () => import('./routes/settings/signatures.tsx'),
    'SignaturesSettingsPage',
  ),
});
const templatesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/templates',
  component: lazyRouteComponent(
    () => import('./routes/settings/templates.tsx'),
    'TemplatesSettingsPage',
  ),
});
const identitiesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/identities',
  component: lazyRouteComponent(
    () => import('./routes/settings/identities.tsx'),
    'IdentitiesSettingsPage',
  ),
});
const appsSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/apps',
  component: lazyRouteComponent(() => import('./routes/settings/connected-apps.tsx'), 'AppsPage'),
});
const calendarsSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/calendars',
  component: lazyRouteComponent(
    () => import('./routes/settings/calendars.tsx'),
    'CalendarsSettingsPage',
  ),
});
const calendarSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/calendar',
  component: lazyRouteComponent(
    () => import('./routes/settings/calendar.tsx'),
    'CalendarSettingsPage',
  ),
});
const aiSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/ai',
  component: lazyRouteComponent(() => import('./routes/settings/ai.tsx'), 'AiSettingsPage'),
});
const labelsSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/labels',
  validateSearch: validateLabelsSearch,
  component: function LabelsRoute() {
    const search = labelsSettingsRoute.useSearch();
    return <LabelsSettingsPage {...search} />;
  },
});
const automationsSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/automations',
  component: lazyRouteComponent(
    () => import('./routes/settings/ai-automations.tsx'),
    'AutomationsSettingsPage',
  ),
});
const skillsSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/skills',
  component: lazyRouteComponent(
    () => import('./routes/settings/ai-skills.tsx'),
    'SkillsSettingsPage',
  ),
});
const dailyBriefSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/daily-brief',
  component: lazyRouteComponent(
    () => import('./routes/settings/ai-automations.tsx'),
    'DailyBriefSettingsPage',
  ),
});
const memoriesSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/memories',
  component: lazyRouteComponent(
    () => import('./routes/settings/ai-more.tsx'),
    'MemoriesSettingsPage',
  ),
});
const semanticSearchSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/semantic-search',
  component: lazyRouteComponent(
    () => import('./routes/settings/ai-more.tsx'),
    'SemanticSearchSettingsPage',
  ),
});
const webhooksSettingsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/webhooks',
  component: lazyRouteComponent(
    () => import('./routes/settings/ai-more.tsx'),
    'WebhooksSettingsPage',
  ),
});
const privacyRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: '/privacy',
  component: lazyRouteComponent(
    () => import('./routes/settings/privacy.tsx'),
    'PrivacySettingsPage',
  ),
});

/** Hidden component gallery: every component in light and dark side by side. */
const galleryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/_gallery',
  component: lazyRouteComponent(() => import('./routes/gallery.tsx'), 'GalleryPage'),
});

/**
 * The route tree: the built-in routes, typed, with the extension routes added under their
 * parents. The extension routes are spread as empty tuples so the tree's type stays the
 * built-in one (`Register` below); they are reached by string paths (`ExtensionLink`).
 */
function buildRouteTree(extra: ExtensionRoutes) {
  return rootRoute.addChildren([
    welcomeRoute,
    shellRoute.addChildren([
      inboxRoute,
      homeRoute,
      viewRoute,
      savedViewRoute,
      labelRoute,
      labelNameRoute,
      searchRoute,
      draftsRoute,
      outboxRoute,
      scheduledRoute,
      calendarRoute,
      briefsRoute,
      activityRoute,
      notesRoute,
      settingsRoute.addChildren([
        settingsIndexRoute,
        workspaceOverviewRoute,
        workspaceScopedRoute,
        accountsRoute,
        mailboxesRoute,
        appearanceRoute,
        shortcutsRoute,
        homeSettingsRoute,
        notificationsRoute,
        composeSettingsRoute,
        signaturesRoute,
        templatesRoute,
        identitiesRoute,
        appsSettingsRoute,
        calendarsSettingsRoute,
        calendarSettingsRoute,
        aiSettingsRoute,
        labelsSettingsRoute,
        automationsSettingsRoute,
        skillsSettingsRoute,
        dailyBriefSettingsRoute,
        memoriesSettingsRoute,
        semanticSearchSettingsRoute,
        webhooksSettingsRoute,
        privacyRoute,
        ...(extra.settings as []),
      ]),
      ...(extra.frame as []),
    ]),
    galleryRoute,
    ...(extra.page as []),
  ]);
}

/** The full paths of the built-in routes, for the check that no extension page takes one. */
function builtInPaths(): string[] {
  return treePaths(buildRouteTree({ page: [], frame: [], settings: [] }));
}

/**
 * The app's router, with the pages of `extensions` (installed, checked) added: `frame` routes
 * inside the frame, `page` routes beside it, and one `/settings/<id>` route per settings entry.
 * Called once by `mountApp`, after the list is installed and before any extension starts; it
 * throws when an extension page has the shape of one of the app's pages, or a per-workspace page
 * the name of one.
 */
export function createAppRouter(extensions: readonly AppExtension[] = []) {
  if (extensions.length > 0) {
    checkExtensionPaths(extensions, builtInPaths());
    checkExtensionWorkspacePages(extensions, BUILT_IN_WORKSPACE_PAGES);
  }
  const extra = extensionRoutes(extensions, {
    root: rootRoute,
    frame: shellRoute,
    settings: settingsRoute,
  });
  return createRouter({
    routeTree: buildRouteTree(extra),
    defaultPreload: 'intent',
    defaultErrorComponent: RouteError,
    defaultNotFoundComponent: RouteNotFound,
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module '@tanstack/react-router' {
  interface Register {
    router: AppRouter;
  }
}

export function App({ router }: { router: AppRouter }) {
  return <RouterProvider router={router} />;
}
