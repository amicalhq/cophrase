// SPDX-License-Identifier: AGPL-3.0-only

import type { AiSettings } from '@cophrase/contracts';
import { describe, expect, it } from 'vitest';
import { needsNewAgreement } from './agreement.ts';

const ref = (id: string) => ({ providerId: id as never, model: 'm' });
const tiers = (t: Partial<AiSettings['tiers']>): AiSettings['tiers'] => ({
  classify: null,
  fast: null,
  standard: null,
  strong: null,
  ...t,
});

describe('data-sharing agreement', () => {
  it('asks again only when a tier gains a provider', () => {
    const current = tiers({ fast: ref('aip_a') });
    expect(needsNewAgreement(current, tiers({ fast: ref('aip_a'), strong: ref('aip_a') }))).toBe(
      false,
    );
    expect(needsNewAgreement(current, tiers({ fast: ref('aip_a'), strong: ref('aip_b') }))).toBe(
      true,
    );
    expect(needsNewAgreement(current, tiers({}))).toBe(false);
    expect(needsNewAgreement(tiers({}), tiers({ fast: ref('aip_a') }))).toBe(true);
  });
});
