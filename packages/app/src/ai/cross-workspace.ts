// SPDX-License-Identifier: AGPL-3.0-only

// Asks across all your mail (several workspaces): the dock sends them with `scope: 'all_mail'`
// and the server decides which provider answers. Whether one can run is the home workspace's
// `aiAcrossWorkspaces` capability (reported for the caller); a key of your own in the home counts
// at once, before the capability is read again. An ask nothing can answer fails with
// `no_provider` and reads nothing: until capabilities change, the dock says AI isn't available.
import { CAPABILITY_KEYS } from '@cophrase/contracts';
import { useMemo, useSyncExternalStore } from 'react';
import { useWorkspacesCapabilities } from '../workspace/capabilities.ts';
import { isMultiWorkspace, useWorkspaceMode, useWorkspaceSummaries } from '../workspace/set.ts';
import { refusalInfo } from '../command-error.ts';
import { useAiConfigured } from './settings/gate.tsx';

export type CrossWorkspaceAi = 'available' | 'unavailable' | 'unknown';

/** The server answered an `all_mail` ask with `no_provider` (cleared when capabilities change). */
let refused = false;
const listeners = new Set<() => void>();

function setRefused(next: boolean) {
  if (refused === next) return;
  refused = next;
  for (const listener of [...listeners]) listener();
}

/** The scope of a dock ask without a thread or skill: every workspace's mail when several. */
export function dockAskScope(): { scope?: 'all_mail' } {
  return isMultiWorkspace() ? { scope: 'all_mail' } : {};
}

/** Reads a failed dock ask: `no_provider` means no AI can answer across your mail. */
export function noteDockAskError(error: unknown): void {
  const { code, reason } = refusalInfo(error);
  if (reason === 'no_provider' || code === 'no_provider') setRefused(true);
}

/** What the server offers or which keys exist changed: ask the server again. */
export function forgetDockAskRefusal(): void {
  setRefused(false);
}

/**
 * Whether an ask across every workspace can run, from the home workspace's
 * `aiAcrossWorkspaces` capability. With one workspace the capability is absent:
 * `available` (the server answers for itself).
 */
export function useCrossWorkspaceAi(): CrossWorkspaceAi {
  const multi = useWorkspaceMode() === 'multi';
  const wasRefused = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => refused,
  );
  const homeId = useWorkspaceSummaries().find((summary) => summary.home)?.organization.id;
  const capabilities = useWorkspacesCapabilities(useMemo(() => (homeId ? [homeId] : []), [homeId]));
  const ownKey = useAiConfigured();
  if (!multi) return 'available';
  if (wasRefused) return 'unavailable';
  if (ownKey === true) return 'available';
  const home = homeId ? capabilities.get(homeId) : undefined;
  if (!home) return 'unknown';
  const capability = home.capabilities[CAPABILITY_KEYS.aiAcrossWorkspaces];
  if (capability === undefined) return 'available';
  return capability.enabled === false ? 'unavailable' : 'available';
}
