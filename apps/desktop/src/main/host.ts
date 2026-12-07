// SPDX-License-Identifier: AGPL-3.0-only

// The embedding API of the desktop shell: the options of `startDesktop`, and the host the app
// lends them in return. An app that embeds this shell can supply a backend provider (what answers
// the windows at start, and switching to another backend while the app runs) and named calls a
// page makes; the host gives both the app's pieces they need (the data hold, the built-in server,
// notifications, the system browser, the quit prompt, and test hooks under end-to-end tests).
// The desktop app itself (main.ts) passes no options: the built-in server answers the windows
// (main/backend.ts), and no extra calls exist.
import type { Backend, LinkRequest, LinkResult } from './backend.ts';
import type { DesktopCall } from './calls.ts';
import type { DataHold } from './data-hold.ts';
import type { PendingWorkSource } from './quit-guard.ts';
import type { SecretStorageStatus } from './secrets-bridge.ts';

export interface DesktopOptions {
  /**
   * Decides what answers the windows at start. Default: the built-in server, which the app does
   * not start while the data folder is held (`DesktopHost.dataHold`).
   */
  backend?: BackendProvider;
  /**
   * Calls a page can make by name through `window.cophraseDesktop.call(name, payload)`, built
   * once the host is ready and registered before the first window opens. Default: none, and the
   * app refuses every name.
   */
  calls?: (host: DesktopHost) => Readonly<Record<string, DesktopCall>>;
}

/**
 * Start the built-in server. `paused`: with its background work paused, as the `pause` control
 * does, for maintenance on the data that must finish before background work runs again (a
 * consistent copy of the data folder, for example); the `resume` control ends it.
 */
export interface BuiltInStart {
  builtIn: { paused?: boolean };
}

export interface BackendProvider {
  /**
   * Runs once, after the secret storage is probed and before any window opens. Returns the
   * backend to start on, or `{ builtIn }` to start on the built-in server. The app does not
   * check the data hold (`DesktopHost.dataHold`) when a provider is given: the provider handles
   * its own.
   */
  start(host: DesktopHost): Promise<Backend | BuiltInStart>;
  /** Runs when the app quits, before the current backend stops. */
  stop?(): Promise<void>;
}

/** A started built-in server: its own process, and the backend that answers through it. */
export interface BuiltInServer {
  /** The backend for this server (main's own connection to it included). */
  readonly backend: Backend;
  /** Settles once the server answers; rejects when it could not start. */
  readonly ready: Promise<void>;
}

/** A test hook: reached through the main-process inspector under end-to-end tests only. */
export type TestHook = (...args: never[]) => unknown;

/** What the app lends a backend provider and the calls. */
export interface DesktopHost {
  /** End-to-end test mode: no native dialog or system browser may open; record instead. */
  readonly testMode: boolean;
  readonly paths: { readonly userData: string };
  /** Whether the OS keychain can protect secrets (probed once at start). */
  readonly secrets: SecretStorageStatus;
  /**
   * The data folder's hold (main/data-hold.ts): any tool that rewrites the data folder sets it
   * first, so the app does not start on half-written data, and clears it when done. While it is
   * set, the app without a backend provider does not start.
   */
  dataHold: {
    set(reason: string): Promise<void>;
    clear(): Promise<void>;
    /** The hold, or null; a marker that can't be read counts as held. */
    current(): DataHold | null;
  };
  /** The backend answering the windows now (undefined while switching). */
  current(): Backend | undefined;
  /**
   * Stops the current backend and makes `next()` current; every window reloads onto it.
   * `between` runs with no backend running. Nothing starts when the app quits meanwhile.
   */
  switchTo(next: () => Backend, between?: () => Promise<void>): Promise<void>;
  /** The built-in server. */
  builtIn: {
    /**
     * Starts one in its own process; it answers no window until it is adopted. `paused`: with
     * its background work paused (`BuiltInStart`).
     */
    launch(options?: { paused?: boolean }): BuiltInServer;
    /** Makes `server` the app's built-in server and returns its backend (for `switchTo`). */
    adopt(server: BuiltInServer): Backend;
    /** The adopted built-in server while its backend is current, else undefined. */
    current(): BuiltInServer | undefined;
    /**
     * Sends one of the server process's named controls: the built-in `pause`, `resume` and
     * `status` (background work), or one `UtilityOptions.controls` adds.
     */
    control(server: BuiltInServer, name: string, payload?: unknown): Promise<unknown>;
    /** Links a mailbox through the adopted built-in server with the desktop sign-in. */
    link(request: LinkRequest): Promise<LinkResult>;
  };
  /** Sends a named event to every window (`window.cophraseDesktop.on(name, listener)`). */
  notify(name: string, payload: unknown): void;
  /**
   * Opens `url` in the system browser (recorded instead under test). `authorize`: only a known
   * mail provider's consent page may open (the promise rejects for another URL).
   */
  openExternal(url: string, options?: { authorize?: boolean }): Promise<void>;
  /** Work the quit prompt asks about before the app closes; returns what removes it. */
  registerPendingWork(source: PendingWorkSource): () => void;
  /** Whether the app is quitting. */
  quitting(): boolean;
  /** Present under end-to-end tests: adds hooks to the test object (`__cophraseTest`). */
  testHooks?: { register(hooks: Readonly<Record<string, TestHook>>): void };
}
