// SPDX-License-Identifier: AGPL-3.0-only

// The AI dock: a panel above the tray, opened from the tray's AI items, not a page. Chat (slash
// commands, citations, streaming, Stop), approvals waiting for the user, and suggestions from
// automations. Minimizing keeps the conversation and the prompt for the page's session.
// `shift+a` (the `ai.dock` action) opens and minimizes it; `g a` opens AI Activity. Opening it
// minimizes a draft shown above the tray, and the other way round.
import { parseSlashCommand, slashSuggestions, type AiDockTab } from '@cophrase/client';
import type { Id } from '@cophrase/ids';
import {
  AiDockPanel,
  AiEmptyState,
  AiPromptInput,
  AiUnavailableState,
  Button,
  TrayPanel,
} from '@cophrase/ui';
import { useChat } from '@ai-sdk/react';
import { IconChecks, IconX } from '@tabler/icons-react';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { currentTriageTarget, useShortcutAction } from '../keyboard/engine.ts';
import { existingMailStore, mailStore } from '../mail/store.ts';
import { AI_CHAT_TRAY_KEY, AI_TRAY_KEY } from '../tray/keys.ts';
import { panelOpened, registerPanelOwner } from '../tray/panels.ts';
import { Region } from '../extension/use.tsx';
import { ApprovalItem } from './approvals.tsx';
import { ChatView } from './chat-view.tsx';
import { AiSetupNotice, useAiConfiguredFor } from './settings/gate.tsx';
import { openActivity } from './links.ts';
import { ProposalList } from './proposals.tsx';
import { useCustomSlashCommands } from './skills/data.ts';
import { aiChat, aiDock, useAiAvailable, useAiDock, useApprovals, useProposals } from './store.ts';
import { dockAskScope, noteDockAskError, useCrossWorkspaceAi } from './cross-workspace.ts';
import { useWorkspaceSummaries } from '../workspace/set.ts';
import { asLink, settingsTarget } from '../workspace/settings-links.ts';

registerPanelOwner('ai', () => aiDock().minimize());

// Opening the dock minimizes a draft shown above the tray in the same update (never a frame
// with both).
{
  let wasOpen = aiDock().get().open;
  aiDock().subscribe(() => {
    const { open } = aiDock().get();
    if (open && !wasOpen) panelOpened('ai');
    wasOpen = open;
  });
}

/** Ends the conversation: stops a turn under way and clears it and the prompt. */
export function clearConversation(): void {
  const chat = aiChat();
  void chat.stop();
  chat.messages = [];
  aiDock().setPrompt('');
  aiDock().minimize();
}

/** The thread open in the reader, if any (the dock acts on it). */
export function openReaderThread(): Id<'thr'> | null {
  const target = currentTriageTarget();
  return target?.scope === 'reader' ? (target.openThreadId ?? null) : null;
}

