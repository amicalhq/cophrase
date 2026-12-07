// SPDX-License-Identifier: AGPL-3.0-only

import {
  createDemoNotesCollection,
  isApiClientError,
  demoNoteScope,
  type DemoNotesCollection,
  type SyncStatus,
} from '@cophrase/client';
import type { CapabilitiesResponse, Scope, SessionResponse } from '@cophrase/contracts';
import { QueryClient, useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { serverConnection } from './api.ts';
import { settingsQueryClients, useSettingsScope } from './workspace/scope.tsx';

export const queryClient = new QueryClient();

const retry = {
  retry: true,
  retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 15_000),
} as const;

/**
 * Marks matching queries stale in the page's cache and in every workspace settings page's cache
 * (several workspaces: each workspace's settings read through a cache of their own), so each
 * reads again where it shows.
 */
export function invalidateEverywhere(
  filters: Parameters<QueryClient['invalidateQueries']>[0],
): Promise<void> {
  return Promise.all(
    [queryClient, ...settingsQueryClients()].map((client) => client.invalidateQueries(filters)),
  ).then(() => undefined);
}

/**
 * Capabilities, retried with backoff for as long as the server is unreachable. In a workspace's
 * settings page (`WorkspaceScope`), that workspace's, through its client.
 */
export function useCapabilities() {
  const scope = useSettingsScope();
  return useQuery({
    queryKey: scope.key ? ['capabilities', scope.key] : ['capabilities'],
    queryFn: () => scope.api.capabilities.get(),
    staleTime: 60_000,
    ...retry,
  });
}

/**
 * The caller, the organization and the readable scopes (`GET /v1/session`): the home's, or in a
 * workspace's settings page that workspace's.
 */
export function useSession() {
  const scope = useSettingsScope();
  return useQuery({
    queryKey: scope.key ? ['session', scope.key] : ['session'],
    queryFn: () => scope.api.session.get(),
    staleTime: 60_000,
    ...retry,
    // Not known to the server, or in no workspace: retrying can't help.
    retry: (_count: number, error: unknown) =>
      !(isApiClientError(error) && (error.status === 401 || error.status === 403)),
  });
}

/** Demo notes live in the active organization's scope, if the session can read it. */
export function notesDemoScope(
  session: SessionResponse,
  capabilities: CapabilitiesResponse,
): Scope | undefined {
  const capability = capabilities.capabilities.demoNotes;
  if (!capability || capability.enabled === false) return undefined;
  const scope = demoNoteScope(session.organization.id);
  return session.scopes.some((s) => s.type === scope.type && s.id === scope.id) ? scope : undefined;
}

function isEnabled(capabilities: CapabilitiesResponse, name: string): boolean {
  const capability = capabilities.capabilities[name];
  return capability !== undefined && capability.enabled !== false;
}

export type ServerState =
  | { state: 'loading' }
  | { state: 'unreachable' }
  | {
      state: 'ready';
      session: SessionResponse;
      notesScope: Scope | undefined;
      /** The server offers the mail module. */
      mail: boolean;
    };

/** Session and capabilities together, for screens that need both. */
export function useServer(): ServerState {
  const session = useSession();
  const capabilities = useCapabilities();
  if (session.isSuccess && capabilities.isSuccess) {
    return {
      state: 'ready',
      session: session.data,
      notesScope: notesDemoScope(session.data, capabilities.data),
      mail: isEnabled(capabilities.data, 'mail'),
    };
  }
  if (session.failureCount > 0 || capabilities.failureCount > 0) return { state: 'unreachable' };
  return { state: 'loading' };
}

const collections = new Map<string, DemoNotesCollection>();

/**
 * One collection per scope for the lifetime of the page. The default gcTime keeps it
 * syncing for a while after the list unmounts, and its status store keeps the last
 * value, so the sidebar indicator stays accurate on other screens.
 */
export function demoNotesFor(scope: Scope): DemoNotesCollection {
  const key = `${scope.type}:${scope.id}`;
  let collection = collections.get(key);
  if (!collection) {
    collection = createDemoNotesCollection(serverConnection().api, [scope]);
    collections.set(key, collection);
  }
  return collection;
}

export function useSyncStatus(collection: DemoNotesCollection | undefined): SyncStatus | undefined {
  return useSyncExternalStore(
    (onChange) => collection?.utils.status.subscribe(onChange) ?? (() => {}),
    () => collection?.utils.status.get(),
  );
}
