// SPDX-License-Identifier: AGPL-3.0-only

// The tray's pills, floating at the frame's bottom right and stacked right to left: tray drafts
// (open ones from the composer store, and those restored after a reload from the per-device tray
// store), then AI last (the conversation, when there is one, and Ask with the count of approvals
// and suggestions waiting). A minimised conversation shows its reply arriving above its pill, and
// an approval waiting shows above Ask. `g t` focuses the row; Esc hands focus back.
import { toolTitle, type DraftSession } from '@cophrase/client';
import type { Draft as DraftRow, DraftKind } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import {
  BRAND_MARK_URL,
  Button,
  TrayBar,
  TrayCount,
  TrayNotice,
  TrayPulse,
  type TrayEntry,
} from '@cophrase/ui';
import { useChat } from '@ai-sdk/react';
import {
  IconArrowBackUp,
  IconArrowBackUpDouble,
  IconArrowForwardUp,
  IconMessageCircle,
  IconPencil,
} from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { useServer } from '../data.ts';
import { useShortcutAction } from '../keyboard/engine.ts';
import { useMailboxes } from '../mail/hooks.ts';
import { useStrandedOutboxEntries } from '../workspace/membership.tsx';
import { ShellSlotOutlet } from '../shell-slots.tsx';
import {
  aiChat,
  aiDock,
  useAiAvailable,
  useAiDock,
  useApprovals,
  useProposals,
} from '../ai/store.ts';
import { clearConversation, openReaderThread } from '../ai/dock.tsx';
import {
  closeComposer,
  composeCollections,
  minimizeComposer,
  openDraft,
  showComposer,
  useComposers,
  type ComposerEntry,
} from '../compose/store.ts';
import { draftLabel, trayDrafts, type DraftLook } from './drafts.ts';
import { AI_CHAT_TRAY_KEY, AI_TRAY_KEY, draftTrayKey } from './keys.ts';
import { removeTrayItem, useTrayItems } from './store.ts';

const KIND_ICON: Record<DraftKind, typeof IconPencil> = {
  new: IconPencil,
  reply: IconArrowBackUp,
  reply_all: IconArrowBackUpDouble,
  forward: IconArrowForwardUp,
};

/** Re-renders when any of these sessions changes (subject and recipients show in the tray). */
function useSessionChanges(sessions: readonly DraftSession[]): void {
  const [, setTick] = useState(0);
  const key = sessions.map((s) => s.id).join(',');
  useEffect(() => {
    const offs = sessions.map((s) => s.subscribe(() => setTick((t) => t + 1)));
    return () => {
      for (const off of offs) off();
    };
    // Re-subscribes when the list of sessions (by id) changes.
  }, [key]);
}

/** The synced draft rows (for tray drafts restored after a reload), and whether they loaded. */
function useDraftRows(enabled: boolean): {
  rows: ReadonlyMap<Id<'drf'>, DraftRow>;
  ready: boolean;
} {
  const [state, setState] = useState<{ rows: ReadonlyMap<Id<'drf'>, DraftRow>; ready: boolean }>({
    rows: new Map(),
    ready: false,
  });
  useEffect(() => {
    if (!enabled) return;
    const { drafts } = composeCollections();
    const update = () =>
      setState({ rows: new Map(drafts.state), ready: drafts.utils.status.get().ready });
    update();
    const changes = drafts.subscribeChanges(update);
    const status = drafts.utils.status.subscribe(update);
    return () => {
      changes.unsubscribe();
      status();
    };
  }, [enabled]);
  return state;
}