function ChatFooter({ busy, onStop }: { busy: boolean; onStop: () => void }) {
  const prompt = useAiDock((d) => d.prompt);
  const threadId = useAiDock((d) => d.threadId);
  const focusTick = useAiDock((d) => d.focusTick);
  const dock = { prompt, threadId };
  const chat = aiChat();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const store = mailStore();
  const subject = dock.threadId ? store.threads.get(dock.threadId)?.subject : undefined;
  // The user's own chat skills, as `/slug` commands.
  const custom = useCustomSlashCommands();

  useEffect(() => {
    textarea.current?.focus();
  }, [focusTick]);

  const submit = () => {
    const prompt = dock.prompt.trim();
    if (!prompt) return;
    const slash = parseSlashCommand(prompt, custom);
    if (prompt.startsWith('/') && !slash) {
      setNotice(
        custom.length > 0
          ? `Unknown command. Try /summarize, /draft, /brief, /rewrite or one of yours: ${custom
              .slice(0, 3)
              .map((c) => c.command)
              .join(', ')}.`
          : 'Unknown command. Try /summarize, /draft, /brief or /rewrite.',
      );
      return;
    }
    if (slash?.command.needsThread && !dock.threadId) {
      setNotice('Open a thread first, then try again.');
      return;
    }
    if (slash?.command.skillKey === 'rewrite' && !slash.text) {
      setNotice('Add the text to rewrite after /rewrite.');
      return;
    }
    setNotice(null);
    aiDock().setPrompt('');
    void chat.sendMessage(
      {
        text:
          slash?.command.skillKey === 'rewrite'
            ? slash.text
            : // A custom command with text after it: the text is the message (its selection).
              slash?.command.custom && slash.text
              ? slash.text
              : prompt,
        // The thread and skill of this turn, for the answer's cards (Remind me acts on it).
        metadata: {
          threadId: dock.threadId ?? null,
          skillKey: slash?.command.skillKey ?? null,
        },
      },
      {
        body: {
          ...(dock.threadId ? { threadId: dock.threadId } : {}),
          ...(slash ? { skillKey: slash.command.skillKey } : {}),
          // Without a thread or skill, several workspaces: the ask reads all your mail.
          ...(!dock.threadId && !slash ? dockAskScope() : {}),
        },
      },
    );
  };

  const suggestions = slashSuggestions(dock.prompt, custom).map((c) => ({
    id: c.command,
    label: c.command,
    description: c.description,
    disabled: c.needsThread && !dock.threadId,
  }));

  return (
    <div className="flex flex-col gap-1.5">
      {notice ? (
        <div role="alert" className="px-1 text-xs text-fg-secondary" data-testid="ai-prompt-notice">
          {notice}
        </div>
      ) : null}
      {dock.threadId ? (
        <div className="flex items-center gap-1 px-1 text-xs text-fg-tertiary">
          <span className="truncate" data-testid="ai-dock-thread">
            On: {subject || 'the open thread'}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Don’t use this thread"
            onClick={() => aiDock().setThread(null)}
          >
            <IconX />
          </Button>
        </div>
      ) : null}
      <AiPromptInput
        textareaRef={textarea}
        value={dock.prompt}
        onChange={(value) => {
          setNotice(null);
          aiDock().setPrompt(value);
        }}
        onSubmit={submit}
        busy={busy}
        onStop={onStop}
        suggestions={suggestions}
        onPickSuggestion={(id) => aiDock().setPrompt(`${id} `)}
        onEscape={() => aiDock().minimize()}
      />
    </div>
  );
}

/**
 * Where focus goes back to when the dock minimizes: its opener, else the tray's AI item. Only
 * when focus was in the dock: a draft opening in its place keeps its own focus.
 */
function useFocusReturn() {
  useLayoutEffect(() => {
    // Captured before the prompt takes focus (children focus in passive effects).
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const focused = document.activeElement;
      const inDock =
        !focused || focused === document.body || focused.closest('[data-slot="ai-dock"]') !== null;
      if (!inDock) return;
      requestAnimationFrame(() => {
        // Still open (a remount): focus stays in the dock.
        if (document.querySelector('[data-slot="ai-dock"]:not([inert] *)')) return; // style-ok: a selector
        // Focus already moved on (a draft opened in the dock's place): leave it there.
        const now = document.activeElement;
        if (now && now !== document.body && !now.closest('[inert]')) return; // style-ok: a selector
        if (opener && opener !== document.body && opener.isConnected) opener.focus();
        else
          document
            .querySelector<HTMLElement>(`[data-tray-key="${AI_TRAY_KEY}"] [data-tray-item]`)
            ?.focus();
      });
    };
  }, []);
}

const BODY_BUTTON = '[data-slot="ai-dock"] [data-slot="ai-dock-body"] button:not([disabled])';

