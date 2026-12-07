// SPDX-License-Identifier: AGPL-3.0-only

// Feature flags in a workspace's limits are an open record by key: a module gates its own
// features by its own keys, and only an explicit `false` refuses.
import { describe, expect, it } from 'vitest';
import { NO_WORKSPACE_LIMITS, featureAllowed, type WorkspaceLimits } from '../src/limits.ts';

describe('workspace feature flags', () => {
  it('allows every feature when the limits name none', () => {
    expect(featureAllowed(NO_WORKSPACE_LIMITS, 'boards')).toBe(true);
  });

  it('refuses only a feature whose flag is false', () => {
    const limits: WorkspaceLimits = {
      ...NO_WORKSPACE_LIMITS,
      features: { boards: false, reports: true },
    };
    expect(featureAllowed(limits, 'boards')).toBe(false);
    expect(featureAllowed(limits, 'reports')).toBe(true);
    expect(featureAllowed(limits, 'calendars')).toBe(true);
  });
});
