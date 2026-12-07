// SPDX-License-Identifier: AGPL-3.0-only

// Suggestions (suggest-mode proposals): the dock's list and the chips on a thread. Accepting runs
// the proposed command as the user (its toast offers Undo like any mail action); dismissing
// rejects it. A proposal being accepted elsewhere refuses a dismiss (`being_accepted`).
import {
  acceptProposal,
  detailCode,
  proposalSource,
  proposalTitle,
  rejectProposal,
  undoMailCommand,
} from '@cophrase/client';
import type { AiProposal } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { AiEmptyState, AiProposalChip, AiProposalRow, toast } from '@cophrase/ui';
import { IconBulb } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useLiveQuery } from '@tanstack/react-db';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { apiFor } from '../workspace/set.ts';
import { useLabels } from '../mail/hooks.ts';
import { mailStore } from '../mail/store.ts';
import { openThread } from './links.ts';
import { aiCollections, itemWorkspace, useProposals } from './store.ts';

const busyIds = new Set<string>();
const busyListeners = new Set<() => void>();
let busyVersion = 0;
function setBusy(id: string, busy: boolean) {
  if (busy) busyIds.add(id);
  else busyIds.delete(id);
  busyVersion++;
  for (const listener of busyListeners) listener();
}
function useBusyVersion() {
  return useSyncExternalStore(
    (listener) => {
      busyListeners.add(listener);
      return () => busyListeners.delete(listener);
    },
    () => busyVersion,
  );
}

/** Label names across provider and app labels, for proposal titles. */
function useLabelName(): (id: string) => string | undefined {
  const provider = useLabels();
  const { data: app } = useLiveQuery({
    query: (q) => q.from({ label: aiCollections().appLabels }),
  });
  return useMemo(() => {
    const names = new Map<string, string>();
    for (const label of [...provider, ...app]) names.set(label.id, label.name);
    return (id: string) => names.get(id);
  }, [provider, app]);
}

export function useProposalActions() {
  useBusyVersion();
  const labelName = useLabelName();
  const accept = useCallback(
    async (proposal: AiProposal) => {
      const title = proposalTitle(proposal, labelName);
      setBusy(proposal.id, true);
      try {
        // In the proposal's own workspace (several workspaces).
        const api = apiFor(itemWorkspace(proposal));
        const outcome = await acceptProposal(api, proposal.id);
        if (!outcome.ok) {
          toast.error('Couldn’t apply the suggestion', {
            id: `ai-proposal-${proposal.id}`,
            description:
              detailCode(outcome.error) === 'proposal_failed'
                ? 'The change it suggests was refused; nothing changed.'
                : outcome.error.code === 'conflict'
                  ? 'It expired or was already handled.'
                  : undefined,
          });
          return;
        }
        const commandId = outcome.result.commandId;
        toast(title, {
          id: `ai-proposal-${proposal.id}`,
          duration: 10_000,
          ...(proposal.action.kind === 'command'
            ? {
                action: {
                  label: 'Undo',
                  onClick: () =>
                    void undoMailCommand(api, commandId).then((undo) => {
                      if (!undo.ok) toast.error('Couldn’t undo');
                    }),
                },
              }
            : {}),
        });
      } catch {
        toast.error('Couldn’t apply the suggestion', { id: `ai-proposal-${proposal.id}` });
      } finally {
        setBusy(proposal.id, false);
      }
    },
    [labelName],
  );
  const reject = useCallback(async (proposal: AiProposal) => {
    setBusy(proposal.id, true);
    try {
      const outcome = await rejectProposal(apiFor(itemWorkspace(proposal)), proposal.id);
      if (!outcome.ok) {
        toast.error(
          detailCode(outcome.error) === 'being_accepted'
            ? 'This suggestion is being applied'
            : 'Couldn’t dismiss the suggestion',
          { id: `ai-proposal-${proposal.id}` },
        );
      }
    } catch {
      toast.error('Couldn’t dismiss the suggestion', { id: `ai-proposal-${proposal.id}` });
    } finally {
      setBusy(proposal.id, false);
    }
  }, []);
  return { accept, reject, labelName, isBusy: (id: string) => busyIds.has(id) };
}

/** The dock's Suggestions tab. */
export function ProposalList() {
  const proposals = useProposals();
  const navigate = useNavigate();
  const { accept, reject, labelName, isBusy } = useProposalActions();
  const store = mailStore();
  if (proposals.length === 0) {
    return (
      <AiEmptyState icon={<IconBulb stroke={1.5} />} title="No suggestions">
        Automations in suggest mode and skills that act on threads put theirs here.
      </AiEmptyState>
    );
  }
  return (
    <div className="flex flex-col gap-2 p-3" data-testid="ai-proposals">
      {proposals.map((proposal) => {
        const threadId = proposal.targetThreadId;
        const subject = threadId ? store.threads.get(threadId)?.subject : undefined;
        return (
          <AiProposalRow
            key={proposal.id}
            data-testid="ai-proposal"
            title={proposalTitle(proposal, labelName)}
            subject={threadId ? subject || 'Open thread' : undefined}
            preview={proposal.action.kind === 'draft' ? proposal.action.text : undefined}
            data-source={proposalSource(proposal).kind}
            source={proposalSource(proposal).label}
            note={
              proposal.action.kind === 'webhook'
                ? proposal.action.includeContent
                  ? 'Sends this mail’s content to the webhook. It can’t be undone.'
                  : 'Sends the message’s ids and details to the webhook. It can’t be undone.'
                : undefined
            }
            busy={isBusy(proposal.id)}
            onAccept={() => void accept(proposal)}
            onReject={() => void reject(proposal)}
            onOpenThread={threadId ? () => openThread(navigate, threadId) : undefined}
          />
        );
      })}
    </div>
  );
}

/** Suggestions for one thread, as chips under its heading. */
export function ThreadProposalChips({ threadId }: { threadId: Id<'thr'> }) {
  const proposals = useProposals().filter((p) => p.targetThreadId === threadId);
  const { accept, reject, labelName, isBusy } = useProposalActions();
  if (proposals.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="thread-proposals">
      {proposals.map((proposal) => (
        <AiProposalChip
          key={proposal.id}
          data-testid="thread-proposal"
          label={proposalTitle(proposal, labelName)}
          busy={isBusy(proposal.id)}
          onAccept={() => void accept(proposal)}
          onReject={() => void reject(proposal)}
        />
      ))}
    </div>
  );
}
