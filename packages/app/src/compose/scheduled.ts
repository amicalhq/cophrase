// SPDX-License-Identifier: AGPL-3.0-only

// The server's `scheduledSend` capability: Send later is offered only when the server reports it
// (clients hide missing capabilities), and its wording follows `whileAppClosed`.
import { ScheduledSendCapability } from '@cophrase/contracts';
import { useCapabilities } from '../data.ts';

export interface ScheduledSend {
  /**
   * Scheduled sends go out while the app is closed (the server runs apart from it); false: only
   * while it runs.
   */
  whileAppClosed: boolean;
}

export function useScheduledSend(): ScheduledSend | null {
  const capabilities = useCapabilities();
  const parsed = ScheduledSendCapability.safeParse(capabilities.data?.capabilities.scheduledSend);
  if (!parsed.success || parsed.data.enabled === false) return null;
  return { whileAppClosed: parsed.data.whileAppClosed };
}

/** How a scheduled time is explained ("… while the app is running" in the desktop app). */
export function scheduledNote(capability: ScheduledSend | null): string {
  return capability?.whileAppClosed
    ? 'The message is sent at this time.'
    : 'The message is sent at this time while the app is running.';
}
