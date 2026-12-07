// SPDX-License-Identifier: AGPL-3.0-only

// An extension's `start` that refreshes a query everywhere it is cached: the page's cache and
// each workspace settings page's own (several workspaces).
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

const workspaceCache = new QueryClient();
vi.mock('../api.ts', () => ({ serverConnection: () => ({}) }));
vi.mock('../workspace/scope.tsx', () => ({
  settingsQueryClients: () => [workspaceCache],
  useSettingsScope: () => ({ key: '', api: {} }),
}));

const { invalidateEverywhere, queryClient } = await import('../data.ts');
const { installExtensions, startExtensions, uninstallExtensions } = await import('./install.ts');
const { defineExtension } = await import('./define.ts');

afterEach(() => uninstallExtensions());

describe('invalidateEverywhere from an extension', () => {
  it('marks the query stale in the page’s cache and every workspace settings cache', async () => {
    const listeners = new Set<(event: { type: string }) => void>();
    const transport = {
      subscribe: (listener: (event: { type: string }) => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    installExtensions([
      defineExtension({
        id: 'sample-refresh',
        start: () =>
          transport.subscribe((event) => {
            if (event.type === 'sample_done') void invalidateEverywhere({ queryKey: ['sample'] });
          }),
      }),
    ]);
    startExtensions();
    for (const client of [queryClient, workspaceCache]) {
      client.setQueryData(['sample'], 1);
      client.setQueryData(['other'], 1);
    }
    for (const listener of listeners) listener({ type: 'sample_done' });
    await vi.waitFor(() =>
      expect(workspaceCache.getQueryState(['sample'])?.isInvalidated).toBe(true),
    );
    expect(queryClient.getQueryState(['sample'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['other'])?.isInvalidated).toBe(false);
    uninstallExtensions();
    expect(listeners.size).toBe(0);
  });
});
