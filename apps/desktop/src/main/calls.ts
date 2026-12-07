// SPDX-License-Identifier: AGPL-3.0-only

// Named calls a page makes through `window.cophraseDesktop.call(name, payload)`, on one channel
// (`IPC_CALL`). An app that embeds the shell adds them (`DesktopOptions.calls`); the desktop app
// adds none. The app checks the sender like every other channel and refuses names it does not
// know.
import type { BrowserWindow, WebContents } from 'electron';

/** Who made a call: the page's contents and its window (null when it has none). */
export interface CallContext {
  sender: WebContents;
  window: BrowserWindow | null;
}

/** Answers one named call; what it returns (or resolves with) goes back to the page. */
export type DesktopCall = (payload: unknown, context: CallContext) => unknown;

/** The part of an `ipcMain.handle` event a call needs. */
export interface CallEvent {
  sender: WebContents;
  senderFrame: Electron.WebFrameMain | null;
}

export interface CallDispatcherOptions {
  calls: Readonly<Record<string, DesktopCall>>;
  /** Whether the event comes from the app's own page (`isAppSender`). */
  allowed: (event: CallEvent) => boolean;
  windowOf: (sender: WebContents) => BrowserWindow | null;
}

/** The `IPC_CALL` handler: checks the sender, then runs the call `name` names. */
export function callDispatcher(
  options: CallDispatcherOptions,
): (event: CallEvent, name: unknown, payload: unknown) => Promise<unknown> {
  return (event, name, payload) => {
    if (!options.allowed(event)) return Promise.reject(new Error('Not allowed'));
    if (typeof name !== 'string' || !Object.hasOwn(options.calls, name)) {
      return Promise.reject(new Error('Unknown call'));
    }
    const call = options.calls[name]!;
    const context = { sender: event.sender, window: options.windowOf(event.sender) };
    return Promise.resolve().then(() => call(payload, context));
  };
}
