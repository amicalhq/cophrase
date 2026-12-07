// SPDX-License-Identifier: AGPL-3.0-only

// Every workspace of the person at once (several workspaces per server, no switcher): one set of
// stores per workspace, each acting in its workspace through its own `workspaceApi` (the
// workspace header, `?workspace=` on blob URLs, only that workspace's events) over the page's
// one connection. Screens read the union.
//
// The app runs in one of two modes, decided once at start:
//
// - `single`: the server has no workspaces, or the person is in one. Stores act as they always
//   did, over the shared client with no header: no headings, no fan-out.
// - `multi`: the person is in two or more workspaces. The mail store merges every workspace's
//   (see `mail/store.ts`), and the sidebar and settings group by workspace.
//
// A workspace added later joins the set; going from one workspace to two reloads the page into
// `multi` (every store and screen was built for one). Falling back to one keeps `multi`.
import {
  createWorkspaceSet,
  workspaceApi,
  type ApiClient,
  type WorkspaceApiClient,
  type WorkspaceEntry,
  type WorkspaceSet,
} from '@cophrase/client';
import { CAPABILITY_KEYS, type WorkspaceSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { useSyncExternalStore } from 'react';
import { serverConnection } from '../api.ts';

/**
 * One workspace's stores, made on first use: `get(key, make)` returns the same store for a key
 * until the workspace leaves the set, when every store's `dispose` runs.
 */
export class WorkspaceStores {
  readonly organizationId: Id<'org'>;
  readonly home: boolean;
  /** Acts in this workspace (header, `?workspace=` blob URLs, this workspace's events). */
  readonly api: WorkspaceApiClient;
  readonly #stores = new Map<string, { value: unknown; dispose?: (() => void) | undefined }>();
  #disposed = false;

  constructor(context: { organizationId: Id<'org'>; home: boolean; api: WorkspaceApiClient }) {
    this.organizationId = context.organizationId;
    this.home = context.home;
    this.api = context.api;
  }

  get<T>(key: string, make: () => T, dispose?: (value: T) => void): T {
    const found = this.#stores.get(key);
    if (found) return found.value as T;
    if (this.#disposed) throw new Error(`Workspace ${this.organizationId} is closed`);
    const value = make();
    this.#stores.set(key, { value, dispose: dispose ? () => dispose(value) : undefined });
    return value;
  }

  /** A store made already, without making it. */
  peek<T>(key: string): T | undefined {
    return this.#stores.get(key)?.value as T | undefined;
  }

  dispose(): void {
    this.#disposed = true;
    const stores = [...this.#stores.values()];
    this.#stores.clear();
    for (const store of stores) {
      try {
        store.dispose?.();
      } catch {
        // A store that fails to stop must not keep the others running.
      }
    }
  }
}

export type AppWorkspaceEntry = WorkspaceEntry<WorkspaceStores>;
export type WorkspaceMode = 'pending' | 'single' | 'multi';

let set: WorkspaceSet<WorkspaceStores> | undefined;
let mode: WorkspaceMode = 'pending';
let starting: Promise<WorkspaceMode> | undefined;
/**
 * `single` was chosen because the list (or the server) couldn't be read, not because the person
 * is in one workspace: the list is asked again, and the page reloads once it shows several.
 */
let provisional = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryAttempt = 0;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const modeListeners = new Set<() => void>();
/** Runs when a workspace store set is made, so modules can wire per-workspace watchers. */
const openHooks = new Set<(entry: WorkspaceStores) => void>();

function setMode(next: WorkspaceMode) {
  if (next === mode) return;
  mode = next;
  // Visible to tests and devtools (e2e waits for the decided mode before changing workspaces).
  globalThis.document?.documentElement.setAttribute('data-workspace-mode', next);
  for (const listener of [...modeListeners]) listener();
}

/** The person's workspaces and their stores (created on first use, started by `startWorkspaces`). */
export function workspaceSet(): WorkspaceSet<WorkspaceStores> {
  set ??= createWorkspaceSet<WorkspaceStores>({
    api: serverConnection().api,
    create: (context) => {
      const stores = new WorkspaceStores(context);
      for (const hook of openHooks) hook(stores);
      return stores;
    },
    dispose: (stores) => stores.dispose(),
    ...(currentUserId ? { userId: currentUserId } : {}),
  });
  return set;
}

let currentUserId: string | undefined;

/** Calls `hook` for every workspace whose stores open from now on (and those open already). */
export function onWorkspaceOpen(hook: (stores: WorkspaceStores) => void): () => void {
  openHooks.add(hook);
  if (set) for (const entry of set.entries()) hook(entry.stores);
  return () => openHooks.delete(hook);
}

export function workspaceMode(): WorkspaceMode {
  return mode;
}

/** Whether the app shows several workspaces (merged lists, sections, per-workspace settings). */
export function isMultiWorkspace(): boolean {
  return mode === 'multi';
}

/**
 * Reads the person's workspaces once and decides the mode. Without the `workspaces` capability
 * (one workspace per server) nothing is asked: the app stays as it was.
 *
 * A failed read (offline, a transient error) runs as one workspace meanwhile and keeps asking with
 * backoff; once the list reads and shows two or more workspaces the page reloads into `multi`.
 * The same holds when the server was unreachable at start (`unreachable`): a later call with the
 * capability known asks then.
 */
export function startWorkspaces(options: {
  capability: boolean;
  userId: string;
  /** The server couldn't be reached: run as one workspace until it can. */
  unreachable?: boolean;
}): Promise<WorkspaceMode> {
  if (mode !== 'pending' && !provisional) return Promise.resolve(mode);
  if (options.unreachable) {
    if (mode === 'pending') {
      provisional = true;
      setMode('single');
    }
    return Promise.resolve(mode);
  }
  if (!options.capability) {
    provisional = false;
    setMode('single');
    return Promise.resolve(mode);
  }
  currentUserId = options.userId;
  starting ??= (async () => {
    const workspaces = workspaceSet();
    try {
      await workspaces.start();
    } catch {
      // The list can't be read (offline): run as one workspace meanwhile, and ask again.
      starting = undefined;
      if (mode === 'pending') {
        provisional = true;
        setMode('single');
      }
      scheduleRetry(options);
      return mode;
    }
    retryAttempt = 0;
    // Listed workspaces, suspended ones included: a suspended workspace has no stores, but its
    // person needs multi mode to reach its page (and what an extension shows there).
    const several = workspaces.workspaces().length > 1;
    if (provisional) {
      // The page already runs as one workspace: start over only if it should show several.
      provisional = false;
      if (several) globalThis.location?.reload();
      else watchForSecond(workspaces);
      return mode;
    }
    const decided = several ? 'multi' : 'single';
    setMode(decided);
    if (decided === 'single') watchForSecond(workspaces);
    return mode;
  })();
  return starting;
}

function scheduleRetry(options: { capability: boolean; userId: string }) {
  if (retryTimer) return;
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** retryAttempt++);
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void startWorkspaces(options);
  }, delay);
}

