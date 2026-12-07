// SPDX-License-Identifier: AGPL-3.0-only

// Per-workspace settings pages (several workspaces). Settings → a workspace → Mailboxes, Compose,
// AI, ... are the same screens as with one workspace, acting in that workspace:
// the route wraps them in a `WorkspaceScope`, which
//
// - points the settings data modules' client (`settingsApi()`) at the workspace's `workspaceApi`,
// - gives them their own query cache (`settingsQueryClient()`), so two workspaces' answers never
//   mix, and
// - keys their synced collections by workspace (`settingsScopeKey()`).
//
// Hooks read the scope from context (`useSettingsScope()`), so a query made by the shell outside
// the scope never acts in it. Plain functions the scoped page calls (commands, uploads) read the
// scope on show (`settingsApi()`): one settings page shows at a time. Outside a scope (and with
// one workspace) everything is the shared client, as before.
import type { ApiClient } from '@cophrase/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { serverConnection } from '../api.ts';
import { queryClient } from '../data.ts';
import { apiFor, useWorkspaceVersion, workspaceSet } from './set.ts';

interface Scope {
  organizationId: string;
  api: ApiClient;
  queryClient: QueryClient;
}

let active: Scope | undefined;
const clients = new Map<string, QueryClient>();
/** Every scoped store's per-workspace instances, so a workspace that leaves drops them. */
const scopedStores = new Set<{ drop(key: string): void }>();

const ScopeContext = createContext<Scope | undefined>(undefined);

/** The client settings screens act through: the scoped workspace's, else the shared one. */
export function settingsApi(): ApiClient {
  return active?.api ?? serverConnection().api;
}

/** The query cache of the settings screen on show (a scoped workspace has its own). */
export function settingsQueryClient(): QueryClient {
  return active?.queryClient ?? queryClient;
}

export interface SettingsScope {
  /** '' outside a scope. */
  key: string;
  api: ApiClient;
}

/** The scope of the screen rendering (context): its key and client. */
export function useSettingsScope(): SettingsScope {
  const scope = useContext(ScopeContext);
  return scope
    ? { key: scope.organizationId, api: scope.api }
    : { key: '', api: serverConnection().api };
}

/** No scope: the shared client (the home, or the one workspace). */
export function rootSettingsScope(): SettingsScope {
  return { key: '', api: serverConnection().api };
}

/** The scope on show, for plain functions (commands from the screen on show). */
export function currentSettingsScope(): SettingsScope {
  return active
    ? { key: active.organizationId, api: active.api }
    : { key: '', api: serverConnection().api };
}

/** The workspace a settings screen acts in, or undefined outside a scope. */
export function useSettingsWorkspace(): string | undefined {
  return useContext(ScopeContext)?.organizationId;
}

/**
 * One store per settings scope, made on first use with that scope's client, and dropped (its
 * `dispose` run) when the workspace leaves the set (`disposeSettingsScope`).
 */
export function scopedStore<T>(
  make: (api: ApiClient) => T,
  dispose: (store: T) => void = cleanupCollections,
): (scope: SettingsScope) => T {
  const stores = new Map<string, { api: ApiClient; store: T }>();
  scopedStores.add({
    drop(key) {
      const found = stores.get(key);
      if (!found) return;
      stores.delete(key);
      try {
        dispose(found.store);
      } catch {
        // A store that fails to stop must not keep the others.
      }
    },
  });
  return (scope) => {
    const found = stores.get(scope.key);
    // A workspace's client changes when it comes back (it left the list and returned, or whether
    // it is the home changed).
    if (found && found.api === scope.api) return found.store;
    if (found) {
      stores.delete(scope.key);
      dispose(found.store);
    }
    const store = make(scope.api);
    stores.set(scope.key, { api: scope.api, store });
    return store;
  };
}

/** Stops a store's synced collections: the store itself, or each of its fields that is one. */
function cleanupCollections(store: unknown): void {
  const stop = (value: unknown) => {
    const cleanup = (value as { cleanup?: unknown } | null)?.cleanup;
    if (typeof cleanup === 'function') void (cleanup as () => Promise<void>).call(value);
  };
  if (store && typeof store === 'object' && 'cleanup' in store) return stop(store);
  for (const value of Object.values(store ?? {})) stop(value);
}

/**
 * A workspace left the set (removed, left, deleted): drops its settings cache and stores, so a
 * later page for it starts clean and nothing keeps syncing it.
 */
export function disposeSettingsScope(organizationId: string): void {
  if (active?.organizationId === organizationId) active = undefined;
  clients.get(organizationId)?.clear();
  clients.delete(organizationId);
  for (const store of scopedStores) store.drop(organizationId);
}

/** Every scoped settings cache, for invalidating a workspace's reads from outside its page. */
export function settingsQueryClientOf(organizationId: string): QueryClient | undefined {
  return clients.get(organizationId);
}

/** The settings caches of every workspace whose settings were opened on this page. */
export function settingsQueryClients(): QueryClient[] {
  return [...clients.values()];
}

/**
 * Shows `children` acting in `organizationId` (its client, cache and stores). Renders nothing
 * once the workspace is gone (the caller redirects).
 */
export function WorkspaceScope({
  organizationId,
  passive = false,
  children,
}: {
  organizationId: string;
  /**
   * Hooks only: one of several workspaces shown on one page (Accounts). The scope is not the one
   * on show for plain functions (`settingsApi()`), so commands there name their workspace.
   */
  passive?: boolean;
  children: ReactNode;
}) {
  useWorkspaceVersion();
  const listed = workspaceSet()
    .workspaces()
    .some((w) => w.organization.id === organizationId);
  // Read the client on every change of the set: a workspace with stores uses theirs, a
  // suspended one its own header-only client.
  const api = listed ? apiFor(organizationId) : undefined;
  const scope = useMemo<Scope | undefined>(() => {
    if (!api) return undefined;
    let client = clients.get(organizationId);
    if (!client) {
      client = new QueryClient();
      clients.set(organizationId, client);
    }
    return { organizationId, api, queryClient: client };
  }, [organizationId, api]);
  // Set while rendering, so the first render's reads already act in the workspace.
  if (scope && !passive) active = scope;
  useLayoutEffect(() => {
    if (!scope || passive) return;
    active = scope;
    return () => {
      if (active === scope) active = undefined;
    };
  }, [scope, passive]);
  if (!scope) return null;
  return (
    <ScopeContext.Provider value={scope}>
      <QueryClientProvider client={scope.queryClient}>{children}</QueryClientProvider>
    </ScopeContext.Provider>
  );
}
