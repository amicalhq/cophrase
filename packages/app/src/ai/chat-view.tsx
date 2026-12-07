// SPDX-License-Identifier: AGPL-3.0-only

// The dock's conversation: user turns, assistant text (plain text, citation markers linking to
// threads), approval cards, drafts the answer created, and drafts only the user can send.
import { citationSegments, citationThread, type AiUIMessage } from '@cophrase/client';
import type { Citation } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  AiCitationChip,
  AiCitationMark,
  AiEmptyState,
  AiMessage,
  AiPlainText,
  AiThinking,
  Button,
  InlineNotice,
} from '@cophrase/ui';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { openDraft } from '../compose/store.ts';
import { existingMailStore, mailStore } from '../mail/store.ts';
import { ApprovalItem } from './approvals.tsx';
import { openThread } from './links.ts';
import { ActionsResult, JsonResult } from './thread-ai/skill-results.tsx';
import { aiErrorMessage } from '../errors.ts';

/**
 * Opens a cited thread in its workspace: an ask across all mail cites threads of any of them,
 * and the citation says which, so the reader asks that workspace first.
 */
function openCited(
  navigate: Parameters<typeof openThread>[0],
  citation: Citation,
  threadId: string,
) {
  if (citation.organizationId)
    existingMailStore()?.workspaces?.registry.recordThreads(citation.organizationId, [
      { id: threadId as Id<'thr'> },
    ]);
  openThread(navigate, threadId);
}

function useCitationLabel(): (citation: Citation) => string {
  const store = mailStore();
  return (citation) => {
    if (citation.kind === 'event') return 'Calendar event';
    return store.threads.get(citation.threadId)?.subject || 'Thread';
  };
}

function Citations({
  citations,
  label,
}: {
  citations: readonly Citation[];
  label: (citation: Citation) => string;
}) {
  const navigate = useNavigate();
  if (citations.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1" data-testid="ai-citations">
      {citations.map((citation, i) => {
        const threadId = citationThread(citation);
        return (
          <AiCitationChip
            key={i}
            data-testid="ai-citation"
            number={i + 1}
            label={label(citation)}
            disabled={!threadId}
            onClick={() => threadId && openCited(navigate, citation, threadId)}
          />
        );
      })}
    </div>
  );
}

function AssistantMessage({
  message,
  turn,
}: {
  message: AiUIMessage;
  /** The user turn it answers: its thread and skill (null when unknown). */
  turn: { threadId: Id<'thr'> | null; skillKey: string | null };
}) {
  const navigate = useNavigate();
  const label = useCitationLabel();
  const citations =
    message.parts.findLast((p) => p.type === 'data-citations')?.data ?? ([] as Citation[]);
  const texts = message.parts.filter((p) => p.type === 'text');
  const text = texts
    .map((p) => p.text)
    .join('\n\n')
    .trim();
  const segments = citationSegments(text, citations);
  const mapped = segments.some((s) => s.kind === 'cite');
  // A `json` or `actions` skill: the data part replaces the text rendition of the same answer.
  const json = message.parts.findLast((p) => p.type === 'data-json');
  const actions = message.parts.findLast((p) => p.type === 'data-actions');
  const structured = json !== undefined || actions !== undefined;
  return (
    <AiMessage role="assistant" data-testid="ai-message-assistant">
      {json ? (
        <JsonResult
          data={json.data}
          citations={citations}
          threadId={turn.threadId}
          skillKey={turn.skillKey}
        />
      ) : null}
      {actions ? <ActionsResult actions={actions.data} /> : null}
      {text && !structured ? (
        <AiPlainText
          data-testid="ai-answer"
          segments={segments}
          renderCite={(index) => {
            const citation = citations[index];
            const threadId = citation ? citationThread(citation) : null;
            return (
              <AiCitationMark
                data-testid="ai-cite"
                number={index + 1}
                label={citation ? label(citation) : 'Source'}
                disabled={!threadId}
                onClick={() => threadId && citation && openCited(navigate, citation, threadId)}
              />
            );
          }}
        />
      ) : null}
      {/* Sources the text marks inline need no second list; the rest are listed under it. */}
      {citations.length > 0 && !json && !mapped ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-fg-tertiary">Sources</span>
          <Citations citations={citations} label={label} />
        </div>
      ) : null}
      {message.parts.map((part, i) => {
        if (part.type === 'data-approval') {
          return (
            <div key={i} className="flex flex-col gap-2">
              {part.data.map((approval) => (
                <ApprovalItem key={approval.callId} approval={approval} />
              ))}
            </div>
          );
        }
        if (part.type === 'data-draft') {
          return (
            <InlineNotice
              key={i}
              data-testid="ai-draft-created"
              action={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void openDraft(part.data.draftId)}
                >
                  Open draft
                </Button>
              }
            >
              Draft by AI ready to review.
            </InlineNotice>
          );
        }
        if (part.type === 'data-manual-send') {
          return (
            <InlineNotice
              key={i}
              data-testid="ai-needs-manual-send"
              action={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void openDraft(part.data.draftId)}
                >
                  Open in composer
                </Button>
              }
            >
              AI can’t send this draft (it has formatting or is too long). Review it and send it
              yourself.
            </InlineNotice>
          );
        }
        return null;
      })}
    </AiMessage>
  );
}

/** The user turn an assistant message answers (the nearest earlier user message's metadata). */
function turnOf(
  messages: readonly AiUIMessage[],
  message: AiUIMessage,
): { threadId: Id<'thr'> | null; skillKey: string | null } {
  const at = messages.indexOf(message);
  const user = messages.slice(0, at).findLast((m) => m.role === 'user');
  return { threadId: user?.metadata?.threadId ?? null, skillKey: user?.metadata?.skillKey ?? null };
}

export interface ChatViewProps {
  messages: readonly AiUIMessage[];
  status: 'submitted' | 'streaming' | 'ready' | 'error';
  error: Error | undefined;
  onRetry: () => void;
}

export function ChatView({ messages, status, error, onRetry }: ChatViewProps) {
  const end = useRef<HTMLDivElement>(null);
  const last = messages.at(-1);
  const lastText = last?.parts.map((p) => (p.type === 'text' ? p.text.length : 1)).join(',');
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, lastText, status]);
  if (messages.length === 0) {
    return (
      <AiEmptyState data-testid="ai-chat-empty">
        Ask about your mail and calendar. Type / for commands: /summarize, /draft, /brief, /rewrite.
      </AiEmptyState>
    );
  }
  const waiting = status === 'submitted' || (status === 'streaming' && last?.role === 'user');
  return (
    <div className="flex flex-col gap-3 p-3" data-testid="ai-chat" aria-live="polite">
      {messages.map((message) =>
        message.role === 'user' ? (
          <AiMessage key={message.id} role="user" data-testid="ai-message-user">
            <AiPlainText
              segments={[
                {
                  kind: 'text',
                  text: message.parts
                    .map((p) => (p.type === 'text' ? p.text : ''))
                    .join('')
                    .trim(),
                },
              ]}
            />
          </AiMessage>
        ) : message.role === 'assistant' ? (
          <AssistantMessage key={message.id} message={message} turn={turnOf(messages, message)} />
        ) : null,
      )}
      {waiting ? <AiThinking /> : null}
      {status === 'error' && error ? (
        <InlineNotice
          data-testid="ai-chat-error"
          role="alert"
          action={
            <Button size="xs" variant="ghost" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {aiErrorMessage(error.message)}
        </InlineNotice>
      ) : null}
      <div ref={end} />
    </div>
  );
}