/** The person joins a second workspace: start over with every workspace shown. */
function watchForSecond(workspaces: WorkspaceSet<WorkspaceStores>) {
  const stop = workspaces.subscribe(() => {
    if (workspaces.workspaces().length < 2) return;
    stop();
    globalThis.location?.reload();
  });
}

export function useWorkspaceMode(): WorkspaceMode {
  return useSyncExternalStore(
    (listener) => {
      modeListeners.add(listener);
      return () => modeListeners.delete(listener);
    },
    () => mode,
  );
}

const noop = () => () => {};

/** The set's version (bumps as workspaces come, go or change); for re-rendering. */
export function useWorkspaceVersion(): number {
  const current = mode === 'multi' ? workspaceSet() : undefined;
  return useSyncExternalStore(
    current ? (listener) => current.subscribe(listener) : noop,
    () => current?.version() ?? 0,
  );
}

/** Workspaces with stores, the home first (empty unless `multi`). */
export function useWorkspaceEntries(): readonly AppWorkspaceEntry[] {
  useWorkspaceVersion();
  return mode === 'multi' ? workspaceSet().entries() : [];
}

/** Every listed workspace, suspended ones included (empty unless `multi`). */
export function useWorkspaceSummaries(): readonly WorkspaceSummary[] {
  useWorkspaceVersion();
  return mode === 'multi' ? workspaceSet().workspaces() : [];
}

/** A workspace's entry (multi mode), or undefined. */
export function workspaceEntry(organizationId: string | undefined): AppWorkspaceEntry | undefined {
  if (mode !== 'multi' || !organizationId) return undefined;
  return workspaceSet().get(organizationId);
}

/** Clients of listed workspaces that have no stores (suspended ones), made on first use. */
const storeless = new Map<string, WorkspaceApiClient>();

/**
 * The client acting in a workspace: its `workspaceApi` in multi mode (stores or not: a suspended
 * workspace still answers the routes it allows), else the shared client (one workspace: no header,
 * as before). Never the shared client for a named workspace in multi mode: without a header the
 * server acts in the home.
 */
export function apiFor(organizationId: string | undefined | null): ApiClient {
  if (mode !== 'multi' || !organizationId) return serverConnection().api;
  const entry = workspaceSet().get(organizationId);
  if (entry) return entry.api;
  let api = storeless.get(organizationId);
  if (!api) {
    const summary = workspaceSet()
      .workspaces()
      .find((w) => w.organization.id === organizationId);
    api = workspaceApi(serverConnection().api, organizationId as Id<'org'>, {
      home: summary?.home ?? false,
      ...(currentUserId ? { userId: currentUserId } : {}),
    });
    storeless.set(organizationId, api);
    // Bounded: only listed workspaces are kept.
    if (storeless.size > 64) storeless.delete(storeless.keys().next().value!);
  }
  return api;
}

/** The home's client (UI settings and views live there); the shared client in single mode. */
export function homeApi() {
  return (mode === 'multi' ? workspaceSet().home()?.api : undefined) ?? serverConnection().api;
}

export const WORKSPACES_CAPABILITY = CAPABILITY_KEYS.workspaces;
