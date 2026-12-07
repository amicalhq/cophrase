// SPDX-License-Identifier: AGPL-3.0-only

import { WorkspacesResponse, type WorkspaceSummary } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import type { ApiClient } from '../api.ts';
import { isConnectionAware } from '../connection.ts';
import { isApiClientError } from '../errors.ts';
import { workspaceApi, type WorkspaceApiClient } from './workspace-api.ts';

/** One workspace's stores, as the set holds them. */
export interface WorkspaceEntry<S> {
  readonly organizationId: Id<'org'>;
  /** The workspace as `GET /v1/workspaces` lists it; null for a server without workspaces. */
  readonly summary: WorkspaceSummary | null;
  readonly home: boolean;
  /** Acts in this workspace (header, `?workspace=` blob URLs, this workspace's events). */
  readonly api: WorkspaceApiClient;
  readonly stores: S;
}

export interface WorkspaceStoreContext {
  organizationId: Id<'org'>;
  summary: WorkspaceSummary | null;
  home: boolean;
  api: WorkspaceApiClient;
}

export interface WorkspaceSetConfig<S> {
  /** The shared client (one transport and event stream for every workspace). */
  api: ApiClient;
  /** Makes a workspace's stores (collections, thread windows, ...) on its own `api`. */
  create(context: WorkspaceStoreContext): S;
  /** Stops a workspace's stores and drops their data (it was removed, or the set disposed). */
  dispose?(stores: S, entry: WorkspaceEntry<S>): void;
  /**
   * The caller's workspaces. Default: `GET /v1/workspaces`, or null when the server has none
   * (`not_found`: a `single`-mode server).
   */
  loadWorkspaces?: () => Promise<WorkspacesResponse | null>;
  /**
   * Without a workspace list: the one workspace's id (default: `GET /v1/session`'s organization).
   * Its client sends no workspace header and sees every event.
   */
  singleWorkspaceId?: () => Promise<Id<'org'>>;
  /** Which listed workspaces get stores. Default: every one that isn't suspended. */
  include?: (summary: WorkspaceSummary) => boolean;
  /**
   * Routes `ai_chat` events to this user (see `WorkspaceApiOptions.userId`). Without it each
   * run goes to the workspace that runs it.
   */
  userId?: string;
  /**
   * Retries of a background re-read of the list (after an event, a reconnect or focus) that
   * failed: `baseMs` doubling up to `maxMs`, at most `attempts` times; the next event, reconnect
   * or focus tries again. Default 1 s, 30 s, 6.
   */
  retry?: { baseMs?: number; maxMs?: number; attempts?: number };
  /**
   * Calls `listener` when the app regains focus; returns a stop function. The list is re-read
   * then (membership may have changed while the app was in the background). Default: the
   * window's `focus` event where there is a window; null turns it off.
   */
  onFocus?: ((listener: () => void) => () => void) | null;
}

/** Rows of one workspace's store, tagged with their workspace. */
export type InWorkspace<T> = T & { organizationId: Id<'org'> };

/**
 * Every workspace's stores, one set per workspace. Created from the workspace list, opened on
 * `workspace_added` and closed on `workspace_removed`; a `capabilities` event re-reads the list
 * (a workspace suspended or restored). Screens read the union, each row tagged with its workspace.
 */
export interface WorkspaceSet<S> {
  /** Reads the workspace list, creates the stores and follows membership events. */
  start(): Promise<void>;
  /** Workspaces with stores, in list order (the home first, then by name). */
  entries(): readonly WorkspaceEntry<S>[];
  get(organizationId: string): WorkspaceEntry<S> | undefined;
  home(): WorkspaceEntry<S> | undefined;
  /** Every listed workspace, those without stores (suspended) included. Empty without a list. */
  workspaces(): readonly WorkspaceSummary[];
  /** One workspace with stores: lists and counts need no fan-out or merge. */
  single(): boolean;
  /** Bumps whenever workspaces or their summaries change; for `useSyncExternalStore`. */
  version(): number;
  subscribe(listener: () => void): () => void;
  /**
   * Every workspace's rows, each tagged with its `organizationId`. Returns the same array while
   * the set's `version()` and every workspace's selected iterable (by reference) are unchanged,
   * so a stable `select` suits `useSyncExternalStore`.
   */
  union<T extends object>(
    select: (stores: S, entry: WorkspaceEntry<S>) => Iterable<T>,
  ): InWorkspace<T>[];
  /** A number summed over every workspace (unread badges, counts). */
  sum(select: (stores: S, entry: WorkspaceEntry<S>) => number): number;
  /**
   * Re-reads the workspace list, opening and closing stores to match. Also runs on membership
   * and capability events, when the event stream reconnects and when the app regains focus.
   */
  refresh(): Promise<void>;
  dispose(): void;
}

function defaultInclude(summary: WorkspaceSummary): boolean {
  return summary.access.state !== 'suspended';
}

function windowFocus(listener: () => void): () => void {
  const target = (globalThis as { window?: Partial<EventTarget> }).window;
  if (typeof target?.addEventListener !== 'function') return () => {};
  target.addEventListener('focus', listener);
  return () => target.removeEventListener?.('focus', listener);
}

