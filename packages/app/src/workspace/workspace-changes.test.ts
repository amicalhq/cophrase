// SPDX-License-Identifier: AGPL-3.0-only

// The workspace reads (`['workspace', ...]`): someone else's change to the workspace
// (`workspace_changed`) asks them again in that workspace's settings cache and the shared one, so
// an open settings page updates without a reload.
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../api.ts', () => ({ serverConnection: () => ({}) }));

const { refreshWorkspaceOnChange } = await import('./data.ts');

describe('workspace reads after a workspace change', () => {
  it('invalidates that workspace’s reads, never on other events', () => {
    let emit: (event: { type: string; organizationId?: string }) => void = () => {};
    const transport = {
      subscribe: (listener: typeof emit) => {
        emit = listener;
        return () => {};
      },
    };
    const shared = new QueryClient();
    const acme = new QueryClient();
    const other = new QueryClient();
    for (const client of [shared, acme, other]) {
      client.setQueryData(['workspace', 'details'], { rows: [] });
      client.setQueryData(['workspace'], { organization: { id: 'org_acme' } });
      client.setQueryData(['capabilities'], {});
    }
    const stale = (client: QueryClient, key: readonly unknown[]) =>
      client.getQueryState(key)?.isInvalidated ?? false;
    const stop = refreshWorkspaceOnChange(transport, (organizationId) => [
      shared,
      organizationId === 'org_acme' ? acme : organizationId === 'org_other' ? other : undefined,
    ]);

    emit({ type: 'changes', organizationId: 'org_acme' });
    emit({ type: 'capabilities', organizationId: 'org_acme' });
    expect(stale(acme, ['workspace', 'details'])).toBe(false);

    emit({ type: 'workspace_changed', organizationId: 'org_acme' });
    expect(stale(acme, ['workspace', 'details'])).toBe(true);
    expect(stale(acme, ['workspace'])).toBe(true);
    expect(stale(shared, ['workspace', 'details'])).toBe(true);
    expect(stale(acme, ['capabilities'])).toBe(false);
    expect(stale(other, ['workspace', 'details'])).toBe(false);
    stop();
  });
});
