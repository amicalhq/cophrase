// SPDX-License-Identifier: AGPL-3.0-only

// Mail across every workspace of the person (multi mode). Each workspace syncs its own
// collections through its own client; screens read their union (rows tagged with
// `organizationId`). Lists go to each workspace with included mailboxes as one leg and are
// merged by sort key (`createMergedThreadLists`), live through every workspace's change feed
// (`createMergedFeed`). Triage commands go to the workspace that owns each thread, and reads,
// searches and blob URLs are routed the same way. Views and UI settings live in the home.
import {
  SystemLabels,
  buildLegs,
  createLabelCollection,
  createMailApi,
  createMailboxCollection,
  createMailboxPreferenceCollection,
  createMergedFeed,
  createMergedSearch,
  createMergedThreadLists,
  createNotificationsCollection,
  createThreadStateCollection,
  createThreadWindows,
  createTriage,
  createTriageOutbox,
  createViewCollection,
  invalidateOnWorkspaceChange,
  isApiClientError,
  ApiClientError,
  type ApiClient,
  mailboxScopes,
  mergeLabels,
  ownUserScopes,
  userScopes,
  type LabelCollection,
  type LegInput,
  type MailApi,
  type MailboxCollection,
  type MailboxPreferenceCollection,
  type MergeLeg,
  type MergeLegApi,
  type MergedSearch,
  type NotificationsCollection,
  type SearchParams,
  type SyncedCollection,
  type ThreadListSource,
  type ThreadStateCollection,
  type ThreadWindows,
  type UserSettingsStore,
  type ViewCollection,
  type ViewContext,
} from '@cophrase/client';
import { checkpoint, filterView, parseFilterView } from '@cophrase/contracts';
import type { Id } from '@cophrase/ids';
import { serverConnection } from '../api.ts';
import { settingsStore } from '../settings.ts';
import {
  WorkspaceRegistry,
  createCommandRouter,
  fallbackThreadOwner,
} from '../workspace/routing.ts';
import { workspaceSet, type AppWorkspaceEntry, type WorkspaceStores } from '../workspace/set.ts';
import { createUnionCollection } from '../workspace/union-collection.ts';
import { blobImageSources, unifiedIds, watchWriteFailures, type MailStore } from './store.ts';
import { onDuplicateInputsChange, setMailViewer } from './duplicates.ts';

/** One workspace's own mail collections. */
export interface WorkspaceMail {
  organizationId: Id<'org'>;
  mailboxes: MailboxCollection;
  labels: LabelCollection;
  preferences: MailboxPreferenceCollection;
  /** Views live in the home only. */
  views: ViewCollection | undefined;
  threadStates: ThreadStateCollection;
  notifications: NotificationsCollection;
  /** The workspace's mail API (reads recorded in the registry). */
  mail: MailApi;
}

/** What the merged store adds for screens that work per workspace. */
export interface MergedMailWorkspaces {
  registry: WorkspaceRegistry;
  /** A workspace's own collections and mail API, or undefined once it left the set. */
  mail(organizationId: string): WorkspaceMail | undefined;
  /** The workspace owning a mailbox. */
  ofMailbox(mailboxId: string | null | undefined): Id<'org'> | undefined;
  /** The workspace owning a thread (as last listed or read). */
  ofThread(threadId: string): Id<'org'> | undefined;
}

let registry: WorkspaceRegistry | undefined;

function recordingMailApi(organizationId: Id<'org'>, api: MailApi): MailApi {
  // The registry is made with the merged store, after the first workspace's collections.
  const reg = {
    recordThreads: (...args: Parameters<WorkspaceRegistry['recordThreads']>) =>
      registry?.recordThreads(...args),
    recordDetail: (...args: Parameters<WorkspaceRegistry['recordDetail']>) =>
      registry?.recordDetail(...args),
  };
  return {
    ...api,
    threads: {
      ...api.threads,
      async list(source) {
        const page = await api.threads.list(source);
        reg.recordThreads(organizationId, page.threads);
        return page;
      },
      async get(threadId) {
        const detail = await api.threads.get(threadId);
        reg.recordDetail(organizationId, detail);
        return detail;
      },
    },
    async search(params) {
      const page = await api.search(params);
      reg.recordThreads(organizationId, page.threads);
      return page;
    },
  };
}

