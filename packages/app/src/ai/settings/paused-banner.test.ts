// SPDX-License-Identifier: AGPL-3.0-only

import { describe, expect, it, vi } from 'vitest';
import { announceResume, STILL_PAUSED_TOAST } from './paused-banner.tsx';

function fakeToasts() {
  return { error: vi.fn(), message: vi.fn(), dismiss: vi.fn() };
}

describe('Resume from the AI paused banner', () => {
  it('shows one "still paused" toast while AI stays paused', () => {
    const toasts = fakeToasts();
    announceResume({ resumed: false, pausedReason: null, skipped: 0 }, 'provider_auth', toasts);
    announceResume(
      { resumed: false, pausedReason: 'provider_unreachable', skipped: 0 },
      'provider_auth',
      toasts,
    );
    expect(toasts.error).toHaveBeenCalledTimes(2);
    // The same id both times: the second replaces the first instead of stacking.
    expect(toasts.error.mock.calls.map((call) => (call[1] as { id: string }).id)).toEqual([
      STILL_PAUSED_TOAST,
      STILL_PAUSED_TOAST,
    ]);
    expect((toasts.error.mock.calls[1]![1] as { description: string }).description).toContain(
      'can’t be reached',
    );
    expect(toasts.dismiss).not.toHaveBeenCalled();
  });

  it('dismisses the stale "still paused" toast once a Resume succeeds', () => {
    const toasts = fakeToasts();
    announceResume({ resumed: false, pausedReason: null, skipped: 0 }, 'provider_auth', toasts);
    announceResume({ resumed: true, pausedReason: null, skipped: 0 }, 'provider_auth', toasts);
    expect(toasts.dismiss).toHaveBeenCalledWith(STILL_PAUSED_TOAST);
    expect(toasts.message).not.toHaveBeenCalled();
  });

  it('offers a backfill for mail skipped while paused', () => {
    const toasts = fakeToasts();
    announceResume({ resumed: true, pausedReason: null, skipped: 3 }, 'daily_ceiling', toasts);
    expect(toasts.dismiss).toHaveBeenCalledWith(STILL_PAUSED_TOAST);
    expect(toasts.message).toHaveBeenCalledWith(
      '3 older messages were skipped while AI was paused',
      { description: 'Run a label backfill to label them.' },
    );
  });
});
