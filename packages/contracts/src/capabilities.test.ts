// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { CAPABILITY_KEYS, Capability, WorkspacesCapability } from './capabilities.ts';

describe('capabilities', () => {
  it('versions the workspaces capability', () => {
    expect(CAPABILITY_KEYS.workspaces).toBe('workspaces');
    expect(WorkspacesCapability.parse({ version: 1 }).version).toBe(1);
    expect(WorkspacesCapability.safeParse({ version: 2 }).success).toBe(false);
  });
});

describe('capability reason', () => {
  it('accepts any well-formed reason, known or not', () => {
    for (const reason of ['deployment', 'no_provider', 'region_blocked', 'limit2']) {
      expect(Capability.parse({ version: 1, enabled: false, reason }).reason).toBe(reason);
    }
  });

  it('rejects a malformed reason', () => {
    for (const reason of ['', 'Limit', 'two words', '1limit', 'limit-x', 3]) {
      expect(Capability.safeParse({ version: 1, enabled: false, reason }).success).toBe(false);
    }
  });
});