/** A workspace's mail collections, made with its stores and stopped when it leaves. */
export function workspaceMail(stores: WorkspaceStores): WorkspaceMail {
  return stores.get(
    'mail',
    (): WorkspaceMail => {
      const { api, organizationId } = stores;
      const session = () => api.session.get();
      const suffix = `:${organizationId}`;
      const mailboxes = createMailboxCollection(api, async () => mailboxScopes(await session()), {
        id: `mailbox${suffix}`,
        gcTime: 0,
      });
      const labels = createLabelCollection(api, async () => mailboxScopes(await session()), {
        id: `label${suffix}`,
        gcTime: 0,
      });
      const preferences = createMailboxPreferenceCollection(
        api,
        async () => userScopes(await session()),
        { id: `mailbox-preference${suffix}`, gcTime: 0 },
      );
      const views = stores.home
        ? createViewCollection(api, async () => userScopes(await session()), {
            id: `view${suffix}`,
            gcTime: 0,
          })
        : undefined;
      const threadStates = createThreadStateCollection(
        api,
        async () => userScopes(await session()),
        { id: `thread-state${suffix}`, gcTime: 0 },
      );
      const notifications = createNotificationsCollection(
        api,
        async () => ownUserScopes(await session()),
        { id: `triage-notifications${suffix}`, gcTime: 0 },
      );
      for (const collection of [mailboxes, labels, preferences, threadStates, notifications])
        void collection.preload();
      void views?.preload();
      return {
        organizationId,
        mailboxes,
        labels,
        preferences,
        views,
        threadStates,
        notifications,
        mail: recordingMailApi(organizationId, createMailApi(api)),
      };
    },
    (mail) => {
      for (const collection of [
        mail.mailboxes,
        mail.labels,
        mail.preferences,
        mail.views,
        mail.threadStates,
        mail.notifications,
      ])
        void collection?.cleanup();
    },
  );
}

/** A sync error of one workspace (not the server being unreachable, which is every one's). */
function workspaceFailure(error: unknown): boolean {
  return error !== undefined && !isApiClientError(error, 'network');
}

/**
 * A workspace's feed position once its mailboxes synced. Rejects when they fail first, so the
 * merged start position is asked again without that workspace instead of waiting for it.
 */
function readyOrFailed(collection: MailboxCollection): Promise<string> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const status = collection.utils.status.get();
      if (status.ready) {
        resolve(status.observedSeq);
        return true;
      }
      // Offline is the whole server's: wait. Another error is this workspace's: don't.
      if (workspaceFailure(status.lastError)) {
        reject(
          status.lastError instanceof Error
            ? status.lastError
            : new Error(String(status.lastError)),
        );
        return true;
      }
      return false;
    };
    if (check()) return;
    const unsubscribe = collection.utils.status.subscribe(() => {
      if (check()) unsubscribe();
    });
  });
}

/**
 * Included mailboxes per workspace (those in "All inboxes" and other unified lists), one per
 * account across every workspace (`unifiedIds`).
 */
function unifiedByWorkspace(
  mailboxes: MailboxCollection,
  preferences: MailboxPreferenceCollection,
): Map<Id<'org'>, Id<'mbx'>[]> {
  const out = new Map<Id<'org'>, Id<'mbx'>[]>();
  for (const id of unifiedIds({ mailboxes, preferences })) {
    const organizationId = mailboxes.state.get(id as Id<'mbx'>)?.organizationId;
    if (!organizationId) continue;
    const ids = out.get(organizationId) ?? [];
    ids.push(id as Id<'mbx'>);
    out.set(organizationId, ids);
  }
  return out;
}

