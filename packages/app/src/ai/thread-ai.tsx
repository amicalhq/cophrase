// SPDX-License-Identifier: AGPL-3.0-only

// AI on an open thread: Summarize and Draft reply (buttons, palette actions), the summary card,
// the Skills menu (action items, the user's own thread skills) with their cards,
// suggestions as chips, drafts AI wrote ("Draft by AI"), and label provenance ("AI, 0.86") with
// Teach. While the thread is open it is the one the dock acts on.
import {
  citationSegments,
  citationThread,
  detailCode,
  runAiTurn,
  teachLabel,
  type AiTurnResult,
} from '@cophrase/client';
import type { Citation, Label, Message } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AiCard,
  AiCitationChip,
  AiCitationMark,
  AiMark,
  AiPlainText,
  AiThinking,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  toast,
} from '@cophrase/ui';
import { IconHistory, IconPencil, IconSparkles, IconTag, IconX } from '@tabler/icons-react';
import { useLiveQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { composeCollections, openDraft } from '../compose/store.ts';
import { useShortcutAction } from '../keyboard/engine.ts';
import { apiForMessage, apiForThread, existingMailStore, mailStore } from '../mail/store.ts';
import { openThread } from './links.ts';
import { ThreadActivityPanel } from './activity/page.tsx';
import { AiSetupNotice, useAiConfiguredFor } from './settings/gate.tsx';
import { ThreadProposalChips } from './proposals.tsx';
import { ActionItemsCard } from './thread-ai/action-items.tsx';
import { ThreadSkillCard, ThreadSkillsMenu } from './thread-ai/thread-skills.tsx';
import { aiCollections, aiDock, useAiMailWork } from './store.ts';
import { aiErrorMessage } from '../errors.ts';

// ---- Per-thread results, kept for the page's session ------------------------------------------

interface ThreadAiState {
  summary?: {
    status: 'running' | 'done' | 'error';
    text: string;
    citations: Citation[];
    error?: string;
  };
  drafting?: boolean;
}

const states = new Map<string, ThreadAiState>();
const listeners = new Set<() => void>();
let version = 0;

function update(threadId: string, patch: Partial<ThreadAiState>) {
  states.set(threadId, { ...states.get(threadId), ...patch });
  version++;
  for (const listener of listeners) listener();
}

function useThreadAiState(threadId: string): ThreadAiState {
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => version,
  );
  return states.get(threadId) ?? {};
}

/** Summarizes a thread into its summary card (reused by the server while the thread is unchanged). */
export async function summarizeThread(threadId: Id<'thr'>): Promise<void> {
  if (states.get(threadId)?.summary?.status === 'running') return;
  update(threadId, { summary: { status: 'running', text: '', citations: [] } });
  let result: AiTurnResult;
  try {
    // Work on specific mail runs in the mail's workspace.
    result = await runAiTurn(apiForThread(threadId), {
      text: '/summarize',
      skillKey: 'summarize',
      threadId,
      onText: (text) => update(threadId, { summary: { status: 'running', text, citations: [] } }),
    });
  } catch {
    result = {
      runId: null,
      text: '',
      citations: [],
      draftId: null,
      approvals: [],
      manualSends: [],
      error: 'network',
    };
  }
  update(threadId, {
    summary: result.error
      ? { status: 'error', text: '', citations: [], error: result.error }
      : { status: 'done', text: result.text, citations: result.citations },
  });
}

/** Drafts a reply with AI and opens it in the composer ("Draft by AI"). */
export async function draftReplyWithAi(threadId: Id<'thr'>): Promise<void> {
  if (states.get(threadId)?.drafting) return;
  update(threadId, { drafting: true });
  toast('Drafting a reply…', { id: `ai-draft-${threadId}`, duration: 60_000 });
  try {
    const result = await runAiTurn(apiForThread(threadId), {
      text: '/draft',
      skillKey: 'draft_reply',
      threadId,
    });
    if (result.error || !result.draftId) {
      toast.error('Couldn’t draft a reply', {
        id: `ai-draft-${threadId}`,
        description: aiErrorMessage(result.error ?? 'internal'),
      });
      return;
    }
    toast('Draft by AI ready to review', { id: `ai-draft-${threadId}`, duration: 4000 });
    await openDraft(result.draftId);
  } catch {
    toast.error('Couldn’t draft a reply', { id: `ai-draft-${threadId}` });
  } finally {
    update(threadId, { drafting: false });
  }
}

