// SPDX-License-Identifier: AGPL-3.0-only

// The workspace as the settings screens see it: the caller's workspace and role (reads under
// `['workspace', ...]`, refetched after each change), the workspace commands, and organization
// settings (read through the change feed in the organization scope). Screens hide what the
// caller's role can't do; the server refuses it anyway.
import { createSyncedCollection, isApiClientError, type ApiClient } from '@cophrase/client';
import {
  OrganizationSetting,
  ORGANIZATION_SETTINGS_ENTITIES,
  WorkspaceResponse,
  defaultOrganizationSetting,
  roleAtLeast,
  type OrganizationSettingKey,
  type OrganizationSettingValue,
} from '@cophrase/contracts';
import { useLiveQuery } from '@tanstack/react-db';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { serverConnection } from '../api.ts';
import { queryClient } from '../data.ts';
import {
  scopedStore,
  settingsApi,
  settingsQueryClient,
  settingsQueryClientOf,
  useSettingsScope,
} from './scope.tsx';
import { CommandError } from '../command-error.ts';

const api = () => settingsApi();

type WorkspaceEvents = {
  subscribe: (listener: (event: { type: string; organizationId?: string }) => void) => () => void;
};

/**
 * The workspace changed (`workspace_changed`, from whoever changed it): every read under
 * `['workspace', ...]` is asked again, in that workspace's settings cache and in the shared one
 * (the home's, or the one workspace's). Returns the unsubscribe.
 */
export function refreshWorkspaceOnChange(
  transport: WorkspaceEvents,
  clientsFor: (organizationId: string | undefined) => readonly (QueryClient | undefined)[] = (
    organizationId,
  ) => [queryClient, organizationId ? settingsQueryClientOf(organizationId) : undefined],
): () => void {
  return transport.subscribe((event) => {
    if (event.type !== 'workspace_changed') return;
    for (const client of clientsFor(event.organizationId))
      void client?.invalidateQueries({ queryKey: ['workspace'] });
  });
}

let changesWatched = false;
function watchWorkspaceChanges() {
  if (changesWatched) return;
  changesWatched = true;
  refreshWorkspaceOnChange(serverConnection().transport);
}

/**
 * The caller's workspace and role, or null on a server without workspaces (the desktop's own
 * embedded server has none to manage).
 */
export function useWorkspace() {
  watchWorkspaceChanges();
  const { api: scoped } = useSettingsScope();
  return useQuery({
    queryKey: ['workspace'],
    queryFn: async () => {
      try {
        return await scoped.request(WorkspaceResponse, 'GET', '/v1/workspace');
      } catch (error) {
        if (isApiClientError(error) && error.status === 404) return null;
        throw error;
      }
    },
    staleTime: 30_000,
  });
}

/**
 * Whether the caller is an admin or owner of the workspace these settings show (false until
 * known: never show more than the server allows).
 */
export function useCanAdminister(): boolean {
  return roleAtLeast(useWorkspace().data?.role ?? 'member', 'admin');
}

/**
 * Sends a command in the workspace these settings show and refreshes the workspace reads; a
 * refusal throws.
 */
export async function runWorkspaceCommand<T = unknown>(type: string, payload: object): Promise<T> {
  const response = await api().commands.send({ type, payload });
  if (response.status === 'rejected') throw new CommandError(response.error);
  await settingsQueryClient().invalidateQueries({ queryKey: ['workspace'] });
  return response.result as T;
}

// ---------------------------------------------------------------------------------------------
// Organization settings

function createOrganizationSettings(connection: ApiClient) {
  return createSyncedCollection<OrganizationSetting, OrganizationSettingKey>({
    id: 'organization-setting',
    api: connection,
    entity: ORGANIZATION_SETTINGS_ENTITIES.organizationSetting,
    scopes: async () => {
      const session = await connection.session.get();
      return session.scopes.filter(
        (scope) => scope.type === 'organization' && scope.id === session.organization.id,
      );
    },
    parse: (data) => OrganizationSetting.parse(data),
    getKey: (row) => row.key,
    gcTime: 0,
  });
}

/** One collection per workspace (per-workspace settings pages each read their own). */
const organizationSettingsIn = scopedStore(createOrganizationSettings);

/** One organization setting with its defaults, and whether the first sync finished. */
export function useOrganizationSetting<K extends OrganizationSettingKey>(
  key: K,
): { value: OrganizationSettingValue<K>; ready: boolean } {
  const collection = organizationSettingsIn(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ setting: collection }) });
  const row = data.find((entry) => entry.key === key);
  return {
    value:
      (row?.value as OrganizationSettingValue<K> | undefined) ?? defaultOrganizationSetting(key),
    ready: isReady,
  };
}
