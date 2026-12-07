// SPDX-License-Identifier: AGPL-3.0-only

// What the AI screens show before AI can be used: the server has no AI module, or AI is not set
// up (no model for Fast, or the data-sharing agreement is missing).
import { buttonVariants, InlineNotice, Notice, SkeletonRows } from '@cophrase/ui';
import { IconSparkles } from '@tabler/icons-react';
import { Link } from '@tanstack/react-router';
import { useCapabilities } from '../../data.ts';
import { aiConfigured, useAiAvailable, useAiSettings, useWorkspaceAiMailWork } from './data.ts';
import { useWorkspaceMode, workspaceSet } from '../../workspace/set.ts';
import { asLink, useSettingsTarget } from '../../workspace/settings-links.ts';

export function useAiGate(): { available: boolean; loading: boolean } {
  const capabilities = useCapabilities();
  const available = useAiAvailable();
  return { available, loading: capabilities.isPending };
}

/** The server doesn't offer AI (or is still loading capabilities). */
export function AiUnavailable({ loading }: { loading: boolean }) {
  if (loading) return <SkeletonRows count={3} />;
  return (
    <Notice
      data-testid="ai-unavailable"
      icon={<IconSparkles stroke={1.5} />}
      title="AI isn’t available here"
    >
      This server doesn’t offer the AI module.
    </Notice>
  );
}

/** AI can be used: a model for Fast and the data-sharing agreement. Null while settings load. */
export function useAiConfigured(): boolean | null {
  const { value: settings, ready } = useAiSettings();
  return ready ? aiConfigured(settings) : null;
}

/**
 * Whether AI can run on mail of `organizationId` (a thread's workspace). Another workspace than
 * the home answers for itself (`aiMailWork`: a provider source available there, or a provider you
 * may use there), so a thread there that the workspace's own AI covers never asks for the home's
 * setup. The home, one workspace, or no workspace: your AI settings (a model for Fast and the agreement). Null while unknown.
 */
export function useAiConfiguredFor(organizationId: string | undefined): boolean | null {
  const configured = useAiConfigured();
  const multi = useWorkspaceMode() === 'multi';
  const home = multi ? workspaceSet().home()?.organizationId : undefined;
  const elsewhere = multi && organizationId !== undefined && organizationId !== home;
  const own = useWorkspaceAiMailWork(elsewhere ? organizationId : undefined);
  if (!elsewhere) return configured;
  return own === undefined ? null : own.enabled !== false;
}

/**
 * A line where an AI feature needs a provider, with the way there. Nothing when AI is set up (or
 * while settings still load). `compact` is the one-line version for a thread or a list header.
 */
export function AiSetupNotice({
  compact = false,
  className,
  workspaceId,
}: {
  compact?: boolean;
  className?: string;
  /** The workspace the AI would act in (a thread's): its AI settings are the way there. */
  workspaceId?: string | undefined;
}) {
  const aiSettings = useSettingsTarget('ai', workspaceId);
  const configured = useAiConfiguredFor(workspaceId);
  if (configured !== false) return null;
  return (
    <InlineNotice
      data-testid="ai-setup-notice"
      className={className}
      icon={<IconSparkles aria-hidden />}
      action={
        <Link
          {...asLink(aiSettings)}
          data-testid="ai-setup-link"
          className={buttonVariants({ size: 'xs', variant: 'outline' })}
        >
          Set up AI
        </Link>
      }
    >
      {compact
        ? 'AI needs a provider before it can help here.'
        : 'AI isn’t set up yet. Add a provider, pick a model and agree to what AI sees; this page works once that’s done.'}
    </InlineNotice>
  );
}
