// SPDX-License-Identifier: AGPL-3.0-only

import type { ApiClient } from '@cophrase/client';
// Synced collections for the AI screens: providers (the user's own in the `user` scope and the
// workspace's in the `organization` scope), automations, briefs and AI state (`user` scope) and
// app labels (the `label` entity in the `user` and
// `organization` scopes; provider labels live in the mail store's own collection).
import { createSyncedCollection, userScopes } from '@cophrase/client';
import {
  AI_ENTITIES,
  CAPABILITY_KEYS,
  AiBrief,
  AiProvider,
  AiState,
  Automation,
  defaultUserSetting,
  Label,
  MAIL_ENTITIES,
  type AiSettings,
  type Scope,
} from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import {
  rootSettingsScope,
  scopedStore,
  useSettingsScope,
  type SettingsScope,
} from '../../workspace/scope.tsx';
import { useCapabilities } from '../../data.ts';
import { workspaceCapabilitiesQuery } from '../../workspace/capabilities.ts';
import { useWorkspaceMode } from '../../workspace/set.ts';
import { useUserSetting, type UserSettingHandle } from '../../settings.ts';
import { mergedBriefs } from '../briefs/workspace.ts';

function createCollections(api: ApiClient) {
  const session = () => api.session.get();
  const withOrganization = async (): Promise<Scope[]> => {
    const current = await session();
    return [
      ...userScopes(current),
      ...current.scopes.filter(
        (scope) => scope.type === 'organization' && scope.id === current.organization.id,
      ),
    ];
  };
  const providers = createSyncedCollection<AiProvider, Id<'aip'>>({
    id: 'ai-provider',
    api,
    entity: AI_ENTITIES.aiProvider,
    scopes: withOrganization,
    parse: (data) => AiProvider.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
  const automations = createSyncedCollection<Automation, Id<'rul'>>({
    id: 'ai-automation',
    api,
    entity: AI_ENTITIES.automation,
    scopes: async () => userScopes(await session()),
    parse: (data) => Automation.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
  const briefs = createSyncedCollection<AiBrief, Id<'brf'>>({
    id: 'ai-brief',
    api,
    entity: AI_ENTITIES.aiBrief,
    scopes: async () => userScopes(await session()),
    parse: (data) => AiBrief.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
  const state = createSyncedCollection<AiState, Id<'usr'>>({
    id: 'ai-state',
    api,
    entity: AI_ENTITIES.aiState,
    scopes: async () => userScopes(await session()),
    parse: (data) => AiState.parse(data),
    getKey: (row) => row.userId,
    gcTime: 0,
  });
  const appLabels = createSyncedCollection<Label, Id<'lbl'>>({
    id: 'ai-app-label',
    api,
    entity: MAIL_ENTITIES.label,
    scopes: withOrganization,
    parse: (data) => Label.parse(data),
    getKey: (row) => row.id,
    gcTime: 0,
  });
  void providers.preload();
  void automations.preload();
  void briefs.preload();
  void state.preload();
  void appLabels.preload();
  return { providers, automations, briefs, state, appLabels };
}

/** One set per settings scope (a workspace's settings pages read their own). */
const collectionsIn = scopedStore(createCollections);

export function aiCollections(scope: SettingsScope = rootSettingsScope()) {
  return collectionsIn(scope);
}

/** The server has the `ai` module. Screens and the sidebar entries hide without it. */
export function useAiAvailable(): boolean {
  const capability = useCapabilities().data?.capabilities.ai;
  return capability !== undefined && capability.enabled !== false;
}

/**
 * A workspace's own `aiMailWork` capability (several workspaces), read through its client;
 * undefined with one workspace, without a workspace, or while it loads.
 */
export function useWorkspaceAiMailWork(organizationId: string | undefined) {
  const multi = useWorkspaceMode() === 'multi';
  return useQuery({
    ...workspaceCapabilitiesQuery(organizationId ?? ''),
    enabled: multi && organizationId !== undefined,
  }).data?.capabilities[CAPABILITY_KEYS.aiMailWork];
}

/**
 * Whether AI work on a workspace's mail can run for you (summaries, labels, drafts): that
 * workspace's `aiMailWork` (`no_provider` without a provider source there or a provider you may
 * use there).
 * One workspace, or a server that doesn't report it: whether AI is offered at all.
 */
export function useAiMailWork(organizationId: string | undefined): boolean {
  const available = useAiAvailable();
  const multi = useWorkspaceMode() === 'multi';
  const own = useWorkspaceAiMailWork(organizationId);
  if (!available) return false;
  if (!multi || !organizationId || own === undefined) return available;
  return own.enabled !== false;
}

/**
 * Every provider the user may pick: their own and the workspace's (whose key they never see).
 * `ownerType` tells them apart.
 */
export function useProviders(): { providers: AiProvider[]; ready: boolean } {
  const { providers } = aiCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ provider: providers }) });
  const sorted = useMemo(() => [...data].sort((a, b) => (a.id < b.id ? -1 : 1)), [data]);
  return { providers: sorted, ready: isReady };
}

/** Automations in creation order (the order they run in). */
export function useAutomations(): { automations: Automation[]; ready: boolean } {
  const { automations } = aiCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ automation: automations }) });
  const sorted = useMemo(
    () => [...data].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1)),
    [data],
  );
  return { automations: sorted, ready: isReady };
}

/** Briefs, newest first. */
export function useBriefs(): { briefs: AiBrief[]; ready: boolean } {
  const scope = useSettingsScope();
  const multi = useWorkspaceMode() === 'multi';
  // Outside a workspace's settings, several workspaces: every workspace's briefs, merged.
  const briefs =
    multi && scope.key === ''
      ? (mergedBriefs() as unknown as ReturnType<typeof aiCollections>['briefs'])
      : aiCollections(scope).briefs;
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ brief: briefs }) });
  const sorted = useMemo(
    () => [...data].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    [data],
  );
  return { briefs: sorted, ready: isReady };
}

/** The caller's AI state; undefined while nothing has paused AI. */
export function useAiState(): AiState | undefined {
  const { state } = aiCollections(useSettingsScope());
  const { data } = useLiveQuery({ query: (q) => q.from({ state }) });
  return data[0];
}

/** App labels (the user's own and the organization's), by name. */
export function useAppLabels(): { labels: Label[]; ready: boolean } {
  const { appLabels } = aiCollections(useSettingsScope());
  const { data, isReady } = useLiveQuery({ query: (q) => q.from({ label: appLabels }) });
  const sorted = useMemo(
    () => data.filter((l) => l.source === 'app').sort((a, b) => a.name.localeCompare(b.name)),
    [data],
  );
  return { labels: sorted, ready: isReady };
}

export const DEFAULT_AI_SETTINGS: AiSettings = defaultUserSetting('ai');

export function useAiSettings(): UserSettingHandle<'ai'> {
  return useUserSetting('ai', DEFAULT_AI_SETTINGS);
}

/** AI can run: a model for `fast` and the data-sharing acknowledgement. */
export function aiConfigured(settings: AiSettings): boolean {
  return settings.tiers.fast !== null && settings.dataSharingAcknowledgedAt !== null;
}
