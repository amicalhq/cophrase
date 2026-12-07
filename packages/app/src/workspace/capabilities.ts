// SPDX-License-Identifier: AGPL-3.0-only

// Each workspace's capabilities, read through its own client (several workspaces: the shell's
// own capabilities are the home's) and cached per workspace.
import type { CapabilitiesResponse } from '@cophrase/contracts';
import { useQueries } from '@tanstack/react-query';
import { apiFor } from './set.ts';

/** A workspace's capabilities through its own client (header), cached per workspace. */
export function workspaceCapabilitiesQuery(organizationId: string) {
  return {
    queryKey: ['capabilities', organizationId],
    queryFn: () => apiFor(organizationId).capabilities.get(),
    staleTime: 60_000,
  };
}

/** Capabilities of several workspaces, by id (missing until read). */
export function useWorkspacesCapabilities(
  organizationIds: readonly string[],
): ReadonlyMap<string, CapabilitiesResponse> {
  const results = useQueries({ queries: organizationIds.map(workspaceCapabilitiesQuery) });
  const out = new Map<string, CapabilitiesResponse>();
  results.forEach((result, index) => {
    if (result.data) out.set(organizationIds[index]!, result.data);
  });
  return out;
}
