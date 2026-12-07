// SPDX-License-Identifier: AGPL-3.0-only

// Several workspaces per server (the `workspaces` capability): whether the server has them. There
// is no switcher: every workspace shows at once (`set.ts`), so a change re-reads the workspace
// list.
import { CAPABILITY_KEYS } from '@cophrase/contracts';
import { useCapabilities } from '../data.ts';

/** Whether the server has several workspaces per person. */
export function useMultiWorkspace(): boolean {
  const capability = useCapabilities().data?.capabilities[CAPABILITY_KEYS.workspaces];
  return capability !== undefined && capability.enabled !== false;
}
