// SPDX-License-Identifier: AGPL-3.0-only

// Sandboxed preload. MessagePorts cannot cross the context bridge, so the main process sends
// them here and they are forwarded to the page with `window.postMessage`.
import { contextBridge, ipcRenderer } from 'electron';
import {
  IPC_CONNECT,
  IPC_LINK_OAUTH,
  IPC_MCP_LIST,
  IPC_MCP_REVOKE,
  BRIEF_ID,
  IPC_OPEN_AI_DOCK,
  IPC_OPEN_SETTINGS,
  IPC_OPEN_BRIEF,
  IPC_OPEN_EVENT,
  IPC_OPEN_THREAD,
  IPC_PORTS,
  OPEN_AI_DOCK_MESSAGE_TYPE,
  OPEN_SETTINGS_MESSAGE_TYPE,
  OPEN_BRIEF_MESSAGE_TYPE,
  OPEN_EVENT_MESSAGE_TYPE,
  OPEN_THREAD_MESSAGE_TYPE,
  parseOpenEventTarget,
  parseWorkspaceId,
  NO_ONBOARDING_ARG,
  PORTS_MESSAGE_TYPE,
  IPC_CALL,
  IPC_EVENT,
} from './shared/channels.ts';

ipcRenderer.on(IPC_PORTS, (event) => {
  window.postMessage({ type: PORTS_MESSAGE_TYPE }, window.location.origin, event.ports);
});

// Each carries the workspace the notification came from (`organizationId`, when known).
const inWorkspace = (organizationId: unknown) => {
  const workspace = parseWorkspaceId(organizationId);
  return workspace ? { organizationId: workspace } : {};
};

ipcRenderer.on(IPC_OPEN_THREAD, (_event, threadId: unknown, organizationId: unknown) => {
  if (typeof threadId !== 'string' || !/^thr_[0-9a-z]{26}$/.test(threadId)) return;
  window.postMessage(
    { type: OPEN_THREAD_MESSAGE_TYPE, threadId, ...inWorkspace(organizationId) },
    window.location.origin,
  );
});

ipcRenderer.on(IPC_OPEN_EVENT, (_event, target: unknown, organizationId: unknown) => {
  const parsed = parseOpenEventTarget(target);
  if (!parsed) return;
  window.postMessage(
    { type: OPEN_EVENT_MESSAGE_TYPE, ...parsed, ...inWorkspace(organizationId) },
    window.location.origin,
  );
});

ipcRenderer.on(IPC_OPEN_BRIEF, (_event, briefId: unknown, organizationId: unknown) => {
  if (typeof briefId !== 'string' || !BRIEF_ID.test(briefId)) return;
  window.postMessage(
    { type: OPEN_BRIEF_MESSAGE_TYPE, briefId, ...inWorkspace(organizationId) },
    window.location.origin,
  );
});

ipcRenderer.on(IPC_OPEN_AI_DOCK, (_event, tab: unknown, organizationId: unknown) => {
  if (tab !== 'approvals' && tab !== 'suggestions') return;
  window.postMessage(
    { type: OPEN_AI_DOCK_MESSAGE_TYPE, tab, ...inWorkspace(organizationId) },
    window.location.origin,
  );
});

ipcRenderer.on(IPC_OPEN_SETTINGS, () => {
  window.postMessage({ type: OPEN_SETTINGS_MESSAGE_TYPE }, window.location.origin);
});

contextBridge.exposeInMainWorld('cophraseDesktop', {
  /** `process.platform`, for the page's window chrome (shared/root-flags.ts). */
  platform: process.platform,
  /** First-run setup is on (automated test runs turn it off). */
  onboarding: !process.argv.includes(NO_ONBOARDING_ARG),
  /** Asks for a fresh pair of ports (requests, events) to the backend that answers the app. */
  connect: () => ipcRenderer.send(IPC_CONNECT),
  /**
   * Links a mailbox (or a linked one's calendar, `calendarFor`) through the system browser.
   * `oauthClientId`: one of the person's saved OAuth clients to sign in with.
   * Resolves with `{ ok: true, status: 'linked', mailboxId }`, `{ ok: true, status: 'opened' }`
   * (a backend that finishes the flow in the browser opened it there; the mailbox arrives with
   * its changes) or
   * `{ ok: false, code, message }`; tokens never reach the page.
   */
  linkOAuth: (
    provider: 'gmail' | 'microsoft',
    options?: { loginHint?: string; calendarFor?: string; oauthClientId?: string },
  ) => ipcRenderer.invoke(IPC_LINK_OAUTH, provider, options),
  /**
   * A named call the main process answers (`DesktopOptions.calls`); unknown names are
   * refused. Resolves with the call's answer.
   */
  call: (name: string, payload?: unknown): Promise<unknown> =>
    ipcRenderer.invoke(IPC_CALL, name, payload),
  /** Listens to a named event of the main process (`DesktopHost.notify`). Returns what stops it. */
  on: (name: string, listener: (payload: unknown) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, eventName: unknown, payload: unknown) => {
      if (eventName === name) listener(payload);
    };
    ipcRenderer.on(IPC_EVENT, handler);
    return () => {
      ipcRenderer.removeListener(IPC_EVENT, handler);
    };
  },
  /**
   * Local MCP clients (Settings → MCP). `list()` resolves with
   * `{ clients: { id, name, createdAt, lastUsedAt }[]; launcher: { command, args } }`, the command
   * an MCP client runs to start CoPhrase's stdio server; `revoke(id)` removes a client and ends
   * its open connection, resolving true when it was approved before. Tokens never reach the page.
   */
  mcp: {
    list: () => ipcRenderer.invoke(IPC_MCP_LIST),
    revoke: (id: string) => ipcRenderer.invoke(IPC_MCP_REVOKE, id),
  },
});
