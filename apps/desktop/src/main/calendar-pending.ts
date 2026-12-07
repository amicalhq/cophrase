// SPDX-License-Identifier: AGPL-3.0-only

// The quit guard's calendar source: calendar changes still waiting to reach Google or Outlook
// are written back only while the app runs, so quitting holds them until the next start. A server
// that keeps running after the app quits writes them back on its own (`builtInOnly`).
import type { PendingWork, PendingWorkSource } from './quit-guard.ts';

const DETAIL =
  'CoPhrase saves them to your calendar only while it is running. If you quit now, they are ' +
  'saved the next time you open it.';

export const calendarPendingWork: PendingWorkSource = {
  id: 'calendar',
  builtInOnly: true,
  async read(request): Promise<PendingWork | null> {
    const response = await request({ method: 'GET', path: '/v1/calendar/pending' });
    // No calendar module: nothing pending.
    if (response.status !== 200) return null;
    const count = (response.body as { count?: unknown } | null)?.count;
    if (typeof count !== 'number' || !Number.isInteger(count) || count <= 0) return null;
    return {
      source: 'calendar',
      count,
      message:
        count === 1
          ? '1 calendar change has not been saved yet'
          : `${count} calendar changes have not been saved yet`,
      detail: DETAIL,
    };
  },
};