function useDraftEntries(): TrayEntry[] {
  const server = useServer();
  const { entries: mailboxes } = useMailboxes();
  const ready = server.state === 'ready' && Boolean(server.mail) && mailboxes.length > 0;
  const items = useTrayItems();
  const composers = useComposers();
  const tray = composers.filter((c) => c.mode !== 'inline');
  useSessionChanges(tray.map((c) => c.session));
  const { rows, ready: rowsReady } = useDraftRows(ready);
  const live = new Map<Id<'drf'>, ComposerEntry>(tray.map((c) => [c.session.id, c]));

  const { shown, stale } = trayDrafts(items, new Set(live.keys()), rows, rowsReady);
  // Restored items whose draft is gone leave the tray.
  useEffect(() => {
    for (const item of stale) removeTrayItem(item);
  });

  if (!ready) return [];
  const result: TrayEntry[] = [];
  for (const id of shown) {
    const item = { kind: 'draft', id } as const;
    const entry = live.get(id);
    const row = rows.get(id);
    const look: DraftLook = entry
      ? {
          kind: entry.session.state.draft.kind,
          subject: entry.session.state.fields.subject,
          to: entry.session.state.fields.to,
        }
      : { kind: row!.kind, subject: row!.subject, to: row!.to };
    const { label, hint } = draftLabel(look);
    const Icon = KIND_ICON[look.kind];
    const active = entry?.mode === 'panel' || entry?.mode === 'fullscreen';
    result.push({
      id: draftTrayKey(item.id),
      icon: <Icon stroke={1.75} />,
      label,
      hint,
      active,
      panel: 'compose',
      testId: 'tray-draft',
      ...(entry &&
      (entry.session.state.saveState === 'failed' || entry.session.state.saveState === 'retrying')
        ? { alert: 'Not saved' }
        : {}),
      onOpen: () => {
        if (!entry) void openDraft(item.id);
        else if (active) minimizeComposer(entry.key);
        else showComposer(entry.key);
      },
      closeLabel: `Close ${label}`,
      // An open draft saves and closes; a restored one only leaves the tray (it stays in Drafts).
      onClose: () => (entry ? closeComposer(entry.key) : removeTrayItem(item)),
    });
  }
  return result;
}

/**
 * CoPhrase's mark: Ask is the app's own assistant, set apart from drafts at a glance. The bundled
 * vector, not a file in `public/`: the desktop renderer serves no public dir.
 */
function AskMark() {
  return <img src={BRAND_MARK_URL} alt="" draggable={false} className="size-5 rounded-sm" />;
}

/** The text of the latest answer, for its preview above the pill (the end of it, as it streams). */
function latestAnswer(messages: ReturnType<typeof useChat>['messages']): string {
  const last = messages.at(-1);
  if (last?.role !== 'assistant') return '';
  const text = last.parts
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 180 ? `…${text.slice(-180).trimStart()}` : text;
}

/** How long a finished reply stays above a minimised conversation. */
const PREVIEW_MS = 6000;

/**
 * Whether the reply preview shows: while an answer streams with the chat out of sight, and for a
 * few seconds after it ends. `turnId` is the question being answered (the last message the user
 * sent): dismissing hides the preview for that whole turn, "Thinking…" and answer alike.
 */
function useReplyPreview(busy: boolean, hidden: boolean, turnId: string | undefined) {
  const [lingering, setLingering] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const wasBusy = useRef(busy);
  useEffect(() => {
    const ended = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!ended || !turnId) return;
    setLingering(turnId);
    const timer = setTimeout(() => setLingering(null), PREVIEW_MS);
    return () => clearTimeout(timer);
  }, [busy, turnId]);
  const shown = hidden && Boolean(turnId) && dismissed !== turnId && (busy || lingering === turnId);
  return { shown, dismiss: () => setDismissed(turnId ?? null) };
}

/** The first thing the user asked, as the conversation's title. */
function conversationTitle(messages: ReturnType<typeof useChat>['messages']): string | null {
  const first = messages.find((m) => m.role === 'user');
  if (!first) return messages.length > 0 ? 'Conversation' : null;
  const text = first.parts
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text || 'Conversation';
}

