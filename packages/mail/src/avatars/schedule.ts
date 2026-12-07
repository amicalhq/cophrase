// SPDX-License-Identifier: AGPL-3.0-only

// When an avatar map entry is checked again (refresh and negative caching):
//
// | Outcome                       | Next check                                        |
// | ----------------------------- | ------------------------------------------------- |
// | Found (photo, Gravatar, logo) | 30 days (a provider photo also on its next change) |
// | Nothing found                 | 7 days, doubling to 60                            |
// | Error                         | 10 minutes, doubling to 1 day                     |
// | Pending at the lookup service | after its `retryAfterSeconds`                     |

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export const AVATAR_REFRESH = {
  foundMs: 30 * DAY,
  noneMs: 7 * DAY,
  noneMaxMs: 60 * DAY,
  errorMs: 10 * MINUTE,
  errorMaxMs: DAY,
  /** The provider photo index is listed again (changes only) this often. */
  indexMs: DAY,
} as const;

/** Back-off `base * 2^failures`, capped (failures counts earlier consecutive outcomes). */
function doubling(baseMs: number, maxMs: number, failures: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(0, failures), 20));
}

export type AvatarCheckOutcome =
  | { status: 'found' }
  | { status: 'none'; failures: number }
  | { status: 'error'; failures: number; retryAfterMs?: number }
  | { status: 'pending'; retryAfterMs: number };

/** Milliseconds until the entry is checked again. */
export function nextCheckDelay(outcome: AvatarCheckOutcome): number {
  switch (outcome.status) {
    case 'found':
      return AVATAR_REFRESH.foundMs;
    case 'none':
      return doubling(AVATAR_REFRESH.noneMs, AVATAR_REFRESH.noneMaxMs, outcome.failures);
    case 'error':
      return Math.max(
        outcome.retryAfterMs ?? 0,
        doubling(AVATAR_REFRESH.errorMs, AVATAR_REFRESH.errorMaxMs, outcome.failures),
      );
    case 'pending':
      return Math.max(1_000, outcome.retryAfterMs);
  }
}
