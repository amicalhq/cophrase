// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, type ReactNode } from 'react';
import { useCapabilities, useSession } from '../data.ts';
import { LaunchStandIn } from '../home/launch.tsx';
import { startWorkspaces, useWorkspaceMode, WORKSPACES_CAPABILITY } from './set.ts';

/**
 * Holds the shell until the app knows whether it shows one workspace or several (one read of
 * the workspace list, only on servers with workspaces), so the mail store is made once, for the
 * right mode. An unreachable server runs as one workspace meanwhile; once capabilities and the
 * session read, the list is asked for, and the page starts over if it shows several.
 */
export function WorkspacesGate({ children }: { children: ReactNode }) {
  const capabilities = useCapabilities();
  const session = useSession();
  const mode = useWorkspaceMode();
  const userId = session.data?.user.id;
  const capability = capabilities.data?.capabilities[WORKSPACES_CAPABILITY];
  const unreachable = capabilities.failureCount > 0 || session.failureCount > 0;
  const known = capabilities.isSuccess && userId !== undefined;
  useEffect(() => {
    if (known) {
      void startWorkspaces({
        capability: capability !== undefined && capability.enabled !== false,
        userId,
      });
    } else if (unreachable && mode === 'pending') {
      void startWorkspaces({ capability: false, userId: '', unreachable: true });
    }
  }, [mode, known, unreachable, capability, userId]);
  if (mode === 'pending') return <LaunchStandIn />;
  return children;
}
