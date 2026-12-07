// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it } from 'vitest';
import { calendarPendingWork } from './calendar-pending.ts';
import type { QuitRequest } from './quit-guard.ts';

const answering =
  (status: number, body: unknown): QuitRequest =>
  (request) => {
    expect(request).toEqual({ method: 'GET', path: '/v1/calendar/pending' });
    return Promise.resolve({ status, body } as Awaited<ReturnType<QuitRequest>>);
  };

describe('calendar pending work (quit guard)', () => {
  it('counts calendar changes not saved yet', async () => {
    await expect(calendarPendingWork.read(answering(200, { count: 2 }), 0)).resolves.toMatchObject({
      source: 'calendar',
      count: 2,
      message: '2 calendar changes have not been saved yet',
    });
    await expect(calendarPendingWork.read(answering(200, { count: 1 }), 0)).resolves.toMatchObject({
      message: '1 calendar change has not been saved yet',
    });
  });

  it('reports nothing when none wait or the server has no calendar', async () => {
    await expect(calendarPendingWork.read(answering(200, { count: 0 }), 0)).resolves.toBeNull();
    await expect(
      calendarPendingWork.read(answering(404, { code: 'not_found' }), 0),
    ).resolves.toBeNull();
  });
});