// ---- Provenance and Teach ----------------------------------------------------------------------

interface AiLabeled {
  label: Label;
  messageId: Id<'msg'>;
  confidence: number | null;
}

/** AI-applied app labels on the thread's messages, newest message per label. */
function useAiLabeled(messages: readonly Message[]): AiLabeled[] {
  const { data: labels } = useLiveQuery({
    query: (q) => q.from({ label: aiCollections().appLabels }),
  });
  return useMemo(() => {
    const byId = new Map(labels.map((l) => [l.id, l]));
    const out = new Map<string, AiLabeled>();
    for (const message of messages) {
      for (const p of message.labelProvenance ?? []) {
        if (p.assignedBy !== 'ai') continue;
        const label = byId.get(p.labelId);
        if (!label) continue;
        out.set(p.labelId, { label, messageId: message.id, confidence: p.confidence });
      }
    }
    return [...out.values()];
  }, [labels, messages]);
}

async function teach(item: AiLabeled, apply: boolean) {
  try {
    const outcome = await teachLabel(apiForMessage(item.messageId), {
      labelId: item.label.id,
      messageId: item.messageId,
      verdict: 'no',
      apply,
    });
    if (outcome.ok) {
      toast(
        apply
          ? `Removed ${item.label.name}; AI will learn from it`
          : 'Thanks, AI will learn from it',
        {
          id: `ai-teach-${item.label.id}`,
        },
      );
      return;
    }
    toast.error(
      detailCode(outcome.error) === 'organization_label'
        ? 'This label belongs to the workspace, so it can’t be taught from here.'
        : 'Couldn’t teach this label',
      { id: `ai-teach-${item.label.id}` },
    );
  } catch {
    toast.error('Couldn’t teach this label', { id: `ai-teach-${item.label.id}` });
  }
}

