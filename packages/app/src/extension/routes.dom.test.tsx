// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// Extension pages in a router shaped like the app's: a root, a frame behind the gates, and a
// settings layout inside the frame.
import { IconChartBar } from '@tabler/icons-react';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useSearch,
  type AnyRoute,
} from '@tanstack/react-router';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installExtensions, uninstallExtensions } from './install.ts';
import {
  ExtensionLink,
  resolveExtensionTarget,
  useExtensionNavigate,
  useExtensionParams,
} from './links.tsx';
import { checkExtensionPaths, extensionRoutes, treePaths } from './routes.ts';
import type { AppExtension } from './types.ts';
import { ExtensionGate } from './use.tsx';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no scrolling; the router restores scroll after each navigation.
  window.scrollTo = () => {};
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  uninstallExtensions();
});

function ReportPage() {
  const { reportId } = useExtensionParams();
  const search = useSearch({ strict: false });
  const navigate = useExtensionNavigate();
  return (
    <main>
      report {reportId} {JSON.stringify(search)}
      <button
        onClick={() =>
          navigate('/shared-report/$token?from=report', {
            params: { token: 'a b' },
            search: { tab: 'all' },
          })
        }
      >
        share
      </button>
    </main>
  );
}

const sample: AppExtension = {
  id: 'sample',
  gate: ({ children }) => <div data-gate="sample">{children}</div>,
  routes: [
    {
      path: '/reports/$reportId',
      placement: 'frame',
      component: ReportPage,
      validateSearch: (search) => (typeof search.tab === 'string' ? { tab: search.tab } : {}),
    },
    {
      path: '/shared-report/$token',
      placement: 'page',
      component: () => <main>shared report</main>,
    },
  ],
  settings: [
    {
      id: 'reports',
      group: 'workspace',
      label: 'Reports',
      icon: IconChartBar,
      component: () => <main>report settings</main>,
    },
  ],
};

/** A router shaped like the app's, with the installed extensions' pages. */
function appLikeRouter(extensions: readonly AppExtension[], path: string) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const frame = createRoute({
    getParentRoute: () => rootRoute,
    id: 'frame',
    component: () => (
      <ExtensionGate>
        <nav>frame</nav>
        <Outlet />
      </ExtensionGate>
    ),
  });
  const home = createRoute({
    getParentRoute: () => frame,
    path: '/',
    component: () => (
      <main>
        home{' '}
        <ExtensionLink to="/reports/$reportId" params={{ reportId: 'r1' }} search={{ tab: 'week' }}>
          open
        </ExtensionLink>
      </main>
    ),
  });
  const settings = createRoute({
    getParentRoute: () => frame,
    path: '/settings',
    component: () => (
      <div data-settings="">
        <Outlet />
      </div>
    ),
  });
  const extra = extensionRoutes(extensions, {
    root: rootRoute,
    frame,
    settings,
  });
  const tree = rootRoute.addChildren([
    frame.addChildren([home, settings.addChildren(extra.settings), ...extra.frame]),
    ...extra.page,
  ]);
  return createRouter({
    routeTree: tree,
    history: createMemoryHistory({ initialEntries: [path] }),
    defaultNotFoundComponent: () => <p>not found</p>,
  });
}

async function show(path: string, extensions: readonly AppExtension[] = [sample]) {
  installExtensions(extensions);
  const router = appLikeRouter(extensions, path);
  await act(async () => {
    await router.load();
    root.render(<RouterProvider router={router} />);
  });
  return router;
}

