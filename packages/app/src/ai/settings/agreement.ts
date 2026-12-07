// SPDX-License-Identifier: AGPL-3.0-only

// The data-sharing agreement names the providers AI sends mail to. Pointing a tier at a provider
// the agreement did not cover asks again.
import type { AiSettings } from '@cophrase/contracts';

/** The providers a settings value's tiers use. */
export function tierProviders(tiers: AiSettings['tiers']): Set<string> {
  return new Set(Object.values(tiers).flatMap((ref) => (ref ? [ref.providerId] : [])));
}

/** Whether saving `next` tiers adds a provider the current tiers (and so the agreement) lack. */
export function needsNewAgreement(
  current: AiSettings['tiers'],
  next: AiSettings['tiers'],
): boolean {
  const covered = tierProviders(current);
  return [...tierProviders(next)].some((id) => !covered.has(id));
}