function DockPanel() {
  const tab = useAiDock((d) => d.tab);
  const focusTick = useAiDock((d) => d.focusTick);
  const dockThread = useAiDock((d) => d.threadId);
  const dock = { tab };
  const chat = useChat({ chat: aiChat() });
  const approvals = useApprovals(true);
  const proposals = useProposals();
  useFocusReturn();
  // Opened on Approvals or Suggestions: focus the first card's first button, once it shows.
  const focusedFor = useRef<string | null>(null);
  const hasCards = tab === 'approvals' ? approvals.length > 0 : proposals.length > 0;
  useEffect(() => {
    const key = `${focusTick}:${tab}`;
    if (tab === 'chat' || !hasCards || focusedFor.current === key) return;
    focusedFor.current = key;
    document.querySelector<HTMLElement>(BODY_BUTTON)?.focus();
  }, [focusTick, tab, hasCards]);
  const busy = chat.status === 'submitted' || chat.status === 'streaming';
  const tabs: { id: AiDockTab; label: string; count?: number }[] = [
    { id: 'chat', label: 'Chat' },
    { id: 'approvals', label: 'Approvals', count: approvals.length },
    { id: 'suggestions', label: 'Suggestions', count: proposals.length },
  ];
  // Before AI has a provider, the chat says where to set it up instead of inviting a question.
  // About an open thread: set up in that thread's workspace (what is available there counts).
  const threadWorkspace = dockThread
    ? existingMailStore()?.workspaces?.ofThread(dockThread)
    : undefined;
  const configured = useAiConfiguredFor(threadWorkspace);
  // Several workspaces: an ask reads all your mail or none, so with no AI anywhere it can't run.
  const across = useCrossWorkspaceAi();
  useEffect(() => {
    if (chat.error) noteDockAskError(chat.error);
  }, [chat.error]);
  const navigate = useNavigate();
  const home = useWorkspaceSummaries().find((summary) => summary.home);
  return (
    <AiDockPanel
      data-testid="ai-dock"
      tabs={tabs}
      tab={dock.tab}
      onTabChange={(tab) => aiDock().setTab(tab)}
      onMinimize={() => aiDock().minimize()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          aiDock().minimize();
        }
      }}
      footer={
        dock.tab === 'chat' ? <ChatFooter busy={busy} onStop={() => void chat.stop()} /> : null
      }
    >
      {dock.tab === 'chat' && across === 'unavailable' && chat.messages.length === 0 ? (
        <AiUnavailableState
          onAddKey={() => void navigate(asLink(settingsTarget('ai')))}
          action={
            <Region
              name="ai.unavailable"
              {...(home ? { workspaceId: home.organization.id } : {})}
            />
          }
        />
      ) : dock.tab === 'chat' && configured === false && chat.messages.length === 0 ? (
        <div className="p-3" data-testid="ai-dock-setup">
          <AiSetupNotice compact workspaceId={threadWorkspace} />
        </div>
      ) : dock.tab === 'chat' ? (
        <ChatView
          messages={chat.messages}
          status={chat.status}
          error={chat.error}
          onRetry={() => {
            chat.clearError();
            void chat.regenerate();
          }}
        />
      ) : dock.tab === 'approvals' ? (
        approvals.length === 0 ? (
          <AiEmptyState icon={<IconChecks stroke={1.5} />} title="Nothing to approve">
            Actions that need your OK wait here.
          </AiEmptyState>
        ) : (
          <div className="flex flex-col gap-2 p-3" data-testid="ai-approvals">
            {approvals.map((approval) => (
              <ApprovalItem key={`${approval.runId}:${approval.callId}`} approval={approval} />
            ))}
          </div>
        )
      ) : (
        <ProposalList />
      )}
    </AiDockPanel>
  );
}

/** Shift+A also works with focus inside the dock (not while typing), and in no other overlay. */
function dockShortcutAllowed(): boolean {
  const focused = document.activeElement;
  const overlay = focused?.closest(
    '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]',
  );
  return !overlay || overlay.matches('[data-slot="ai-dock"]');
}

/** Mounted once in the shell. Renders nothing when the server has no AI module or it is minimized. */
export function AiDock() {
  const available = useAiAvailable();
  const open = useAiDock((d) => d.open);
  const tab = useAiDock((d) => d.tab);
  // The dock opens in the place of the pill that is active in the tray: the conversation's on
  // Chat once there is one, else Ask's.
  const { messages } = useChat({ chat: aiChat(), experimental_throttle: 1000 });
  const anchor = tab === 'chat' && messages.length > 0 ? AI_CHAT_TRAY_KEY : AI_TRAY_KEY;
  const navigate = useNavigate();
  useShortcutAction(
    'ai.dock',
    () => aiDock().toggle({ threadId: openReaderThread() ?? aiDock().get().threadId }),
    { when: available, allowInOverlay: true, enabled: dockShortcutAllowed },
  );
  useShortcutAction('nav.ai_activity', () => openActivity(navigate), { when: available });
  if (!available || !open) return null;
  return (
    <TrayPanel anchor={anchor} align="end" size="chat" data-testid="ai-dock-panel">
      <DockPanel />
    </TrayPanel>
  );
}