export function createMergedMailStore(): MailStore {
  const set = workspaceSet();
  const { api, transport } = serverConnection();
  const entries = () => set.entries();
  const home = () => set.home() ?? entries()[0];
  const homeApi = () => home()?.api ?? api;

  const union = <T extends object, K extends string>(
    id: string,
    pick: (mail: WorkspaceMail) => SyncedCollection<T, K> | undefined,
    getKey: (row: T) => K,
  ) =>
    createUnionCollection<T, K>({
      id,
      getKey,
      sources: () =>
        entries().flatMap((entry) => {
          const collection = pick(workspaceMail(entry.stores));
          return collection ? [{ organizationId: entry.organizationId, collection }] : [];
        }),
      subscribe: (listener) => set.subscribe(listener),
    });

  const mailboxes = union(
    'mailbox:all',
    (m) => m.mailboxes,
    (row) => row.id,
  );
  const labels = union(
    'label:all',
    (m) => m.labels,
    (row) => row.id,
  );
  const preferences = union(
    'mailbox-preference:all',
    (m) => m.preferences,
    (row) => row.mailboxId,
  );
  const threadStates = union(
    'thread-state:all',
    (m) => m.threadStates,
    (row) => row.threadId,
  );
  const notifications = union(
    'triage-notifications:all',
    (m) => m.notifications,
    (row) => row.id,
  );
  const views = union(
    'view:home',
    (m) => m.views,
    (row) => row.id,
  );

  const asMailboxes = mailboxes as unknown as MailboxCollection;
  const asPreferences = preferences as unknown as MailboxPreferenceCollection;
  const asNotifications = notifications as unknown as NotificationsCollection;

  registry = new WorkspaceRegistry(
    (mailboxId) => mailboxes.state.get(mailboxId as Id<'mbx'>)?.organizationId,
  );
  const reg = registry;
  const mailOf = (organizationId: string) => {
    const entry = set.get(organizationId);
    return entry ? workspaceMail(entry.stores) : undefined;
  };

  let settings: UserSettingsStore | undefined;
  const currentCheckpoint = (): Date | null => {
    if (!settings?.isReady()) return null;
    const homeSetting = settings.get('home');
    return checkpoint(new Date(), {
      enabled: homeSetting.checkIns.enabled,
      times: homeSetting.checkIns.times,
      timeZone: homeSetting.checkIns.timeZone,
      manualCheckInAt: homeSetting.manualCheckInAt,
    });
  };

  const viewContext = (): ViewContext | undefined => {
    if (!labels.utils.status.get().ready || !mailboxes.utils.status.get().ready) return undefined;
    const readable = new Set<string>();
    for (const mailbox of mailboxes.state.values()) {
      if (mailbox.status !== 'removing') readable.add(mailbox.id);
    }
    const ready = settings?.isReady() === true;
    return {
      labels: labels.state,
      unifiedMailboxIds: unifiedIds({ mailboxes: asMailboxes, preferences: asPreferences }),
      readableMailboxIds: readable,
      ...(views.utils.status.get().ready ? { views: views.state } : {}),
      ...(ready ? { splits: settings!.get('layout').splits } : {}),
      ...(ready && threadStates.utils.status.get().ready
        ? {
            hold: {
              checkpoint: currentCheckpoint(),
              states: threadStates.state,
              preview: settings!.get('home').preview,
            },
          }
        : {}),
    };
  };

  // ---- Legs ------------------------------------------------------------------------------------

  const legMail = (entry: AppWorkspaceEntry): MergeLegApi => workspaceMail(entry.stores).mail;

  const mergedLabelOf = (labelId: string) => {
    const label = labels.state.get(labelId as Id<'lbl'>);
    if (!label) return undefined;
    if (label.source !== 'app')
      return { label, byWorkspace: new Map([[label.organizationId, label.id]]) };
    const merged = mergeLabels(labels.state.values()).find((m) =>
      m.labels.some((l) => l.id === label.id),
    );
    return {
      label,
      byWorkspace: merged?.byWorkspace ?? new Map([[label.organizationId, label.id]]),
    };
  };

  function legs(source: ThreadListSource): MergeLeg[] {
    const list = entries();
    if (source.mailboxId !== undefined) {
      const owner = reg.mailbox(source.mailboxId);
      const entry = owner ? set.get(owner) : undefined;
      return entry
        ? [
            {
              key: entry.organizationId,
              organizationId: entry.organizationId,
              mail: legMail(entry),
              source,
            },
          ]
        : [];
    }
    const unified = unifiedByWorkspace(asMailboxes, asPreferences);
    const inputs: LegInput[] = [];
    const view = source.view;
    const filter = parseFilterView(view);

    if (view.startsWith('label:') || filter?.base.startsWith('label:')) {
      const labelId = (filter ? filter.base : view).slice('label:'.length);
      const merged = mergedLabelOf(labelId);
      if (!merged) return [];
      for (const entry of list) {
        const own = merged.byWorkspace.get(entry.organizationId);
        if (!own) continue;
        const legView = filter
          ? filterView({ ...filter, base: `label:${own}` })
          : (`label:${own}` as const);
        inputs.push({
          organizationId: entry.organizationId,
          mail: legMail(entry),
          source: { view: legView },
          mailboxIds: unified.get(entry.organizationId) ?? [],
        });
      }
      return buildLegs(inputs);
    }

    if (view.startsWith('view:') || view.startsWith('split:')) {
      const saved = views.state.get(view.slice(view.indexOf(':') + 1) as Id<'vw'>);
      if (!saved) return [];
      const split = view.startsWith('split:');
      for (const entry of list) {
        const all = unified.get(entry.organizationId) ?? [];
        // null: every included mailbox; [] none; else the listed ones in this workspace.
        const named =
          saved.mailboxIds == null
            ? all
            : saved.mailboxIds.filter((id) => reg.mailbox(id) === entry.organizationId);
        if (saved.mailboxIds != null && named.length === 0) continue;
        inputs.push({
          organizationId: entry.organizationId,
          mail: legMail(entry),
          // The home has the view itself; the others get its query inline.
          source: entry.home ? { view } : { view: split ? 'inbox' : 'all', query: saved.query },
          mailboxIds: named,
        });
      }
      return buildLegs(inputs);
    }

    for (const entry of list) {
      inputs.push({
        organizationId: entry.organizationId,
        mail: legMail(entry),
        source: { view },
        mailboxIds: unified.get(entry.organizationId) ?? [],
      });
    }
    return buildLegs(inputs);
  }

  const merged = createMergedThreadLists({
    legs,
    lookup: (threadId) => late.threads?.get(threadId),
    subscribe: (listener) => transport.subscribe(listener),
    onLegFailure: () => void set.refresh().catch(() => {}),
    generation: () => set.version(),
  });

  // ---- Search ----------------------------------------------------------------------------------

  const searches = new Map<string, MergedSearch>();
  function searchFor(params: SearchParams): MergedSearch {
    const key = JSON.stringify([
      params.mailboxId ?? null,
      params.mailboxIds ?? null,
      params.query ?? null,
    ]);
    let search = searches.get(key);
    if (!search) {
      search = createMergedSearch({
        legs: () => {
          const list = entries();
          if (params.mailboxId) {
            const owner = reg.mailbox(params.mailboxId);
            const entry = owner ? set.get(owner) : undefined;
            return entry
              ? [
                  {
                    key: entry.organizationId,
                    organizationId: entry.organizationId,
                    mail: legMail(entry),
                    scope: {
                      mailboxId: params.mailboxId,
                      ...(params.query ? { query: params.query } : {}),
                    },
                  },
                ]
              : [];
          }
          return list.flatMap((entry) => {
            const own = params.mailboxIds?.filter((id) => reg.mailbox(id) === entry.organizationId);
            if (own && own.length === 0) return [];
            return [
              {
                key: entry.organizationId,
                organizationId: entry.organizationId,
                mail: legMail(entry),
                scope: {
                  ...(own ? { mailboxIds: own } : {}),
                  ...(params.query ? { query: params.query } : {}),
                },
              },
            ];
          });
        },
        onLegFailure: () => void set.refresh().catch(() => {}),
        generation: () => set.version(),
      });
      searches.set(key, search);
    }
    return search;
  }

  // ---- Reads routed by owner -------------------------------------------------------------------

  /** Asks the owner when known, else each workspace in turn until one has it. */
  async function routed<T>(
    owner: Id<'org'> | undefined,
    read: (mail: MailApi) => Promise<T>,
  ): Promise<T> {
    const list = entries();
    const first = owner ? list.find((entry) => entry.organizationId === owner) : undefined;
    const order = first ? [first, ...list.filter((e) => e !== first)] : list;
    let lastError: unknown;
    for (const entry of order) {
      try {
        return await read(workspaceMail(entry.stores).mail);
      } catch (error) {
        lastError = error;
        if (!isApiClientError(error, 'not_found') && !isApiClientError(error, 'forbidden'))
          throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('No workspace has it');
  }

  const homeMail = createMailApi(homeApi());
  const mail: MailApi = {
    threads: {
      list: (source) => merged.threads.list(source),
      count: (source) => merged.threads.count(source),
      rank: (source, sortKey) => merged.threads.rank(source, sortKey),
      position: (source, threadId) => merged.threads.position(source, threadId),
      anchor: (source, index, options) => merged.threads.anchor(source, index, options),
      get: (threadId) =>
        routed(reg.thread(threadId) ?? reg.mailbox(late.threads?.get(threadId)?.mailboxId), (m) =>
          m.threads.get(threadId),
        ),
    },
    messages: {
      body: (messageId, remoteImages) =>
        routed(reg.message(messageId), (m) => m.messages.body(messageId, remoteImages)),
    },
    search: (params) =>
      searchFor(params).search({
        q: params.q,
        ...(params.after !== undefined ? { after: params.after } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      }),
    oauth: homeMail.oauth,
    blobs: homeMail.blobs,
  };

  // ---- Feed, windows, outbox, triage -----------------------------------------------------------

  // One failing workspace must not stop the others' live updates: a workspace whose mailboxes
  // failed to sync is left out of the feed until they recover (it then starts at its own
  // position), and a feed read it fails is skipped for that read (it keeps its position).
  const syncing = (entry: AppWorkspaceEntry) => {
    const status = workspaceMail(entry.stores).mailboxes.utils.status.get();
    return status.ready || !workspaceFailure(status.lastError);
  };
  const feedApi = (entry: AppWorkspaceEntry): ApiClient => ({
    ...entry.api,
    changes: {
      read: (query) =>
        entry.api.changes.read(query).catch((error: unknown) => {
          // Offline is every workspace's (one server), and an expired cursor starts over.
          if (isApiClientError(error, 'cursor_expired') || isApiClientError(error, 'network'))
            throw error;
          // Read as "refused this time": the merged feed skips it and keeps its cursor.
          throw new ApiClientError({
            status: 403,
            code: 'forbidden',
            message: error instanceof Error ? error.message : 'Feed read failed',
            cause: error,
          });
        }),
    },
  });
  const feed = createMergedFeed({
    api,
    workspaces: () =>
      entries()
        .filter(syncing)
        .map((entry) => ({ organizationId: entry.organizationId, api: feedApi(entry) })),
    initialCursor: async (organizationId) => {
      const own = mailOf(organizationId);
      return own ? readyOrFailed(own.mailboxes) : '0';
    },
  });

  let system: SystemLabels | undefined;
  const systemLabels = () =>
    (system ??= new SystemLabels({ labels: labels.state, mailboxes: mailboxes.state }));
  labels.subscribeChanges(() => (system = undefined));
  mailboxes.subscribeChanges(() => (system = undefined));

  /**
   * A thread's workspace: as listed, read or held open, else its row's mailbox's, else the only
   * one (never for a thread whose mailbox is gone).
   */
  const ownerOfThread = (threadId: string): Id<'org'> | undefined =>
    reg.thread(threadId) ??
    fallbackThreadOwner(reg, late.threads?.get(threadId as Id<'thr'>)?.mailboxId, entries());

  const commands = createCommandRouter({
    registry: reg,
    api: (organizationId) => set.get(organizationId)?.api,
    fallback: homeApi,
    labels: () => labels.state.values(),
    ownerOf: ownerOfThread,
  });

  const late: { threads?: ThreadWindows } = {};
  const outbox = createTriageOutbox({
    api: commands,
    feed: {
      cursor: () => late.threads?.feedCursor(),
      subscribe: (listener) => late.threads?.subscribeFeed(listener) ?? (() => {}),
      pull: () => late.threads?.pull() ?? Promise.resolve(),
    },
    onOverlayChange: (rows, change) =>
      late.threads ? late.threads.overlayChanged(rows, change) : change(),
  });
  const threads = createThreadWindows({
    api: feed.api,
    mail: merged,
    initialCursor: () => feed.initialCursor(),
    viewContext,
    overlay: outbox,
  });
  late.threads = threads;
  invalidateOnWorkspaceChange(set, threads);
  const triage = createTriage({
    outbox,
    system: systemLabels,
    stateOf: (threadId) => outbox.applyState(threadId, threadStates.state.get(threadId)),
  });
  watchWriteFailures(asNotifications, outbox);
  if (typeof window !== 'undefined')
    window.addEventListener('beforeunload', (event) => {
      if (outbox.unsentKey() === '') return;
      event.preventDefault();
      event.returnValue = '';
    });

  let lastUnified = '';
  const checkUnified = () => {
    const key = [...unifiedIds({ mailboxes: asMailboxes, preferences: asPreferences })]
      .sort()
      .join(',');
    // Legs are the workspaces' included mailboxes: lists read before they synced had none.
    if (key !== lastUnified) threads.invalidate();
    lastUnified = key;
  };
  mailboxes.subscribeChanges(checkUnified);
  preferences.subscribeChanges(checkUnified);
  onDuplicateInputsChange(checkUnified);

  let lastShape = '';
  const checkShape = () => {
    const layout = settings?.isReady() ? settings.get('layout').splits.join(',') : '';
    const shape = [
      currentCheckpoint()?.getTime() ?? '-',
      layout,
      settings?.isReady() ? settings.get('home').preview : '',
      [...views.state.values()].map((view) => `${view.id}:${view.revision}`).join(','),
    ].join('|');
    if (lastShape && shape !== lastShape) threads.invalidate();
    lastShape = shape;
  };
  views.subscribeChanges(checkShape);
  threadStates.subscribeChanges(() => threads.reconcile());
  void homeApi()
    .session.get()
    .then((current) => {
      setMailViewer(current.user.id);
      settings = settingsStore(current.user.id);
      settings.subscribe(checkShape);
      checkShape();
    });
  setInterval(checkShape, 15_000);

  const blobUrl = (path: string) => {
    const owner = reg.pathOwner(path);
    const entry = (owner ? set.get(owner) : undefined) ?? home();
    return entry ? entry.api.transport.blobUrl(path) : transport.blobUrl(path);
  };

  // A merged app label lists by name in every workspace (each has its own label id), so feed
  // upserts judge membership by name too: its list is the filter view "all, labelled <name>".
  const byName = (source: ThreadListSource): ThreadListSource => {
    if (source.mailboxId !== undefined) return source;
    const filter = parseFilterView(source.view);
    const base = filter ? filter.base : source.view;
    if (!base.startsWith('label:')) return source;
    const label = labels.state.get(base.slice('label:'.length) as Id<'lbl'>);
    if (!label || label.source !== 'app') return source;
    const clauses = [
      { kind: 'label' as const, value: label.name, negated: false as const },
      ...(filter?.clauses ?? []),
    ];
    if (clauses.length > 3) return source;
    return { ...source, view: filterView({ base: 'all', clauses }) };
  };
  const mergedThreads: ThreadWindows = {
    ...threads,
    list: (source) => threads.list(byName(source)),
  };

  return {
    mail,
    mailboxes: asMailboxes,
    preferences: asPreferences,
    labels: labels as unknown as LabelCollection,
    views: views as unknown as ViewCollection,
    threadStates: threadStates as unknown as ThreadStateCollection,
    threads: mergedThreads,
    outbox,
    triage,
    systemLabels,
    notifications: asNotifications,
    checkpoint: currentCheckpoint,
    async resync() {
      await Promise.all([
        mailboxes.utils.resync(),
        labels.utils.resync(),
        preferences.utils.resync(),
        views.utils.resync(),
      ]);
    },
    blobUrl,
    imageSources: blobImageSources((path) => transport.blobUrl(path)),
    workspaces: {
      registry: reg,
      mail: mailOf,
      ofMailbox: (mailboxId) => reg.mailbox(mailboxId),
      ofThread: ownerOfThread,
    },
  };
}
