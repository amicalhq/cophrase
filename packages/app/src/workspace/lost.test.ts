// SPDX-License-Identifier: AGPL-3.0-only

// A workspace lost while the page is open stays lost until it comes back, and tells its readers.
import { describe, expect, it, vi } from 'vitest';
import {
  isWorkspaceLost,
  markWorkspaceBack,
  markWorkspaceLost,
  resetLostWorkspaces,
  subscribeLostWorkspaces,
} from './lost.ts';

describe('lost workspaces', () => {
  it('marks a removed workspace lost until it is added back, telling listeners once each', () => {
    resetLostWorkspaces();
    const listener = vi.fn();
    const stop = subscribeLostWorkspaces(listener);
    expect(isWorkspaceLost('org_team')).toBe(false);
    markWorkspaceLost('org_team');
    markWorkspaceLost('org_team');
    expect(isWorkspaceLost('org_team')).toBe(true);
    expect(isWorkspaceLost('org_home')).toBe(false);
    expect(isWorkspaceLost(undefined)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    markWorkspaceBack('org_team');
    expect(isWorkspaceLost('org_team')).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
  });
});
