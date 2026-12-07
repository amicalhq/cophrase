// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// The app's own router with and without extensions: what `mountApp` builds. In a page: without
// a document the router reuses the first tree it processed for the same root route.
import { IconChartBar } from '@tabler/icons-react';
import { describe, expect, it } from 'vitest';
import { createAppRouter } from '../app.tsx';
import type { AppExtension } from './types.ts';

const sample: AppExtension = {
  id: 'sample',
  routes: [
    { path: '/reports/$reportId', placement: 'frame', component: () => null },
    { path: '/shared-report/$token', placement: 'page', component: () => null },
  ],
  settings: [
    {
      id: 'reports',
      group: 'workspace',
      label: 'Reports',
      icon: IconChartBar,
      component: () => null,
    },
  ],
};

const routeIds = (router: { routesById: Record<string, unknown> }) =>
  Object.keys(router.routesById).sort();
const route = (router: { routesByPath: Record<string, unknown> }, path: string) =>
  router.routesByPath[path] as { parentRoute: { id: string; isRoot: boolean } } | undefined;

describe('createAppRouter', () => {
  it('builds the same tree with no extension, every time', () => {
    const ids = routeIds(createAppRouter());
    expect(routeIds(createAppRouter([]))).toEqual(ids);
    expect(ids).toContain('/shell');
    expect(ids).toContain('/shell/settings/accounts');
    expect(ids.some((id) => id.includes('reports'))).toBe(false);
  });

  it('adds frame pages under the frame, page routes under the root, settings under settings', () => {
    const plain = routeIds(createAppRouter([]));
    const router = createAppRouter([sample]);
    expect(routeIds(router).filter((id) => !plain.includes(id))).toEqual([
      '/shared-report/$token',
      '/shell/reports/$reportId',
      '/shell/settings/reports',
    ]);
    expect(route(router, '/reports/$reportId')?.parentRoute.id).toBe('/shell');
    expect(route(router, '/shared-report/$token')?.parentRoute.isRoot).toBe(true);
    expect(route(router, '/settings/reports')?.parentRoute.id).toBe('/shell/settings');
    // Building it again with no extension leaves none behind.
    expect(routeIds(createAppRouter([]))).toEqual(plain);
  });

  it('refuses an extension page on a path of the app', () => {
    expect(() =>
      createAppRouter([{ ...sample, settings: [{ ...sample.settings![0]!, id: 'accounts' }] }]),
    ).toThrow('"/settings/accounts" has the shape of the app\'s page "/settings/accounts"');
    expect(() =>
      createAppRouter([
        {
          id: 'sample',
          routes: [{ path: '/calendar', placement: 'frame', component: () => null }],
        },
      ]),
    ).toThrow('"/calendar" has the shape of the app\'s page "/calendar"');
  });

  it('refuses an extension page hidden by or hiding a page of the app', () => {
    const frame = (path: string): AppExtension => ({
      id: 'sample',
      routes: [{ path, placement: 'frame', component: () => null }],
    });
    // A fixed segment where the app has a parameter would take over one of its views.
    expect(() => createAppRouter([frame('/mail/starred')])).toThrow(
      'has the shape of the app\'s page "/mail/$view"',
    );
    // The same shape under another parameter name would never render.
    expect(() => createAppRouter([frame('/mail/label/$other')])).toThrow(/shape of the app/);
    // Case does not make another path.
    expect(() => createAppRouter([frame('/Calendar')])).toThrow(/shape of the app/);
    expect(() => createAppRouter([frame('/mail/view/$viewId/report')])).not.toThrow();
  });

  it('refuses a per-workspace page named like one of the app’s', () => {
    const perWorkspace = (fields: { id: string; page?: string }): AppExtension => ({
      id: 'sample',
      settings: [
        {
          ...sample.settings![0]!,
          id: fields.id,
          perWorkspace: fields.page !== undefined ? { page: fields.page } : {},
        },
      ],
    });
    expect(() => createAppRouter([perWorkspace({ id: 'exports', page: 'compose' })])).toThrow(
      'Extension "sample": per-workspace page "compose" is a per-workspace page of the app',
    );
    expect(() => createAppRouter([perWorkspace({ id: 'screener' })])).toThrow(
      'per-workspace page "screener" is a per-workspace page of the app',
    );
    // A workspace's `mailboxes` page leads to Accounts, so it is taken too.
    expect(() => createAppRouter([perWorkspace({ id: 'exports', page: 'mailboxes' })])).toThrow(
      'per-workspace page "mailboxes" is a per-workspace page of the app',
    );
    expect(() => createAppRouter([perWorkspace({ id: 'exports' })])).not.toThrow();
  });
});
