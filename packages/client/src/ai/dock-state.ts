// SPDX-License-Identifier: AGPL-3.0-only

// The AI dock's session state, framework-free: open or minimized, the prompt being typed, the
// thread it was opened on, the tab, and the decisions taken on approval cards. It lives in memory
// for the page's session (saved chat history is a later feature), so minimizing and reopening
// keeps everything; the conversation itself lives in the chat instance next to it.
import type { Id } from '@cophrase/ids';

export type AiDockTab = 'chat' | 'approvals' | 'suggestions';

export type ApprovalDecisionState = 'deciding' | 'approved' | 'denied' | 'failed';

export interface AiDockState {
  open: boolean;
  tab: AiDockTab;
  /** The prompt being typed (kept while minimized). */
  prompt: string;
  /** The thread the dock acts on (the one open in the reader when it opened). */
  threadId: Id<'thr'> | null;
  /** Decisions taken in this session, by `runId:callId`. */
  decisions: Readonly<Record<string, ApprovalDecisionState>>;
  /** Bumps each time something asks the prompt to take focus. */
  focusTick: number;
}

export const INITIAL_DOCK_STATE: AiDockState = {
  open: false,
  tab: 'chat',
  prompt: '',
  threadId: null,
  decisions: {},
  focusTick: 0,
};

export function decisionKey(runId: string, callId: string): string {
  return `${runId}:${callId}`;
}

export interface AiDockStore {
  get(): AiDockState;
  subscribe(listener: () => void): () => void;
  /** Opens the dock (on a tab, a thread, with a prompt) and focuses the prompt. */
  open(options?: { tab?: AiDockTab; threadId?: Id<'thr'> | null; prompt?: string }): void;
  /** Minimizes it; conversation and prompt stay. */
  minimize(): void;
  toggle(options?: { threadId?: Id<'thr'> | null }): void;
  setTab(tab: AiDockTab): void;
  setPrompt(prompt: string): void;
  setThread(threadId: Id<'thr'> | null): void;
  setDecision(runId: string, callId: string, state: ApprovalDecisionState): void;
}

export function createAiDockStore(initial: AiDockState = INITIAL_DOCK_STATE): AiDockStore {
  let state = initial;
  const listeners = new Set<() => void>();
  const set = (patch: Partial<AiDockState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open(options = {}) {
      set({
        open: true,
        focusTick: state.focusTick + 1,
        ...(options.tab ? { tab: options.tab } : {}),
        ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
        ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      });
    },
    minimize() {
      if (state.open) set({ open: false });
    },
    toggle(options = {}) {
      if (state.open) set({ open: false });
      else this.open(options);
    },
    setTab(tab) {
      if (tab !== state.tab) set({ tab });
    },
    setPrompt(prompt) {
      if (prompt !== state.prompt) set({ prompt });
    },
    setThread(threadId) {
      if (threadId !== state.threadId) set({ threadId });
    },
    setDecision(runId, callId, decision) {
      set({ decisions: { ...state.decisions, [decisionKey(runId, callId)]: decision } });
    },
  };
}
