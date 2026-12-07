// SPDX-License-Identifier: AGPL-3.0-only

// "Set up AI" on a thread goes to the AI settings of the thread's workspace, not the home's.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', () => ({
  Link: (props: { to: string; params?: { workspaceId: string; page: string } }) => (
    <a
      href={
        props.params
          ? `/settings/workspaces/${props.params.workspaceId}/${props.params.page}`
          : props.to
      }
    >
      Set up AI
    </a>
  ),
}));
vi.mock('../../data.ts', () => ({ useCapabilities: () => ({ isPending: false }) }));
/** The other workspace's `aiMailWork`, as its own capabilities report it. */
let otherMailWork: { enabled?: boolean } | undefined = { enabled: false };
vi.mock('./data.ts', () => ({
  aiConfigured: () => false,
  useAiAvailable: () => true,
  useAiSettings: () => ({ value: {}, ready: true }),
  useWorkspaceAiMailWork: (id: string | undefined) =>
    id === 'org_other' ? otherMailWork : undefined,
}));
vi.mock('../../workspace/scope.tsx', () => ({ useSettingsWorkspace: () => undefined }));
vi.mock('../../workspace/set.ts', () => ({
  isMultiWorkspace: () => true,
  useWorkspaceMode: () => 'multi',
  workspaceSet: () => ({ home: () => ({ organizationId: 'org_home' }) }),
}));

const { AiSetupNotice } = await import('./gate.tsx');
const { useAiConfiguredFor } = await import('./gate.tsx');

describe('AI setup notice', () => {
  it('links to the named workspace’s AI settings, else the home’s', () => {
    expect(renderToStaticMarkup(<AiSetupNotice compact workspaceId="org_other" />)).toContain(
      'href="/settings/workspaces/org_other/ai"',
    );
    expect(renderToStaticMarkup(<AiSetupNotice compact />)).toContain(
      'href="/settings/workspaces/org_home/ai"',
    );
  });

  it('asks nothing on a thread whose workspace can run AI itself, though the home can’t', () => {
    otherMailWork = { enabled: true };
    expect(renderToStaticMarkup(<AiSetupNotice compact workspaceId="org_other" />)).toBe('');
    // The home (and a thread there) still go by your own AI settings.
    expect(renderToStaticMarkup(<AiSetupNotice compact workspaceId="org_home" />)).toContain(
      'ai-setup-notice',
    );
    otherMailWork = undefined;
    function Probe() {
      return <span>{String(useAiConfiguredFor('org_other'))}</span>;
    }
    // Not known yet: neither set up nor not.
    expect(renderToStaticMarkup(<Probe />)).toContain('null');
    otherMailWork = { enabled: false };
  });
});
