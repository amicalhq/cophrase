// SPDX-License-Identifier: AGPL-3.0-only

// AI settings for tests: every tier on the fake's `fake-<tier>` models of one provider row, data
// sharing acknowledged (the runtime makes no call before that), plus any overrides.
import { AiSettings, MODEL_TIERS, type ModelTier } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { fakeTierSettings } from './fake-provider.ts';

export function fakeAiSettings(
  providerId: Id<'aip'>,
  options: { tiers?: readonly ModelTier[]; overrides?: Partial<AiSettings> } = {},
): AiSettings {
  return AiSettings.parse({
    tiers: fakeTierSettings(providerId, options.tiers ?? MODEL_TIERS),
    dataSharingAcknowledgedAt: '2026-01-01T00:00:00.000Z',
    ...options.overrides,
  });
}
