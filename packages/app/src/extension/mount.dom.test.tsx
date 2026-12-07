// SPDX-License-Identifier: AGPL-3.0-only

// @vitest-environment jsdom
// `mountApp` paints the theme, checks and installs the extensions, builds the router with them
// (where pages colliding with the app's fail), runs each `start`, then renders.
import { afterEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];

let routerFails = false;
vi.mock('../app.tsx', () => ({
  App: () => null,
  createAppRouter: (extensions: readonly { id: string }[]) => {
    calls.push(`router ${extensions.map((extension) => extension.id).join(',')}`);
    if (routerFails) throw new Error('page of the app');
    return {};
  },
}));
vi.mock('@cophrase/ui', () => ({ applyCachedTheme: () => calls.push('theme') }));
vi.mock('react-dom/client', () => ({
  createRoot: () => ({ render: () => calls.push('render') }),
}));

const { mountApp } = await import('../mount.tsx');
const { installedExtensions, uninstallExtensions } = await import('./install.ts');

afterEach(() => {
  uninstallExtensions();
  calls.length = 0;
  routerFails = false;
});

describe('mountApp', () => {
  it('starts the extensions and builds the router before the first render', () => {
    mountApp(document.createElement('div'), {
      onboarding: false,
      extensions: [
        { id: 'reports', start: () => void calls.push('start reports') },
        { id: 'sample', start: () => void calls.push('start sample') },
      ],
    });
    expect(calls).toEqual([
      'theme',
      'router reports,sample',
      'start reports',
      'start sample',
      'render',
    ]);
    expect(installedExtensions().map((extension) => extension.id)).toEqual(['reports', 'sample']);
  });

  it('mounts with no extension when the option is left out', () => {
    mountApp(document.createElement('div'), { onboarding: false });
    expect(calls).toEqual(['theme', 'router ', 'render']);
    expect(installedExtensions()).toEqual([]);
  });

  it('fails before rendering when the list is not valid', () => {
    expect(() =>
      mountApp(document.createElement('div'), { extensions: [{ id: 'Not Valid' }] }),
    ).toThrow(/kebab-case/);
    expect(calls).toEqual(['theme']);
    expect(installedExtensions()).toEqual([]);
  });

  it('fails on the router before any extension starts, and leaves nothing installed', () => {
    routerFails = true;
    expect(() =>
      mountApp(document.createElement('div'), {
        extensions: [{ id: 'reports', start: () => void calls.push('start reports') }],
      }),
    ).toThrow('page of the app');
    expect(calls).toEqual(['theme', 'router reports']);
    expect(installedExtensions()).toEqual([]);
  });

  it('names a start that throws, undoes the earlier starts and does not render', () => {
    expect(() =>
      mountApp(document.createElement('div'), {
        extensions: [
          { id: 'reports', start: () => () => calls.push('stop reports') },
          {
            id: 'broken',
            start: () => {
              throw new Error('no connection');
            },
          },
        ],
      }),
    ).toThrow('Extension "broken": start failed');
    expect(calls).toEqual(['theme', 'router reports,broken', 'stop reports']);
    expect(installedExtensions()).toEqual([]);
  });
});
