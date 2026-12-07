// SPDX-License-Identifier: AGPL-3.0-only

// The page's AI state: the dock's session store, the chat (AI SDK `Chat` over the `ai_chat`
// transport; kept for the page's session so minimizing keeps the conversation), the synced
// proposal and AI-state collections, and the approvals list.
//
// AI state, app labels and availability come from the AI settings screens' collections
// (`./settings/data.ts`), so nothing is synced twice.
import {
  AiChatTransport,
  type AiChatBody,
  createAiProposalCollection,
  createAiDockStore,
  listApprovals,
  type AiDockState,
  type AiDockStore,
  type AiUIMessage,
} from '@cophrase/client';
import type { AiProposal, ApprovalRequest } from '@cophrase/contracts';
import type { Chat } from '@ai-sdk/react';
import { useLiveQuery } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { serverConnection } from '../api.ts';
import { queryClient } from '../data.ts';
import { createDockChat } from './dock-chat.ts';
import { apiForThread } from '../mail/store.ts';
import { createUnionCollection } from '../workspace/union-collection.ts';
import {
  homeApi,
  isMultiWorkspace,
  useWorkspaceEntries,
  useWorkspaceMode,
  workspaceSet,
  type WorkspaceStores,
} from '../workspace/set.ts';

export { aiCollections, useAiAvailable, useAiMailWork, useAiState } from './settings/data.ts';

let dock: AiDockStore | undefined;

/** The dock's session state (open, prompt, tab, thread, decisions). */
export function aiDock(): AiDockStore {
  dock ??= createAiDockStore();
  return dock;
}

/**
 * One slice of the dock's state; the component re-renders only when that slice changes (typing
 * in the prompt does not re-render approval cards). Return primitives or stored references.
 */
export function useAiDock<T>(select: (state: AiDockState) => T): T {
  const store = aiDock();
  return useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => select(store.get()),
  );
}

type ProposalCollection = ReturnType<typeof createAiProposalCollection>;

let proposals: ProposalCollection | undefined;

/** One workspace's pending proposals (several workspaces). */
function workspaceProposals(stores: WorkspaceStores): ProposalCollection {
  return stores.get(
    'ai-proposals',
    () => {
      const own = createAiProposalCollection(stores.api, `ai-proposal:${stores.organizationId}`);
      void own.preload();
      return own;
    },
    (own) => void own.cleanup(),
  );
}

/**
 * The caller's pending proposals (created on first use). Several workspaces: every workspace's,
 * merged, each row tagged with its workspace (accepting or rejecting one acts there).
 */
export function aiProposals(): ProposalCollection {
  if (proposals) return proposals;
  if (isMultiWorkspace()) {
    const set = workspaceSet();
    proposals = createUnionCollection({
      id: 'ai-proposal:all',
      getKey: (row: AiProposal) => row.id,
      sources: () =>
        set.entries().map((entry) => ({
          organizationId: entry.organizationId,
          collection: workspaceProposals(entry.stores) as never,
        })),
      subscribe: (listener) => set.subscribe(listener),
    }) as unknown as ProposalCollection;
    return proposals;
  }
  proposals = createAiProposalCollection(serverConnection().api);
  void proposals.preload();
  return proposals;
}

/** The workspace an item read across workspaces came from (undefined with one workspace). */
export function itemWorkspace(item: object): string | undefined {
  return (item as { organizationId?: string }).organizationId;
}

/** The caller's pending proposals, oldest first. */
export function useProposals(): AiProposal[] {
  const { data } = useLiveQuery({ query: (q) => q.from({ proposal: aiProposals() }) });
  return [...data]
    .filter((p) => p.state === 'pending')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export const APPROVALS_KEY = ['ai', 'approvals'] as const;

/** An approval, with the workspace whose run waits on it (several workspaces). */
export type WorkspaceApproval = ApprovalRequest & { organizationId?: string };

/**
 * Calls waiting for the user (`GET /v1/ai/approvals`), refreshed after chat turns and decisions.
 * Several workspaces: each workspace's, merged (one refusing doesn't hide the others).
 */
export function useApprovals(enabled: boolean): WorkspaceApproval[] {
  const multi = useWorkspaceMode() === 'multi';
  const entries = useWorkspaceEntries();
  const result = useQuery({
    queryKey: [...APPROVALS_KEY, multi ? entries.map((e) => e.organizationId).join(',') : ''],
    queryFn: async (): Promise<WorkspaceApproval[]> => {
      if (!multi) return listApprovals(serverConnection().api);
      const lists = await Promise.allSettled(
        entries.map(async (entry) =>
          (await listApprovals(entry.api)).map((approval) => ({
            ...approval,
            organizationId: entry.organizationId,
          })),
        ),
      );
      if (lists.every((list) => list.status === 'rejected'))
        throw lists[0]?.reason ?? new Error('No workspaces');
      return lists
        .flatMap((list) => (list.status === 'fulfilled' ? list.value : []))
        .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
    },
    enabled,
    staleTime: 15_000,
    refetchInterval: 60_000,
  });
  return result.data ?? [];
}

export function refreshApprovals(): void {
  void queryClient.invalidateQueries({ queryKey: APPROVALS_KEY });
}

let transport: AiChatTransport | undefined;
let chat: Chat<AiUIMessage> | undefined;
let lastRunId: string | null = null;

/**
 * The client a dock turn runs through: an ask about a thread goes to the thread's workspace, an
 * ask across all your mail (`scope: 'all_mail'`) and every other ask to the home.
 */
function dockApi(body: AiChatBody | undefined) {
  if (body?.threadId && body.scope !== 'all_mail') return apiForThread(body.threadId);
  return homeApi();
}

/** The dock's chat transport (it also streams resumed runs after an approval). */
export function aiChatTransport(): AiChatTransport {
  transport ??= new AiChatTransport({
    api: serverConnection().api,
    apiFor: (body) => (isMultiWorkspace() ? dockApi(body) : serverConnection().api),
    onRun: (runId) => {
      lastRunId = runId;
    },
  });
  return transport;
}

/** The dock's conversation, kept in memory for the page's session. */
export function aiChat(): Chat<AiUIMessage> {
  chat ??= createDockChat(aiChatTransport(), refreshApprovals);
  return chat;
}

/** The run id of the dock's latest turn. */
export function lastDockRunId(): string | null {
  return lastRunId;
}