function ProvenanceChip({ item }: { item: AiLabeled }) {
  const confidence = item.confidence === null ? '' : `, ${item.confidence.toFixed(2)}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-testid="label-provenance"
            title="Applied by AI. Click to teach it."
            className="inline-flex h-6 items-center gap-1.5 rounded-md bg-hover px-2 text-xs text-fg-secondary outline-none hover:bg-selected hover:text-fg focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-selected"
          />
        }
      >
        <IconTag aria-hidden className="size-3.5 text-fg-tertiary" stroke={1.75} />
        <span>{item.label.name}</span>
        <span className="text-fg-tertiary tabular-nums">AI{confidence}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            Applied by AI
            {item.confidence === null ? '' : ` at ${Math.round(item.confidence * 100)}%`}
          </DropdownMenuLabel>
          <DropdownMenuItem data-testid="teach-remove" onClick={() => void teach(item, true)}>
            Wrong label: remove it
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem data-testid="teach-keep" onClick={() => void teach(item, false)}>
            Wrong label: keep it here
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---- The thread's AI row --------------------------------------------------------------------------

function AiDrafts({ threadId }: { threadId: Id<'thr'> }) {
  const { drafts } = composeCollections();
  const { data } = useLiveQuery({ query: (q) => q.from({ draft: drafts }) });
  const mine = data.filter(
    (d) => d.threadId === threadId && d.createdBy === 'ai' && d.state === 'editing',
  );
  if (mine.length === 0) return null;
  return (
    <>
      {mine.map((draft) => (
        <span key={draft.id} className="inline-flex items-center gap-1" data-testid="ai-draft">
          <AiMark />
          <Button size="xs" variant="ghost" onClick={() => void openDraft(draft.id)}>
            Open
          </Button>
        </span>
      ))}
    </>
  );
}

function SummaryCard({ threadId }: { threadId: Id<'thr'> }) {
  const navigate = useNavigate();
  const { summary } = useThreadAiState(threadId);
  const store = mailStore();
  if (!summary) return null;
  const segments = citationSegments(summary.text, summary.citations);
  // Sources the text doesn't mark inline are listed under it.
  const mapped = segments.some((segment) => segment.kind === 'cite');
  const citeLabel = (citation: Citation) =>
    citation.kind === 'event'
      ? 'Calendar event'
      : store.threads.get(citation.threadId)?.subject || 'Message';
  return (
    <AiCard
      data-testid="thread-summary"
      title="Summary"
      actions={
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Hide summary"
          onClick={() => update(threadId, { summary: undefined })}
        >
          <IconX />
        </Button>
      }
    >
      {summary.status === 'error' ? (
        <div className="text-sm text-fg-secondary" role="alert" data-testid="thread-summary-error">
          {aiErrorMessage(summary.error ?? 'internal')}
        </div>
      ) : summary.text ? (
        <AiPlainText
          data-testid="thread-summary-text"
          segments={segments}
          renderCite={(index) => {
            const citation = summary.citations[index];
            const target = citation ? citationThread(citation) : null;
            return (
              <AiCitationMark
                data-testid="thread-summary-cite"
                number={index + 1}
                label={citation ? citeLabel(citation) : 'Source'}
                disabled={!target || target === threadId}
                onClick={() => target && openThread(navigate, target)}
              />
            );
          }}
        />
      ) : (
        <AiThinking />
      )}
      {summary.citations.length > 0 && !mapped ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-xs text-fg-tertiary">Sources</span>
          {summary.citations.map((citation, i) => {
            const target = citationThread(citation);
            return (
              <AiCitationChip
                key={i}
                number={i + 1}
                label={citeLabel(citation)}
                disabled={!target || target === threadId}
                onClick={() => target && openThread(navigate, target)}
              />
            );
          })}
        </div>
      ) : null}
    </AiCard>
  );
}

export interface ThreadAiProps {
  threadId: Id<'thr'>;
  messages: readonly Message[];
}

/** Under the thread's heading: AI buttons, suggestions, AI drafts, provenance, the summary. */
export function ThreadAi({ threadId, messages }: ThreadAiProps) {
  // AI on this mail runs in its workspace, on what that workspace offers you.
  const workspaceId = existingMailStore()?.workspaces?.ofThread(threadId);
  const available = useAiMailWork(workspaceId);
  const state = useThreadAiState(threadId);
  const labeled = useAiLabeled(messages);
  const [activityOpen, setActivityOpen] = useState(false);
  // Set up in the thread's own workspace (a provider source there, or providers), not only in the home.
  const configured = useAiConfiguredFor(workspaceId);

  // The dock acts on the thread open here.
  useEffect(() => {
    if (!available) return;
    aiDock().setThread(threadId);
    return () => {
      if (aiDock().get().threadId === threadId) aiDock().setThread(null);
    };
  }, [available, threadId]);

  useShortcutAction('ai.summarize', () => void summarizeThread(threadId), { when: available });
  useShortcutAction('ai.draft_reply', () => void draftReplyWithAi(threadId), { when: available });

  if (!available) return null;
  if (configured === false)
    return (
      <div className="px-6 pt-3 sm:px-8" data-testid="thread-ai">
        <AiSetupNotice compact workspaceId={workspaceId} />
      </div>
    );
  return (
    <div className="flex flex-col gap-2 pb-3" data-testid="thread-ai">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          variant="outline"
          data-testid="ai-summarize"
          disabled={state.summary?.status === 'running'}
          onClick={() => void summarizeThread(threadId)}
        >
          <IconSparkles stroke={1.75} />
          Summarize
        </Button>
        <Button
          size="sm"
          variant="outline"
          data-testid="ai-draft-reply"
          disabled={state.drafting}
          onClick={() => void draftReplyWithAi(threadId)}
        >
          <IconPencil stroke={1.75} />
          {state.drafting ? 'Drafting…' : 'Draft reply'}
        </Button>
        <ThreadSkillsMenu threadId={threadId} />
        <Button
          size="sm"
          variant="ghost"
          data-testid="ai-thread-activity"
          aria-expanded={activityOpen}
          onClick={() => setActivityOpen((open) => !open)}
        >
          <IconHistory stroke={1.75} />
          Activity
        </Button>
        <AiDrafts threadId={threadId} />
        {labeled.map((item) => (
          <ProvenanceChip key={item.label.id} item={item} />
        ))}
      </div>
      <ThreadProposalChips threadId={threadId} />
      <SummaryCard threadId={threadId} />
      <ActionItemsCard threadId={threadId} />
      <ThreadSkillCard threadId={threadId} />
      {activityOpen ? <ThreadActivityPanel threadId={threadId} /> : null}
    </div>
  );
}
