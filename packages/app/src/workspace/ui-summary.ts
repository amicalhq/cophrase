// SPDX-License-Identifier: AGPL-3.0-only

// A workspace as the shell's `@cophrase/ui` surfaces draw it: its name, icon and, while the server
// says it is suspended (`access.state`), its lock. Extensions' marks add their badge and lock.
import type { WorkspaceSummary as ServerWorkspaceSummary } from '@cophrase/contracts';
import type { WorkspaceSummary as UiWorkspaceSummary } from '@cophrase/ui';

/** The shell's view of a workspace: name, icon and the lock of a suspended workspace. */
export function uiWorkspace(summary: ServerWorkspaceSummary): UiWorkspaceSummary {
  return {
    id: summary.organization.id,
    name: summary.organization.name,
    image: summary.organization.logo ?? null,
    ...(summary.access.state === 'suspended' ? { locked: true } : {}),
  };
}