function useAiEntries(available: boolean): TrayEntry[] {
  const open = useAiDock((d) => d.open);
  const tab = useAiDock((d) => d.tab);
  const chat = useChat({ chat: aiChat(), experimental_throttle: 250 });
  const approvals = useApprovals(available);
  const proposals = useProposals();
  const waiting = approvals.length + proposals.length;
  const title = conversationTitle(chat.messages);
  const busy = chat.status === 'submitted' || chat.status === 'streaming';
  const chatShown = open && tab === 'chat';
  const answer = latestAnswer(chat.messages);
  const preview = useReplyPreview(
    busy,
    !chatShown,
    chat.messages.findLast((message) => message.role === 'user')?.id,
  );
  // The approval card: the oldest one waiting, until handled, opened or dismissed.
  const [dismissedCall, setDismissedCall] = useState<string | null>(null);
  const firstApproval = approvals[0];
  if (!available) return [];
  const openChat = () =>
    aiDock().open({ tab: 'chat', threadId: openReaderThread() ?? aiDock().get().threadId });
  const entries: TrayEntry[] = [];
  if (title) {
    const active = chatShown;
    entries.push({
      id: AI_CHAT_TRAY_KEY,
      icon: busy ? <TrayPulse /> : <IconMessageCircle stroke={1.75} />,
      label: title,
      active,
      panel: 'chat',
      notice:
        preview.shown && (answer || busy) ? (
          <TrayNotice
            data-testid="tray-ai-reply"
            leading={busy ? <TrayPulse /> : undefined}
            onDismiss={preview.dismiss}
            dismissLabel="Hide reply"
            actions={
              <Button size="xs" variant="outline" onClick={openChat}>
                Open
              </Button>
            }
          >
            {answer || 'Thinking…'}
          </TrayNotice>
        ) : undefined,
      testId: 'tray-ai-chat',
      onOpen: () => (active ? aiDock().minimize() : openChat()),
      closeLabel: 'End conversation',
      onClose: clearConversation,
      // Ending a conversation can't be undone: only its button does it.
      keyboardClose: false,
    });
  }
  const active = open && (!title || tab !== 'chat');
  const approvalCard =
    firstApproval && !open && dismissedCall !== firstApproval.callId ? (
      <TrayNotice
        data-testid="tray-ai-approval"
        onDismiss={() => setDismissedCall(firstApproval.callId)}
        dismissLabel="Hide"
        actions={
          <Button
            size="xs"
            onClick={() =>
              aiDock().open({
                tab: 'approvals',
                threadId: openReaderThread() ?? aiDock().get().threadId,
              })
            }
          >
            Review
          </Button>
        }
      >
        <span className="font-medium">{toolTitle(firstApproval.toolKey)}</span> needs your OK
        {approvals.length > 1 ? ` (and ${approvals.length - 1} more)` : ''}.
      </TrayNotice>
    ) : undefined;
  entries.push({
    id: AI_TRAY_KEY,
    icon: <AskMark />,
    label: 'Ask',
    active,
    panel: 'chat',
    // One card at a time: a reply arriving above the conversation hides the approval card.
    notice: preview.shown && title ? undefined : approvalCard,
    testId: 'tray-ai',
    badge: (
      <TrayCount count={waiting} data-testid="ai-dock-count" aria-label={`${waiting} waiting`} />
    ),
    onOpen: () => {
      if (active) {
        aiDock().minimize();
        return;
      }
      const threadId = openReaderThread() ?? aiDock().get().threadId;
      // With nothing to chat about yet, open on what waits.
      const tabToOpen =
        title || waiting === 0 ? undefined : approvals.length > 0 ? 'approvals' : 'suggestions';
      aiDock().open({ threadId, ...(tabToOpen ? { tab: tabToOpen } : {}) });
    },
  });
  return entries;
}

/** Where focus was before `g t`; Esc in the tray goes back there. */
let returnTo: HTMLElement | null = null;

function focusTray(): boolean {
  const item = document.querySelector<HTMLElement>(
    '[data-slot="tray"] [data-tray-item][tabindex="0"]',
  );
  if (!item) return false;
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && !focused.closest('[data-slot="tray"]')) returnTo = focused;
  item.focus();
  return true;
}

function leaveTray() {
  const target = returnTo;
  returnTo = null;
  if (target?.isConnected) target.focus({ preventScroll: true });
  else (document.activeElement as HTMLElement | null)?.blur();
}

/** The tray strip under the content frame. */
export function ShellTray() {
  const available = useAiAvailable();
  const stranded = useStrandedOutboxEntries();
  const own = useDraftEntries();
  const drafts = stranded.length > 0 ? [...stranded, ...own] : own;
  const ai = useAiEntries(available);
  const hasItems = drafts.length + ai.length > 0;
  const has = useRef(hasItems);
  has.current = hasItems;
  useShortcutAction('shell.focus_tray', () => void focusTray(), {
    enabled: () => has.current,
  });
  return (
    <>
      <TrayBar items={drafts} end={ai} onEscape={leaveTray} moreLabel={(n) => `${n} more drafts`} />
      <ShellSlotOutlet name="tray" />
    </>
  );
}