describe('extension pages', () => {
  it('renders a frame page behind the gate, inside the frame, with params and search', async () => {
    await show('/reports/r1?tab=week');
    expect(container.innerHTML).toContain('data-gate="sample"');
    expect(container.querySelector('nav')?.textContent).toBe('frame');
    expect(container.querySelector('main')?.textContent).toContain('report r1 {"tab":"week"}');
  });

  it('renders a page route on its own, with no frame and no gate', async () => {
    await show('/shared-report/abc');
    expect(container.innerHTML).toBe('<main>shared report</main>');
  });

  it('renders a settings entry at /settings/<id> inside the settings layout', async () => {
    await show('/settings/reports');
    expect(container.querySelector('[data-settings] main')?.textContent).toBe('report settings');
    expect(container.innerHTML).toContain('data-gate="sample"');
  });

  it('navigates by ExtensionLink and useExtensionNavigate', async () => {
    const router = await show('/');
    const link = container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/reports/r1?tab=week');
    act(() => link.click());
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/reports/r1'));
    await vi.waitFor(() =>
      expect(container.querySelector('main')?.textContent).toContain('report r1'),
    );
    act(() => container.querySelector('button')!.click());
    await vi.waitFor(() => expect(container.innerHTML).toBe('<main>shared report</main>'));
    expect(router.state.location.href).toMatch(/^\/shared-report\/a%20b\?/);
    expect(router.state.location.search).toEqual({ from: 'report', tab: 'all' });
  });

  it('answers not found for an extension path with no extension installed', async () => {
    await show('/reports/r1', []);
    expect(container.textContent).toContain('not found');
    expect(container.innerHTML).not.toContain('data-gate');
  });
});

describe('resolveExtensionTarget', () => {
  it('fills in the parameters, encoded', () => {
    expect(
      resolveExtensionTarget({
        to: '/reports/$reportId/$part',
        params: { reportId: 'r/1', part: 'x' },
      }),
    ).toEqual({ pathname: '/reports/r%2F1/x', search: {} });
  });

  it('moves a query string in `to` into the search, under the given search', () => {
    expect(
      resolveExtensionTarget({ to: '/reports?tab=week&sort=date#top', search: { tab: 'month' } }),
    ).toEqual({ pathname: '/reports', search: { tab: 'month', sort: 'date' } });
  });

  it('throws for a parameter with no value', () => {
    expect(() => resolveExtensionTarget({ to: '/reports/$reportId' })).toThrow(
      'The link to "/reports/$reportId" needs a value for the parameter "reportId".',
    );
    expect(() =>
      resolveExtensionTarget({ to: '/reports/$reportId', params: { other: 'x' } }),
    ).toThrow(/reportId/);
  });
});

describe('treePaths and checkExtensionPaths', () => {
  it('lists the full paths of a tree and refuses extension pages on a built-in path', () => {
    const rootRoute = createRootRoute();
    const frame = createRoute({ getParentRoute: () => rootRoute, id: 'frame' });
    const settings = createRoute({ getParentRoute: () => frame, path: '/settings' });
    const accounts = createRoute({ getParentRoute: () => settings, path: '/accounts' });
    const index = createRoute({ getParentRoute: () => settings, path: '/' });
    const mail = createRoute({ getParentRoute: () => frame, path: '/mail/$view' });
    const tree = rootRoute.addChildren([
      frame.addChildren([settings.addChildren([accounts, index]), mail]),
    ]) as unknown as AnyRoute;
    const paths = treePaths(tree);
    expect(paths).toEqual([
      '/',
      '/',
      '/settings',
      '/settings/accounts',
      '/settings',
      '/mail/$view',
    ]);
    expect(() =>
      checkExtensionPaths(
        [{ id: 'sample', settings: [{ ...sample.settings![0]!, id: 'accounts' }] }],
        paths,
      ),
    ).toThrow(
      'Extension "sample": "/settings/accounts" has the shape of the app\'s page "/settings/accounts"',
    );
    expect(() =>
      checkExtensionPaths(
        [
          {
            id: 'sample',
            routes: [{ path: '/mail/$view', placement: 'frame', component: () => null }],
          },
        ],
        paths,
      ),
    ).toThrow(/has the shape of the app/);
    expect(() => checkExtensionPaths([sample], paths)).not.toThrow();
  });
});
