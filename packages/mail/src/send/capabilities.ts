// SPDX-License-Identifier: AGPL-3.0-only

// Capabilities the send pipeline reports. `scheduledSend`: sends queued for a later time go out
// while the server runs. `whileAppClosed`: a server outside the app (`deployment: 'remote'`) runs
// its job runner with every client closed, so queued and scheduled sends go out on time; the
// desktop's embedded server stops with the app, so there they wait for the next start.
import {
  CAPABILITY_KEYS,
  type Deployment,
  type ScheduledSendCapability,
} from '@cophrase/contracts';
import type { Capabilities } from '@cophrase/server';
import type { ComposeDeps } from '../compose.ts';

export function sendCapabilities(_deps: ComposeDeps, deployment: Deployment): Capabilities {
  const scheduledSend: ScheduledSendCapability = {
    version: 1,
    whileAppClosed: deployment === 'remote',
  };
  return { [CAPABILITY_KEYS.scheduledSend]: scheduledSend };
}