const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

const sameSummary = (a: WorkspaceSummary | null, b: WorkspaceSummary | null) =>
  a === b || JSON.stringify(a) === JSON.stringify(b);

export function createWorkspaceSet<S>(config: WorkspaceSetConfig<S>): WorkspaceSet<S> {
  const { api } = config;
  const include = config.include ?? defaultInclude;
  const retryBaseMs = config.retry?.baseMs ?? 1000;
  const retryMaxMs = config.retry?.maxMs ?? 30_000;
  const retryAttempts = config.retry?.attempts ?? 6;
  const entries = new Map<Id<'org'>, WorkspaceEntry<S>>();
  let order: Id<'org'>[] = [];
  let listed: WorkspaceSummary[] = [];
  let version = 0;
  let disposed = false;
  let started: Promise<void> | undefined;
  let stops: (() => void)[] = [];
  let refreshing: Promise<void> | undefined;
  let refreshAgain = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryAttempt = 0;
  /** Bumps on every `workspace_removed`; a list read is judged against it. */
  let epoch = 0;
  /**
   * Workspaces removed by an event, until a list read after the event confirms: a list read
   * before it (still in flight) must not bring them back.
   */
  const removed = new Map<Id<'org'>, number>();
  const listeners = new Set<() => void>();
  const unionMemo = new WeakMap<
    object,
    { version: number; inputs: unknown[]; out: InWorkspace<object>[] }
  >();

  const loadWorkspaces =
    config.loadWorkspaces ??
    (async () => {
      try {
        return await api.request(WorkspacesResponse, 'GET', '/v1/workspaces');
      } catch (error) {
        if (isApiClientError(error, 'not_found')) return null;
        throw error;
      }
    });
  const singleWorkspaceId =
    config.singleWorkspaceId ?? (async () => (await api.session.get()).organization.id);

  function emit() {
    version++;
    for (const listener of [...listeners]) listener();
  }

  /** Opens a workspace's stores; a `create` that throws leaves it closed and rethrows. */
  function open(organizationId: Id<'org'>, summary: WorkspaceSummary | null, home: boolean) {
    const scoped = workspaceApi(api, summary === null ? null : organizationId, {
      home,
      ...(config.userId !== undefined ? { userId: config.userId } : {}),
    });
    const stores = config.create({ organizationId, summary, home, api: scoped });
    const entry: WorkspaceEntry<S> = { organizationId, summary, home, api: scoped, stores };
    entries.set(organizationId, entry);
  }

  /** Closes a workspace's stores; it leaves the set even when `dispose` throws (rethrown). */
  function close(organizationId: Id<'org'>) {
    const entry = entries.get(organizationId);
    if (!entry) return;
    entries.delete(organizationId);
    config.dispose?.(entry.stores, entry);
  }

  /** Drops workspaces removed after `startedAt` (when the list was asked for) from a list. */
  function withoutRemoved(response: WorkspacesResponse, startedAt: number): WorkspacesResponse {
    if (removed.size === 0) return response;
    const hidden = new Set<string>();
    for (const [id, mark] of removed) {
      if (mark > startedAt) hidden.add(id);
      else removed.delete(id); // Read after the event: the list is the truth.
    }
    if (hidden.size === 0) return response;
    return {
      ...response,
      workspaces: response.workspaces.filter((w) => !hidden.has(w.organization.id)),
    };
  }

  /**
   * Makes the stores match a workspace list (null: a server without workspaces). A workspace
   * whose stores fail to open or close is skipped and the first error rethrown after the rest
   * are applied, so a retry opens what is missing.
   */
  async function apply(raw: WorkspacesResponse | null, startedAt: number) {
    if (disposed) return;
    let failure: Error | undefined;
    const attempt = (run: () => void) => {
      try {
        run();
        return true;
      } catch (error) {
        failure ??= asError(error);
        return false;
      }
    };
    let changed = false;
    if (raw === null) {
      const only = entries.size === 1 ? [...entries.values()][0]! : undefined;
      if (!only || only.summary !== null) {
        const id = await singleWorkspaceId();
        if (disposed) return;
        for (const organizationId of [...entries.keys()]) attempt(() => close(organizationId));
        attempt(() => open(id, null, true));
        order = [id];
        changed = true;
      }
      if (listed.length > 0) {
        listed = [];
        changed = true;
      }
    } else {
      const response = withoutRemoved(raw, startedAt);
      const wanted = response.workspaces.filter(include);
      const keep = new Set(wanted.map((w) => w.organization.id));
      for (const organizationId of [...entries.keys()]) {
        const entry = entries.get(organizationId)!;
        if (!keep.has(organizationId) || entry.summary === null) {
          attempt(() => close(organizationId));
          changed = true;
        }
      }
      for (const summary of wanted) {
        const id = summary.organization.id;
        const current = entries.get(id);
        if (!current) {
          if (attempt(() => open(id, summary, summary.home))) changed = true;
        } else if (current.home !== summary.home) {
          // A home handed over: its event routing changes, so its stores start over.
          attempt(() => close(id));
          attempt(() => open(id, summary, summary.home));
          changed = true;
        } else if (!sameSummary(current.summary, summary)) {
          entries.set(id, { ...current, summary });
          changed = true;
        }
      }
      const nextOrder = wanted.map((w) => w.organization.id);
      if (nextOrder.join() !== order.join()) changed = true;
      order = nextOrder;
      if (!changed && JSON.stringify(listed) !== JSON.stringify(response.workspaces))
        changed = true;
      listed = response.workspaces;
    }
    if (changed) emit();
    if (failure !== undefined) throw failure;
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (refreshing) {
      refreshAgain = true;
      return refreshing;
    }
    refreshing = (async () => {
      try {
        do {
          refreshAgain = false;
          const startedAt = epoch;
          const response = await loadWorkspaces();
          await apply(response, startedAt);
        } while (refreshAgain && !disposed);
        retryAttempt = 0;
      } finally {
        refreshing = undefined;
      }
    })();
    return refreshing;
  }

  /** A refresh nobody awaits: a failure retries with bounded backoff. */
  function refreshSoon() {
    if (disposed) return;
    refresh().catch(() => {
      if (disposed || retryTimer) return;
      if (retryAttempt >= retryAttempts) {
        // Give up until the next event, reconnect or focus.
        retryAttempt = 0;
        return;
      }
      const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** retryAttempt++);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        refreshSoon();
      }, delay);
    });
  }

  function follow() {
    const transport = api.transport;
    stops.push(
      transport.subscribe((event) => {
        if (disposed) return;
        if (event.type === 'workspace_removed') {
          const id = event.organizationId;
          removed.set(id, ++epoch);
          // Drop at once (the stream no longer carries its events), then confirm with the list.
          const had = entries.has(id) || listed.some((w) => w.organization.id === id);
          try {
            close(id);
          } finally {
            order = order.filter((o) => o !== id);
            listed = listed.filter((w) => w.organization.id !== id);
            if (had) emit();
            refreshSoon();
          }
          return;
        }
        if (event.type === 'workspace_added') {
          if (!entries.has(event.organizationId)) refreshSoon();
          return;
        }
        // Access or limit changes reach clients as capability events; a name, icon or member
        // count as `workspace_changed`.
        if (
          (event.type === 'capabilities' || event.type === 'workspace_changed') &&
          listed.length > 0
        )
          refreshSoon();
      }),
    );
    // Membership events sent while the stream was down are lost: re-read on reconnect.
    if (isConnectionAware(transport))
      stops.push(
        transport.onConnection((state) => {
          if (state === 'open') refreshSoon();
        }),
      );
    const onFocus = config.onFocus === undefined ? windowFocus : config.onFocus;
    if (onFocus) stops.push(onFocus(() => refreshSoon()));
  }

  function unfollow() {
    const current = stops;
    stops = [];
    for (const stop of current) stop();
  }

  function listedEntries(): WorkspaceEntry<S>[] {
    return order.map((id) => entries.get(id)).filter((e): e is WorkspaceEntry<S> => !!e);
  }

  function union<T extends object>(
    select: (stores: S, entry: WorkspaceEntry<S>) => Iterable<T>,
  ): InWorkspace<T>[] {
    const list = listedEntries();
    const inputs = list.map((entry) => select(entry.stores, entry));
    const cached = unionMemo.get(select);
    if (
      cached &&
      cached.version === version &&
      cached.inputs.length === inputs.length &&
      cached.inputs.every((input, i) => input === inputs[i])
    )
      return cached.out as InWorkspace<T>[];
    const out: InWorkspace<T>[] = [];
    list.forEach((entry, i) => {
      for (const row of inputs[i]!) out.push({ ...row, organizationId: entry.organizationId });
    });
    unionMemo.set(select, { version, inputs, out });
    return out;
  }

  return {
    start() {
      if (disposed) return Promise.resolve();
      started ??= (async () => {
        follow();
        await refresh();
      })().catch((error: unknown) => {
        // A failed start can be retried: it subscribes and reads the list again.
        started = undefined;
        unfollow();
        throw error;
      });
      return started;
    },
    entries: listedEntries,
    get(organizationId) {
      return entries.get(organizationId as Id<'org'>);
    },
    home() {
      for (const entry of entries.values()) if (entry.home) return entry;
      return undefined;
    },
    workspaces() {
      return listed;
    },
    single() {
      return entries.size === 1;
    },
    version() {
      return version;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    union,
    sum(select) {
      let total = 0;
      for (const entry of listedEntries()) total += select(entry.stores, entry);
      return total;
    },
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      let failure: Error | undefined;
      try {
        unfollow();
      } catch (error) {
        failure = asError(error);
      }
      for (const organizationId of [...entries.keys()]) {
        try {
          close(organizationId);
        } catch (error) {
          failure ??= asError(error);
        }
      }
      order = [];
      listed = [];
      removed.clear();
      listeners.clear();
      if (failure !== undefined) throw failure;
    },
  };
}
